import type { HostRuntimeStore } from "@/runtime/host-runtime";
import { isPasswordRefusal } from "@/hosts/host-refusal";
import { getConnectionHelloRejection } from "@/utils/test-daemon-connection";
import { getVscodeHost } from "./host";
import { resolvePinnedBridgeServerId } from "./initial-target";

// A fresh profile has no controller to retry a failed first probe. Once a
// host exists the normal controller owns reconnects, including identity changes.
export function startVscodeBridge(
  store: HostRuntimeStore,
  endpoint: string,
): { ready: Promise<void>; dispose: () => void } {
  const connection = { id: "bridge:" + endpoint, type: "directTcpBridge" as const, endpoint };
  let disposed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 1000;
  let probing = false;
  let pendingPassword = false;
  let unsubscribe: (() => void) | undefined;

  async function probe(passwordChanged: boolean): Promise<void> {
    if (disposed) return;
    if (probing) {
      pendingPassword ||= passwordChanged;
      return;
    }
    clearTimeout(retry);
    const serverId = resolvePinnedBridgeServerId(store.getHosts(), endpoint);
    if (serverId) {
      if (!passwordChanged) return;
      const refusal = store.getSnapshot(serverId)?.helloRejection;
      if (refusal && !isPasswordRefusal(refusal)) return;
      await store.runProbeCycleNow(serverId, { clearRefusals: true });
      return;
    }

    probing = true;
    try {
      await store.probeAndUpsertConnection({ connection, timeoutMs: 8000 });
    } catch (error) {
      if (!disposed && !getConnectionHelloRejection(error)) {
        retry = setTimeout(() => void probe(false), retryDelay);
        retryDelay = Math.min(retryDelay * 2, 15000);
      }
    } finally {
      probing = false;
      if (pendingPassword) {
        pendingPassword = false;
        void probe(true);
      }
    }
  }

  const cleanup = getVscodeHost()?.events?.on?.(
    "local-daemon-transport-reauthenticated",
    (payload) => {
      if (
        typeof payload === "object" &&
        payload &&
        "endpoint" in payload &&
        payload.endpoint === endpoint
      ) {
        void probe(true);
      }
    },
  );
  void Promise.resolve(cleanup).then((off) => {
    if (disposed) off?.();
    else unsubscribe = off;
    return off;
  });
  return {
    ready: probe(false),
    dispose() {
      disposed = true;
      clearTimeout(retry);
      unsubscribe?.();
    },
  };
}
