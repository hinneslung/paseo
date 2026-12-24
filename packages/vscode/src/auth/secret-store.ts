import * as vscode from "vscode";
import { probeDaemonHelloAuth, type WebSocketFactory } from "../bridge/daemon-transport";
import { probeDaemonPasswordStatus, type FetchLike } from "../daemon/discovery";

export class DaemonPasswordCancelledError extends Error {
  constructor(message = "Paseo daemon password prompt was cancelled.") {
    super(message);
    this.name = "DaemonPasswordCancelledError";
  }
}

export class DaemonPasswordUnavailableError extends Error {
  constructor(
    message = "Couldn't reach the Paseo daemon to verify the password. Try again in a moment.",
  ) {
    super(message);
    this.name = "DaemonPasswordUnavailableError";
  }
}

export class DaemonPasswordIncorrectError extends Error {
  constructor(message = "Incorrect Paseo daemon password.") {
    super(message);
    this.name = "DaemonPasswordIncorrectError";
  }
}

function passwordKey(endpoint: string): string {
  return `paseo.daemonPassword.${endpoint}`;
}

export async function getPassword(
  context: vscode.ExtensionContext,
  endpoint: string,
): Promise<string | null> {
  return (await context.secrets.get(passwordKey(endpoint))) ?? null;
}

export async function setPassword(
  context: vscode.ExtensionContext,
  endpoint: string,
  password: string,
): Promise<void> {
  await context.secrets.store(passwordKey(endpoint), password);
}

export async function clearPassword(
  context: vscode.ExtensionContext,
  endpoint: string,
): Promise<void> {
  await context.secrets.delete(passwordKey(endpoint));
}

// Coalescing lives here, at extension scope: every webview view owns its own
// BridgeRouter, so per-router state cannot stop two views prompting at once.
const promptsInFlightByContext = new WeakMap<
  vscode.ExtensionContext,
  Map<string, Promise<string>>
>();

export function promptForDaemonPassword(input: {
  context: vscode.ExtensionContext;
  endpoint: string;
  fetch?: FetchLike;
  webSocketFactory?: WebSocketFactory;
}): Promise<string> {
  let promptsInFlight = promptsInFlightByContext.get(input.context);
  if (!promptsInFlight) {
    promptsInFlight = new Map();
    promptsInFlightByContext.set(input.context, promptsInFlight);
  }
  const inFlight = promptsInFlight.get(input.endpoint);
  if (inFlight) {
    return inFlight;
  }
  const prompt = promptForDaemonPasswordUncoalesced(input).finally(() => {
    if (promptsInFlight.get(input.endpoint) === prompt) {
      promptsInFlight.delete(input.endpoint);
    }
  });
  promptsInFlight.set(input.endpoint, prompt);
  return prompt;
}

async function promptForDaemonPasswordUncoalesced(input: {
  context: vscode.ExtensionContext;
  endpoint: string;
  fetch?: FetchLike;
  webSocketFactory?: WebSocketFactory;
}): Promise<string> {
  const password = await vscode.window.showInputBox({
    password: true,
    ignoreFocusOut: true,
    prompt: "Paseo daemon password",
  });
  if (!password) {
    throw new DaemonPasswordCancelledError();
  }
  // The daemon parses HTTP bearer tokens by splitting on whitespace, so only
  // hello.auth can verify a password with spaces.
  if (/\s/u.test(password)) {
    const status = await probeDaemonHelloAuth({
      endpoint: input.endpoint,
      password,
      ...(input.webSocketFactory ? { webSocketFactory: input.webSocketFactory } : {}),
    });
    if (status === "unavailable") {
      throw new DaemonPasswordUnavailableError();
    }
    if (status === "invalid") {
      throw new DaemonPasswordIncorrectError();
    }
  } else {
    const status = await probeDaemonPasswordStatus({
      endpoint: input.endpoint,
      password,
      fetch: input.fetch,
    });
    if (status === "unavailable") {
      // Busy/unreachable is not proof the password is wrong. Keep any stored
      // secret untouched and report a retryable failure.
      throw new DaemonPasswordUnavailableError();
    }
    if (status === "invalid") {
      throw new DaemonPasswordIncorrectError();
    }
  }
  // Only replace the stored secret after the new one verifies; a cancelled,
  // incorrect, or unverifiable attempt leaves the old secret in place.
  await setPassword(input.context, input.endpoint, password);
  return password;
}
