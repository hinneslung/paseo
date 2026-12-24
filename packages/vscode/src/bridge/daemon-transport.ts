import { randomUUID } from "node:crypto";
import { WebSocket, type RawData } from "ws";

export interface TcpTransportTarget {
  transportType: "tcp";
  endpoint: string;
  protocols?: string[];
}

export interface OpenTcpTransportSessionInput {
  sessionId: string;
  target: TcpTransportTarget;
}

export interface TransportEventPayload {
  sessionId: string;
  kind: "open" | "message" | "close" | "error";
  text?: string | null;
  binaryBase64?: string | null;
  code?: number | null;
  reason?: string | null;
  error?: string | null;
  /** Whether a server_info frame was seen; distinguishes eviction from refusal on 4401. */
  admitted?: boolean;
}

export interface WebSocketLike {
  readyState: number;
  send(data: string | Buffer, callback: (error?: Error) => void): void;
  close(): void;
  terminate(): void;
  onOpen(handler: () => void): void;
  onMessage(handler: (data: RawData, isBinary: boolean) => void): void;
  onClose(handler: (code: number, reason?: Buffer | string) => void): void;
  onError(handler: (error: Error) => void): void;
}

export interface WebSocketFactoryInput {
  url: string;
  protocols?: string[];
}

export type WebSocketFactory = (input: WebSocketFactoryInput) => WebSocketLike;

interface Session {
  id: string;
  ws: WebSocketLike;
  password: string | null;
  helloHandled: boolean;
  admitted: boolean;
  preOpenErrorMessage: string | null;
  state: "opening" | "open" | "closing" | "closed";
}

export interface DaemonTransportOptions {
  emitEvent: (payload: TransportEventPayload) => void;
  webSocketFactory?: WebSocketFactory;
  openAuthGraceMs?: number;
  /** Bounds a hung upgrade (TCP accepts, daemon never answers) before ws open. */
  openTimeoutMs?: number;
}

const DEFAULT_OPEN_TIMEOUT_MS = 5000;

export class DaemonTransportAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonTransportAuthError";
  }
}

/** Transient startup failure (daemon still starting / refusing upgrades): safe to retry. */
export class DaemonTransportUnavailableError extends Error {
  readonly retryable = true;
  constructor(message: string) {
    super(message);
    this.name = "DaemonTransportUnavailableError";
  }
}

const WS_ENDPOINT_PATH = "/ws";
const WS_CLOSE_DAEMON_AUTH_FAILED = 4401;
const WS_BEARER_PROTOCOL_PREFIX = "paseo.bearer.";
// WebSocket subprotocols accept HTTP token characters only, so passwords with
// spaces, "@", or "/" authenticate through hello.auth only.
const LEGACY_BEARER_PASSWORD_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PASSWORD_PROBE_SESSION_ID = "vscode-password-probe";
const PASSWORD_PROBE_TIMEOUT_MS = 4000;

function createWebSocket(input: WebSocketFactoryInput): WebSocketLike {
  const ws = new WebSocket(input.url, input.protocols);
  return {
    get readyState() {
      return ws.readyState;
    },
    send: (data, callback) => ws.send(data, callback),
    close: () => ws.close(),
    terminate: () => ws.terminate(),
    onOpen: (handler) => {
      ws.once("open", handler);
    },
    onMessage: (handler) => {
      ws.on("message", handler);
    },
    onClose: (handler) => {
      ws.on("close", handler);
    },
    onError: (handler) => {
      ws.on("error", handler);
    },
  };
}

function buildWebSocketUrl(target: TcpTransportTarget): string {
  return `ws://${target.endpoint}${WS_ENDPOINT_PATH}`;
}

function getCloseReason(reason?: Buffer | string): string {
  return reason ? String(reason) : "";
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return Buffer.from(data as ArrayBuffer);
}

