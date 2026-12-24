import * as vscode from "vscode";
import {
  DaemonPasswordCancelledError,
  DaemonPasswordIncorrectError,
  DaemonPasswordUnavailableError,
  getPassword,
  clearPassword,
  promptForDaemonPassword,
} from "./auth/secret-store";
import { BridgeRouter } from "./bridge/bridge-router";
import { readDaemonListen } from "./daemon/config-reader";
import { discoverDaemonEndpoint, type ResolvedDaemonEndpoint } from "./daemon/discovery";
import { dispatchWebviewMessage } from "./webview/messaging";
import { buildWebviewDocument } from "./webview/webview-host";
import type { VscodeRuntimeConfig } from "./webview/html-rewrite";

interface PaseoExtensionApi {
  getActivePanelCountForTest: () => number;
  getLastWebviewHtmlForTest: () => string | null;
}

let lastWebviewHtml: string | null = null;
let activePanelCount = 0;
let disposables: vscode.Disposable[] = [];
const activeRouters = new Set<BridgeRouter>();

function emitReauthenticatedToActiveRouters(endpoint: string): void {
  for (const router of activeRouters) {
    router.emitReauthenticated(endpoint);
  }
}

function getLocalResourceRoots(context: vscode.ExtensionContext): vscode.Uri[] {
  return [
    vscode.Uri.joinPath(context.extensionUri, "media", "app-dist"),
    vscode.Uri.joinPath(context.extensionUri, "dist"),
  ];
}

function getConfiguredEndpoint(): string | null {
  const setting = vscode.workspace.getConfiguration("paseo").get<string>("endpoint")?.trim();
  return setting || null;
}

function getWorkspaceFolders(): string[] {
  return vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [];
}

async function resolveDaemonEndpoint(): Promise<ResolvedDaemonEndpoint> {
  const resolved = await discoverDaemonEndpoint({
    settingEndpoint: getConfiguredEndpoint(),
    envEndpoint: process.env.PASEO_VSCODE_ENDPOINT,
    configListen: await readDaemonListen(),
  });
  if (resolved.unsupportedMessage) {
    void vscode.window.showWarningMessage(resolved.unsupportedMessage);
  }
  return resolved;
}

async function buildRuntimeConfig(
  context: vscode.ExtensionContext,
  resolved: ResolvedDaemonEndpoint,
): Promise<VscodeRuntimeConfig> {
  const storedPassword = await getPassword(context, resolved.endpoint);
  return {
    endpoint: resolved.endpoint,
    hasPassword: resolved.requiresPassword || storedPassword !== null,
    bridgeProtocol: 1,
    workspaceFolders: getWorkspaceFolders(),
  };
}

async function renderWebview(
  webview: vscode.Webview,
  context: vscode.ExtensionContext,
): Promise<vscode.Disposable> {
  webview.options = {
    enableScripts: true,
    localResourceRoots: getLocalResourceRoots(context),
  };
  const resolvedEndpoint = await resolveDaemonEndpoint();
  // Ask before the renderer starts its timed probe. A cancelled prompt stays
  // dismissed in this view until the user explicitly sets a password.
  const testPassword =
    context.extensionMode !== vscode.ExtensionMode.Production &&
    process.env.PASEO_VSCODE_TEST_PASSWORD?.trim();
  if (
    resolvedEndpoint.requiresPassword &&
    !testPassword &&
    (await getPassword(context, resolvedEndpoint.endpoint)) === null
  ) {
    try {
      await promptForDaemonPassword({ context, endpoint: resolvedEndpoint.endpoint });
    } catch (error) {
      if (error instanceof DaemonPasswordCancelledError) {
        // Quiet by design: render the app anyway (it will show a
        // not-connected state) without nagging about a deliberate cancel.
      } else if (error instanceof DaemonPasswordUnavailableError) {
        const choice = await vscode.window.showWarningMessage(
          "Paseo daemon is still starting, so the password could not be verified.",
          "Retry",
          "Dismiss",
        );
        if (choice === "Retry") {
          await promptForDaemonPassword({
            context,
            endpoint: resolvedEndpoint.endpoint,
          }).catch(() => undefined);
        }
      } else if (error instanceof DaemonPasswordIncorrectError) {
        void vscode.window.showWarningMessage(
          "Paseo daemon password was not accepted. Your saved password is unchanged. Use “Paseo: Set Daemon Password” to try again.",
        );
      } else {
        void vscode.window.showWarningMessage(
          "Paseo daemon password could not be saved. Use “Paseo: Set Daemon Password” to try again.",
        );
      }
    }
  }
  const runtimeConfig = await buildRuntimeConfig(context, resolvedEndpoint);
  const sendToWebview = webview.postMessage.bind(webview);
  const router = new BridgeRouter({
    context,
    resolvedEndpoint,
    passwordPromptDismissed:
      resolvedEndpoint.requiresPassword &&
      !testPassword &&
      (await getPassword(context, resolvedEndpoint.endpoint)) === null,
    sendMessage: sendToWebview,
  });
  activeRouters.add(router);
  const messageDisposable = webview.onDidReceiveMessage((message) => {
    void dispatchWebviewMessage({
      message,
      dispatcher: router,
      sendMessage: sendToWebview,
    });
  });
  const html = await buildWebviewDocument({
    extensionUri: context.extensionUri,
    webview,
    runtimeConfig,
  });
  webview.html = html;
  lastWebviewHtml = html;
  return vscode.Disposable.from(messageDisposable, {
    dispose: () => {
      activeRouters.delete(router);
      router.closeAll();
    },
  });
}

