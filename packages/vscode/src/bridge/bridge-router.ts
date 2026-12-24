import * as vscode from "vscode";
import {
  DaemonPasswordCancelledError,
  getPassword,
  promptForDaemonPassword,
} from "../auth/secret-store";
import { type FetchLike, type ResolvedDaemonEndpoint } from "../daemon/discovery";
import { createEventEnvelope, type HostToWebviewEnvelope } from "../webview/messaging";
import {
  copyAttachmentFileToManagedStorage,
  deleteManagedAttachmentFile,
  findManagedAttachmentFile,
  garbageCollectManagedAttachmentFiles,
  readManagedFileBase64,
  writeAttachmentBase64,
  writeAttachmentBytes,
} from "./attachment-commands";
import {
  DaemonTransport,
  DaemonTransportAuthError,
  DaemonTransportUnavailableError,
  parseOpenTcpTransportSessionInput,
  type TransportEventPayload,
} from "./daemon-transport";
import {
  parseDialogAskInput,
  formatDialogOpenResult,
  getVscodeOpenDialogFilters,
  parseDialogOpenInput,
  parseDialogOpenSelectionOverride,
} from "./dialog-commands";
import {
  parseEditorOpenTargetInput,
  parseOpenUrlInput,
  VSCODE_EDITOR_TARGETS,
  type EditorOpenTargetInput,
} from "./editor-commands";

export interface BridgeRouterInput {
  context: vscode.ExtensionContext;
  resolvedEndpoint: ResolvedDaemonEndpoint;
  sendMessage: (message: HostToWebviewEnvelope) => PromiseLike<boolean>;
  fetch?: FetchLike;
  transport?: DaemonTransport;
  passwordPromptDismissed?: boolean;
  /** Deadline for retrying transient startup failures while opening a session. */
  openRetryDeadlineMs?: number;
  openRetryBaseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_OPEN_RETRY_DEADLINE_MS = 8000;
const DEFAULT_OPEN_RETRY_BASE_DELAY_MS = 250;

function isPasswordHelloRejectionText(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) {
      return false;
    }
    const frame = parsed as { type?: unknown; reason?: unknown; accepts?: unknown };
    if (frame.type !== "hello.rejected" || frame.reason === "incompatible_protocol") {
      return false;
    }
    // Generic refusals (maintenance, pairing, rate limiting, ...) must not
    // prompt: only password reasons or password in accepts mean reauth helps.
    if (frame.reason === "password_required" || frame.reason === "incorrect_password") {
      return true;
    }
    return Array.isArray(frame.accepts) && frame.accepts.includes("password");
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseSessionId(args: unknown): string {
  const sessionId =
    isRecord(args) && typeof args.sessionId === "string" ? args.sessionId.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)) {
    throw new Error("Local transport sessionId is invalid.");
  }
  return sessionId;
}

