import type { HostConnection } from "@/types/host-connection";

/** The VS Code bridge authenticates in the extension host; the webview never holds the password. */
export function isVscodeBridgeConnection(connection: HostConnection): boolean {
  return connection.type === "directTcpBridge";
}

export function resolveConnectionPassword(
  connection: HostConnection,
  password: string | undefined,
): string | undefined {
  return isVscodeBridgeConnection(connection) ? undefined : password;
}

export function hasBridgeConnection(
  host: { connections: readonly HostConnection[] } | null | undefined,
): boolean {
  return host?.connections.some((connection) => connection.type === "directTcpBridge") ?? false;
}

export function resolveConnectionCredentials(
  connection: HostConnection,
  password: string | undefined,
): { password?: string } {
  const resolved = resolveConnectionPassword(connection, password);
  return resolved ? { password: resolved } : {};
}
