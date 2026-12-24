import type { HostConnection, HostProfile } from "@/types/host-connection";

// The Node bridge always dials its own endpoint. Probing another saved
// connection through it would assign that connection to the wrong daemon.
// Scope controllers only, keeping the complete registry for other windows.
export function pinnedBridgeHosts(
  hosts: HostProfile[],
  endpoint: string | null | undefined,
): HostProfile[] {
  if (endpoint === undefined) return hosts;
  const pinned = (endpoint ?? "").trim().toLowerCase();
  return hosts.flatMap((host) => {
    const connection = host.connections.find(
      (c) => c.type === "directTcpBridge" && c.endpoint.toLowerCase() === pinned,
    );
    return connection
      ? [{ ...host, connections: [connection], preferredConnectionId: connection.id }]
      : [];
  });
}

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