function parseSendInput(args: unknown): {
  sessionId: string;
  text?: string;
  binaryBase64?: string;
} {
  if (!isRecord(args)) {
    throw new Error("send_local_daemon_transport_message requires a payload.");
  }
  const sessionId = parseSessionId(args);
  const text = typeof args.text === "string" ? args.text : undefined;
  const binaryBase64 = typeof args.binaryBase64 === "string" ? args.binaryBase64 : undefined;
  return {
    sessionId,
    ...(text !== undefined ? { text } : {}),
    ...(binaryBase64 !== undefined ? { binaryBase64 } : {}),
  };
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clampLineIndex(lineNumber: number, documentLineCount: number): number {
  return Math.max(0, Math.min(Math.floor(lineNumber) - 1, Math.max(0, documentLineCount - 1)));
}

export class BridgeRouter {
  private readonly context: vscode.ExtensionContext;
  private readonly resolvedEndpoint: ResolvedDaemonEndpoint;
  private readonly sendMessage: (message: HostToWebviewEnvelope) => PromiseLike<boolean>;
  private readonly fetch: FetchLike | undefined;
  private readonly transport: DaemonTransport;
  private passwordPromptDismissed: boolean;
  private prompting = false;
  private readonly openRetryDeadlineMs: number;
  private readonly openRetryBaseDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(input: BridgeRouterInput) {
    this.context = input.context;
    this.passwordPromptDismissed = input.passwordPromptDismissed ?? false;
    this.resolvedEndpoint = input.resolvedEndpoint;
    this.sendMessage = input.sendMessage;
    this.fetch = input.fetch;
    this.openRetryDeadlineMs = input.openRetryDeadlineMs ?? DEFAULT_OPEN_RETRY_DEADLINE_MS;
    this.openRetryBaseDelayMs = input.openRetryBaseDelayMs ?? DEFAULT_OPEN_RETRY_BASE_DELAY_MS;
    this.sleep =
      input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.transport =
      input.transport ??
      new DaemonTransport({
        emitEvent: (payload) => this.handleTransportEvent(payload),
      });
  }

  async dispatch(command: string, args: unknown): Promise<unknown> {
    switch (command) {
      case "open_local_daemon_transport":
        return this.openTransport(args);
      case "send_local_daemon_transport_message":
        await this.transport.sendLocalTransportMessage(parseSendInput(args));
        return null;
      case "close_local_daemon_transport":
        this.transport.closeLocalTransportSession(parseSessionId(args));
        return null;
      case "copy_attachment_file":
        return await copyAttachmentFileToManagedStorage(this.context.globalStorageUri.fsPath, args);
      case "delete_attachment_file":
        return await deleteManagedAttachmentFile(this.context.globalStorageUri.fsPath, args);
      case "find_attachment_file":
        return await findManagedAttachmentFile(this.context.globalStorageUri.fsPath, args);
      case "dialog.ask":
        return await this.askDialog(args);
      case "dialog.open":
        return await this.openDialog(args);
      case "editor.listTargets":
        return VSCODE_EDITOR_TARGETS;
      case "garbage_collect_attachment_files":
        return await garbageCollectManagedAttachmentFiles(
          this.context.globalStorageUri.fsPath,
          args,
        );
      case "editor.openTarget":
        await this.openEditorTarget(args);
        return null;
      case "opener.openUrl":
        await this.openUrl(args);
        return null;
      case "read_file_base64":
        return await readManagedFileBase64(this.context.globalStorageUri.fsPath, args);
      case "write_attachment_base64":
        return await writeAttachmentBase64(this.context.globalStorageUri.fsPath, args);
      case "write_attachment_bytes":
        return await writeAttachmentBytes(this.context.globalStorageUri.fsPath, args);
      default:
        throw new Error(`VS Code bridge command not implemented: ${command}`);
    }
  }

  closeAll(): void {
    this.transport.closeAll();
  }

  /** Notifies this view that the daemon password changed for its pinned endpoint. */
  emitReauthenticated(endpoint: string): void {
    if (endpoint !== this.resolvedEndpoint.endpoint) {
      return;
    }
    this.passwordPromptDismissed = false;
    this.transport.closeAll();
    void this.sendMessage(
      createEventEnvelope("local-daemon-transport-reauthenticated", { endpoint }),
    );
  }

  private emitTransportEvent(payload: TransportEventPayload): void {
    void this.sendMessage(createEventEnvelope("local-daemon-transport-event", payload));
  }

  private handleTransportEvent(payload: TransportEventPayload): void {
    this.emitTransportEvent(payload);
    // Post-admission 4401 (evicted: the password changed elsewhere) and
    // hello.rejected (explicit refusal) arrive after openTransport has
    // resolved, so reauthentication has to start here in the background.
    // The webview client reconnects on its own; by then the coalesced
    // prompt will have stored the replacement secret.
    const authFailure =
      (payload.kind === "error" && payload.code === 4401) ||
      (payload.kind === "message" &&
        typeof payload.text === "string" &&
        isPasswordHelloRejectionText(payload.text));
    if (authFailure) {
      this.reauthenticateInBackground();
    }
  }

  private reauthenticateInBackground(): void {
    if (this.passwordPromptDismissed || this.prompting) return;
    if (this.context.extensionMode !== vscode.ExtensionMode.Production) {
      if (process.env.PASEO_VSCODE_TEST_PASSWORD?.trim()) {
        return;
      }
    }
    this.prompting = true;
    void (async () => {
      try {
        await promptForDaemonPassword({
          context: this.context,
          endpoint: this.resolvedEndpoint.endpoint,
          fetch: this.fetch,
        });
        await this.sendMessage(
          createEventEnvelope("local-daemon-transport-reauthenticated", {
            endpoint: this.resolvedEndpoint.endpoint,
          }),
        );
      } catch (error) {
        this.passwordPromptDismissed = true;
        if (!(error instanceof DaemonPasswordCancelledError)) {
          void vscode.window.showWarningMessage(
            "Paseo could not verify the password. Use Paseo: Set Daemon Password to retry.",
          );
        }
      } finally {
        this.prompting = false;
      }
    })();
  }

  private async resolvePassword(endpoint: string): Promise<string | null> {
    const stored = await getPassword(this.context, endpoint);
    if (stored) {
      return stored;
    }
    if (this.context.extensionMode !== vscode.ExtensionMode.Production) {
      // Test/automation seam: authenticate from the env var directly without touching
      // SecretStorage or prompting. Keeps the E2E/CDP harness non-interactive.
      const testPassword = process.env.PASEO_VSCODE_TEST_PASSWORD?.trim();
      if (testPassword) {
        return testPassword;
      }
    }
    return null;
  }

  private async openTransport(args: unknown): Promise<void> {
    // The endpoint is pinned to the Node-resolved daemon; the webview cannot
    // redirect it (parseOpenTcpTransportSessionInput enforces this).
    const { sessionId, target } = parseOpenTcpTransportSessionInput(
      args,
      this.resolvedEndpoint.endpoint,
    );
    const deadline = Date.now() + this.openRetryDeadlineMs;
    let delayMs = this.openRetryBaseDelayMs;
    let reprompted = false;
    for (;;) {
      // Re-resolve the password on every attempt so a secret updated while
      // retrying (prompt, command, or another view) is picked up.
      const password = await this.resolvePassword(target.endpoint);
      try {
        await this.transport.openLocalTransportSession({ sessionId, target, password });
        return;
      } catch (error) {
        if (error instanceof DaemonTransportUnavailableError && Date.now() < deadline) {
          await this.sleep(delayMs);
          delayMs = Math.min(delayMs * 2, 1000);
          continue;
        }
        if (
          !(error instanceof DaemonTransportAuthError) ||
          reprompted ||
          this.passwordPromptDismissed
        ) {
          throw error;
        }
        // A generic 4401 must never erase the stored credential: the prompt
        // validates before storing, so a cancelled/failed attempt keeps the
        // old secret. Only an explicitly refused replacement is replaced.
        reprompted = true;
        try {
          await promptForDaemonPassword({
            context: this.context,
            endpoint: target.endpoint,
            fetch: this.fetch,
          });
        } catch {
          this.passwordPromptDismissed = true;
          throw error;
        }
      }
    }
  }

  private async openEditorTarget(args: unknown): Promise<void> {
    const target = parseEditorOpenTargetInput(args);
    try {
      if (!target.filePath) {
        const targetUri = vscode.Uri.file(target.workspacePath);
        const isOpenWorkspace = vscode.workspace.workspaceFolders?.some(
          (folder) => folder.uri.fsPath === targetUri.fsPath,
        );
        if (!isOpenWorkspace) {
          await vscode.commands.executeCommand("vscode.openFolder", targetUri, false);
        }
        return;
      }
      await openTextEditorTarget(target);
    } catch (error) {
      const targetPath = target.filePath ?? target.workspacePath;
      throw new Error(`Failed to open ${targetPath} in VS Code: ${getErrorMessage(error)}`, {
        cause: error,
      });
    }
  }

  private async openDialog(args: unknown): Promise<string | string[] | null> {
    const input = parseDialogOpenInput(args);
    const testPaths = parseDialogOpenSelectionOverride(
      process.env.PASEO_VSCODE_TEST_DIALOG_OPEN_PATHS,
    );
    if (testPaths) {
      return formatDialogOpenResult(testPaths, input.multiple);
    }

    const defaultUri = input.defaultPath ? vscode.Uri.file(input.defaultPath) : undefined;
    const filters = getVscodeOpenDialogFilters(input.filters);
    const uris = await vscode.window.showOpenDialog({
      title: input.title,
      defaultUri,
      canSelectFiles: !input.directory,
      canSelectFolders: input.directory,
      canSelectMany: input.multiple,
      filters,
    });
    return formatDialogOpenResult(
      uris?.map((uri) => uri.fsPath),
      input.multiple,
    );
  }

  private async askDialog(args: unknown): Promise<boolean> {
    const input = parseDialogAskInput(args);
    const message = input.title ?? input.message;
    const options: vscode.MessageOptions = {
      modal: false,
      ...(input.title ? { detail: input.message } : {}),
    };
    const buttons = [input.cancelLabel, input.okLabel];
    let selected: string | undefined;
    if (input.kind === "error") {
      selected = await vscode.window.showErrorMessage(message, options, ...buttons);
    } else if (input.kind === "warning") {
      selected = await vscode.window.showWarningMessage(message, options, ...buttons);
    } else {
      selected = await vscode.window.showInformationMessage(message, options, ...buttons);
    }
    return selected === input.okLabel;
  }

  private async openUrl(args: unknown): Promise<void> {
    const input = parseOpenUrlInput(args);
    try {
      await vscode.env.openExternal(vscode.Uri.parse(input.url));
    } catch (error) {
      throw new Error(`Failed to open external URL in VS Code: ${getErrorMessage(error)}`, {
        cause: error,
      });
    }
  }
}

async function openTextEditorTarget(target: EditorOpenTargetInput): Promise<void> {
  if (!target.filePath) {
    return;
  }
  const uri = vscode.Uri.file(target.filePath);
  if (target.line === undefined) {
    await vscode.commands.executeCommand("vscode.open", uri);
    return;
  }

  // A line was requested, so open as a text editor and reveal it. Fall back to the default
  // editor if the file turns out not to be text.
  let doc: vscode.TextDocument;
  try {
    doc = await vscode.workspace.openTextDocument(uri);
  } catch {
    await vscode.commands.executeCommand("vscode.open", uri);
    return;
  }
  const editor = await vscode.window.showTextDocument(doc);

  const startLine = clampLineIndex(target.line, doc.lineCount);
  const endLine =
    target.lineEnd === undefined ? startLine : clampLineIndex(target.lineEnd, doc.lineCount);
  const start = new vscode.Position(startLine, Math.max(0, (target.column ?? 1) - 1));
  const end = new vscode.Position(endLine, doc.lineAt(endLine).range.end.character);
  const range = new vscode.Range(start, end);
  editor.selection = new vscode.Selection(start, target.lineEnd === undefined ? start : end);
  editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
}