function decodeTransportMessage(input: { text?: string; binaryBase64?: string }): string | Buffer {
  if (typeof input.text === "string") {
    return input.text;
  }
  if (typeof input.binaryBase64 === "string") {
    return Buffer.from(input.binaryBase64, "base64");
  }
  throw new Error("Local transport send requires text or binary payload.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface HelloAuthApplication {
  text: string;
  isHello: boolean;
}

function applyBridgeHelloAuth(text: string, password: string | null): HelloAuthApplication {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { text, isHello: false };
  }
  if (!isRecord(parsed) || parsed.type !== "hello") {
    return { text, isHello: false };
  }
  if (password) {
    return {
      text: JSON.stringify({ ...parsed, auth: { kind: "password", password } }),
      isHello: true,
    };
  }
  if (!("auth" in parsed)) {
    return { text, isHello: true };
  }
  const withoutAuth: Record<string, unknown> = { ...parsed };
  delete withoutAuth.auth;
  return { text: JSON.stringify(withoutAuth), isHello: true };
}

function isServerInfoFrame(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isRecord(parsed) || !isRecord(parsed.message) || !isRecord(parsed.message.payload)) {
    return false;
  }
  return parsed.message.type === "status" && parsed.message.payload.status === "server_info";
}

function isHelloRejectedFrame(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  return isRecord(parsed) && parsed.type === "hello.rejected";
}

export interface VerifyDaemonHelloAuthInput {
  endpoint: string;
  password: string;
  webSocketFactory?: WebSocketFactory;
  timeoutMs?: number;
}

export async function probeDaemonHelloAuth(
  input: VerifyDaemonHelloAuthInput,
): Promise<"valid" | "invalid" | "unavailable"> {
  let resolveOutcome: (outcome: "valid" | "invalid" | "unavailable") => void = () => {};
  const outcome = new Promise<"valid" | "invalid" | "unavailable">((resolve) => {
    resolveOutcome = resolve;
  });
  let settled = false;
  const finish = (value: "valid" | "invalid" | "unavailable"): void => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    resolveOutcome(value);
  };
  const timer = setTimeout(
    () => finish("unavailable"),
    input.timeoutMs ?? PASSWORD_PROBE_TIMEOUT_MS,
  );
  const probeId = randomUUID();
  const sessionId = `${PASSWORD_PROBE_SESSION_ID}-${probeId}`;
  const transport = new DaemonTransport({
    openAuthGraceMs: 0,
    openTimeoutMs: input.timeoutMs ?? PASSWORD_PROBE_TIMEOUT_MS,
    emitEvent: (event) => {
      if (event.kind === "error" || event.kind === "close") {
        finish("invalid");
        return;
      }
      if (event.kind !== "message" || typeof event.text !== "string") {
        return;
      }
      if (isServerInfoFrame(event.text)) {
        finish("valid");
        return;
      }
      if (isHelloRejectedFrame(event.text)) {
        finish("invalid");
      }
    },
    ...(input.webSocketFactory ? { webSocketFactory: input.webSocketFactory } : {}),
  });

  try {
    await transport.openLocalTransportSession({
      sessionId,
      target: { transportType: "tcp", endpoint: input.endpoint },
      password: input.password,
    });
    await transport.sendLocalTransportMessage({
      sessionId,
      text: JSON.stringify({
        type: "hello",
        clientId: `${PASSWORD_PROBE_SESSION_ID}-client-${probeId}`,
        clientType: "browser",
        protocolVersion: 1,
      }),
    });
  } catch (error) {
    finish(error instanceof DaemonTransportUnavailableError ? "unavailable" : "invalid");
  }

  try {
    return await outcome;
  } finally {
    clearTimeout(timer);
    transport.closeAll();
  }
}

export async function verifyDaemonHelloAuth(input: VerifyDaemonHelloAuthInput): Promise<boolean> {
  return (await probeDaemonHelloAuth(input)) === "valid";
}