class PaseoWebviewViewProvider implements vscode.WebviewViewProvider {
  constructor(private readonly context: vscode.ExtensionContext) {}

  async resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
    const disposable = await renderWebview(webviewView.webview, this.context);
    webviewView.onDidDispose(() => disposable.dispose());
  }
}

async function openPaseoPanel(context: vscode.ExtensionContext): Promise<void> {
  const panel = vscode.window.createWebviewPanel(
    "paseo.webviewPanel",
    "Paseo",
    vscode.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: getLocalResourceRoots(context),
    },
  );
  activePanelCount += 1;
  panel.onDidDispose(() => {
    activePanelCount -= 1;
  });
  const disposable = await renderWebview(panel.webview, context);
  panel.onDidDispose(() => disposable.dispose());
}

async function setDaemonPassword(context: vscode.ExtensionContext): Promise<void> {
  const resolved = await resolveDaemonEndpoint();
  try {
    await promptForDaemonPassword({ context, endpoint: resolved.endpoint });
  } catch (error) {
    if (error instanceof DaemonPasswordCancelledError) {
      return;
    }
    if (error instanceof DaemonPasswordUnavailableError) {
      void vscode.window.showWarningMessage(
        "Couldn't reach the Paseo daemon to verify the password. Your saved password is unchanged.",
      );
      return;
    }
    void vscode.window.showErrorMessage(
      error instanceof Error ? error.message : "Paseo daemon password was not accepted.",
    );
    return;
  }
  // Emit before any user-facing dismissal: a parked refusal/bootstrap must
  // be able to retry immediately on the signal, not after the toast closes.
  emitReauthenticatedToActiveRouters(resolved.endpoint);
  void vscode.window.showInformationMessage("Paseo daemon password saved.");
}

async function clearDaemonPassword(context: vscode.ExtensionContext): Promise<void> {
  const resolved = await resolveDaemonEndpoint();
  await clearPassword(context, resolved.endpoint);
  emitReauthenticatedToActiveRouters(resolved.endpoint);
  void vscode.window.showInformationMessage("Paseo daemon password cleared.");
}

export function activate(context: vscode.ExtensionContext): PaseoExtensionApi {
  const provider = new PaseoWebviewViewProvider(context);
  disposables = [
    vscode.window.registerWebviewViewProvider("paseo.webview", provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("paseo.open", () => openPaseoPanel(context)),
    vscode.commands.registerCommand("paseo.setPassword", () => setDaemonPassword(context)),
    vscode.commands.registerCommand("paseo.clearPassword", () => clearDaemonPassword(context)),
  ];
  context.subscriptions.push(...disposables);

  return {
    getActivePanelCountForTest: () => activePanelCount,
    getLastWebviewHtmlForTest: () => lastWebviewHtml,
  };
}

export function deactivate(): void {
  for (const disposable of disposables) {
    disposable.dispose();
  }
  disposables = [];
  lastWebviewHtml = null;
  activePanelCount = 0;
}