export function parseOpenTcpTransportSessionInput(
  value: unknown,
  endpoint: string,
): OpenTcpTransportSessionInput {
  if (!isRecord(value)) {
    throw new Error("open_local_daemon_transport requires a payload.");
  }

  const sessionId = typeof value.sessionId === "string" ? value.sessionId.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)) {
    throw new Error("Local transport sessionId is invalid.");
  }

  const target = value.target;
  if (!isRecord(target)) {
    throw new Error("open_local_daemon_transport requires a transport target.");
  }
  if (target.transportType !== "tcp") {
    throw new Error("Only TCP daemon transport is supported in VS Code v1.");
  }
  if (
    target.protocols !== undefined &&
    (!Array.isArray(target.protocols) ||
      !target.protocols.every((protocol) => typeof protocol === "string"))
  ) {
    throw new Error("Local transport protocols must be strings.");
  }
  const protocols = (target.protocols as string[] | undefined)?.filter(
    (protocol) => !protocol.startsWith(WS_BEARER_PROTOCOL_PREFIX),
  );

  return {
    sessionId,
    target: {
      transportType: "tcp",
      endpoint,
      ...(protocols && protocols.length > 0 ? { protocols } : {}),
    },
  };
}

export class DaemonTransport {
  private readonly sessions = new Map<string, Session>();
  private readonly emitEvent: (payload: TransportEventPayload) => void;
  private readonly webSocketFactory: WebSocketFactory;
  private readonly openAuthGraceMs: number;
  private readonly openTimeoutMs: number;

  constructor(options: DaemonTransportOptions) {
    this.emitEvent = options.emitEvent;
    this.webSocketFactory = options.webSocketFactory ?? createWebSocket;
    this.openAuthGraceMs = options.openAuthGraceMs ?? 50;
    this.openTimeoutMs = options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
  }

  openLocalTransportSession(input: {
    sessionId: string;
    target: TcpTransportTarget;
    password: string | null;
  }): Promise<void> {
    const sessionId = input.sessionId;
    if (this.sessions.has(sessionId)) {
      throw new Error(`Local transport session already exists: ${sessionId}`);
    }
    const url = buildWebSocketUrl(input.target);
    // COMPAT(vscodeBridgeSubprotocolAuth): added in v0.11.4, remove after 2027-03-24.
    // Daemons that predate hello.auth accept the password only as a bearer
    // subprotocol, which requires token-safe characters.
    const protocols = [
      ...(input.target.protocols ?? []),
      ...(input.password && LEGACY_BEARER_PASSWORD_PATTERN.test(input.password)
        ? [`${WS_BEARER_PROTOCOL_PREFIX}${input.password}`]
        : []),
    ];

    return new Promise((resolve, reject) => {
      const ws = this.webSocketFactory({
        url,
        ...(protocols.length > 0 ? { protocols } : {}),
      });
      const session: Session = {
        id: sessionId,
        ws,
        password: input.password,
        helloHandled: false,
        admitted: false,
        preOpenErrorMessage: null,
        state: "opening",
      };
      this.sessions.set(sessionId, session);

      let openSettled = false;
      let openTimer: ReturnType<typeof setTimeout> | null = null;
      let upgradeTimer: ReturnType<typeof setTimeout> | null = null;
      const pendingMessages: TransportEventPayload[] = [];

      const emitOrBuffer = (payload: TransportEventPayload): void => {
        if (!openSettled) {
          pendingMessages.push(payload);
          return;
        }
        this.emitEvent(payload);
      };

      const finalizeOpenFailure = (error: Error): void => {
        if (openSettled) {
          return;
        }
        openSettled = true;
        if (openTimer) {
          clearTimeout(openTimer);
          openTimer = null;
        }
        if (upgradeTimer) {
          clearTimeout(upgradeTimer);
          upgradeTimer = null;
        }
        pendingMessages.length = 0;
        session.state = "closed";
        this.sessions.delete(sessionId);
        reject(error);
      };

      const finalizeOpenSuccess = (): void => {
        if (openSettled || session.state !== "open") {
          return;
        }
        openSettled = true;
        if (upgradeTimer) {
          clearTimeout(upgradeTimer);
          upgradeTimer = null;
        }
        resolve();
        this.emitEvent({ sessionId, kind: "open" });
        for (const message of pendingMessages) {
          this.emitEvent(message);
        }
        pendingMessages.length = 0;
      };

      upgradeTimer = setTimeout(() => {
        if (openSettled || session.state !== "opening") {
          return;
        }
        try {
          ws.terminate();
        } catch {
          // The socket is being discarded either way.
        }
        finalizeOpenFailure(
          new DaemonTransportUnavailableError(
            "Timed out waiting for the Paseo daemon to accept the connection.",
          ),
        );
      }, this.openTimeoutMs);

      ws.onOpen(() => {
        session.state = "open";
        if (upgradeTimer) {
          clearTimeout(upgradeTimer);
          upgradeTimer = null;
        }
        openTimer = setTimeout(finalizeOpenSuccess, this.openAuthGraceMs);
      });

      ws.onMessage((data: RawData, isBinary: boolean) => {
        if (!isBinary && !session.admitted && isServerInfoFrame(data.toString())) {
          session.admitted = true;
        }
        if (isBinary) {
          emitOrBuffer({
            sessionId,
            kind: "message",
            binaryBase64: toBuffer(data).toString("base64"),
          });
          return;
        }
        emitOrBuffer({ sessionId, kind: "message", text: data.toString() });
      });

      ws.onClose((code: number, reason?: Buffer | string) => {
        const reasonText = getCloseReason(reason);
        const shouldEmitClose = session.state === "open" || session.state === "closing";
        session.state = "closed";
        this.sessions.delete(sessionId);

        if (!openSettled) {
          const preOpenMessage = session.preOpenErrorMessage ?? "";
          const startupUnavailable =
            code === 1013 ||
            /\b503\b/u.test(preOpenMessage) ||
            /ECONNREFUSED/u.test(preOpenMessage);
          let error: Error;
          if (code === WS_CLOSE_DAEMON_AUTH_FAILED) {
            error = new DaemonTransportAuthError(reasonText || "Paseo daemon password required.");
          } else if (startupUnavailable) {
            error = new DaemonTransportUnavailableError(
              "Paseo daemon is still starting. Retry in a moment.",
            );
          } else {
            error = new Error("TCP daemon transport closed before the session became ready.");
          }
          finalizeOpenFailure(error);
          return;
        }

        if (code === WS_CLOSE_DAEMON_AUTH_FAILED) {
          this.emitEvent({
            sessionId,
            kind: "error",
            error: reasonText || "Paseo daemon password required.",
            code,
            admitted: session.admitted,
          });
        }

        if (shouldEmitClose) {
          this.emitEvent({ sessionId, kind: "close", code, reason: reasonText });
        }
      });

      ws.onError((error: Error) => {
        if (!openSettled) {
          session.preOpenErrorMessage = error.message;
          finalizeOpenFailure(
            /\b503\b|ECONNREFUSED/u.test(error.message)
              ? new DaemonTransportUnavailableError(
                  "Paseo daemon is still starting. Retry in a moment.",
                )
              : new Error(`Failed to connect to TCP daemon transport: ${error.message}`),
          );
          return;
        }
        this.emitEvent({ sessionId, kind: "error", error: error.message });
      });
    });
  }

  async sendLocalTransportMessage(input: {
    sessionId: string;
    text?: string;
    binaryBase64?: string;
  }): Promise<void> {
    const session = this.sessions.get(input.sessionId);
    if (!session) {
      throw new Error(`Local transport session not found: ${input.sessionId}`);
    }

    if (session.state !== "open" || session.ws.readyState !== WebSocket.OPEN) {
      throw new Error(
        session.state === "opening"
          ? "Local transport session is not open yet."
          : "Local transport session is closed.",
      );
    }

    let payload = decodeTransportMessage(input);
    if (typeof payload === "string" && !session.helloHandled) {
      const applied = applyBridgeHelloAuth(payload, session.password);
      session.helloHandled = applied.isHello;
      payload = applied.text;
    }
    await new Promise<void>((resolve, reject) => {
      session.ws.send(payload, (error) => {
        if (error) {
          reject(new Error(`Local transport write failed: ${error.message}`));
          return;
        }
        resolve();
      });
    });
  }

  closeLocalTransportSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    try {
      if (session.ws.readyState === WebSocket.CONNECTING) {
        session.state = "closed";
        session.ws.terminate();
      } else {
        session.state = "closing";
        session.ws.close();
      }
    } catch {
      // Ignore close errors; the session is being discarded either way.
    }
    this.sessions.delete(sessionId);
  }

  closeAll(): void {
    for (const [sessionId] of this.sessions) {
      this.closeLocalTransportSession(sessionId);
    }
  }
}
