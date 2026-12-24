import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import { Redirect } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHostRuntimeLastError,
} from "@/runtime/host-runtime";
import { StartupSplashScreen } from "@/screens/startup-splash-screen";
import { generateDraftId } from "@/stores/draft-keys";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { normalizeWorkspaceDescriptor, useSessionStore } from "@/stores/session-store";
import { buildHostWorkspaceRoute, buildNewWorkspaceRoute } from "@/utils/host-routes";
import { resolveVscodeStartupAction, type VscodeAutoOpenState } from "./initial-target";

const IDLE: VscodeAutoOpenState = { status: "idle", folder: null, message: null };
const STATUS = {
  connecting: "startup.status.connecting",
  "loading-workspaces": "startup.status.loadingWorkspaces",
  opening: "startup.status.opening",
} as const;

// Own folder resolution at the host boundary so remembered selection and
// automatic project creation cannot both navigate during the same startup.
export function VscodeFolder({
  serverId,
  folders,
}: {
  serverId: string;
  folders: readonly string[];
}) {
  const { t } = useTranslation();
  useDirectoryDemand(serverId);
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const connectionDetail = useHostRuntimeLastError(serverId);
  const session = useSessionStore((state) => state.sessions[serverId]);
  const [autoOpen, setAutoOpen] = useState(IDLE);
  const attempted = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const action = resolveVscodeStartupAction({
    folders,
    hosts: session
      ? [
          {
            serverId,
            hasHydratedAgents: session.hasHydratedAgents,
            hasHydratedWorkspaces: session.hasHydratedWorkspaces,
            workspaces: [...session.workspaces.values()],
            agents: session.agents.values(),
          },
        ]
      : [],
    hasConnectedHost: connected,
    connectionDetail,
    autoOpen,
  });
  const folder = action.kind === "open" ? action.folder : null;
  useEffect(() => {
    if (!folder || !client || attempted.current) return;
    attempted.current = true;
    setAutoOpen({ status: "pending", folder, message: null });
    void client
      .openProject(folder)
      .then(({ workspace, error }) => {
        if (!active.current) return null;
        if (!workspace || error) throw new Error(error || "Could not open this folder.");
        getHostRuntimeStore().acceptWorkspaceSnapshots(serverId, [
          normalizeWorkspaceDescriptor(workspace),
        ]);
        return navigateToWorkspace({
          serverId,
          workspaceId: workspace.id,
          target: { kind: "draft", draftId: generateDraftId() },
        });
      })
      .catch((reason: unknown) => {
        if (!active.current) return;
        setAutoOpen({
          status: "error",
          folder,
          message: reason instanceof Error ? reason.message : String(reason),
        });
      });
  }, [client, folder, serverId]);

  const message = action.kind === "error" ? action.message : null;
  const vscodeError = useMemo(
    () =>
      message === null
        ? null
        : {
            message,
            onRetry: () => {
              attempted.current = false;
              setAutoOpen(IDLE);
            },
          },
    [message],
  );
  if (vscodeError) return <StartupSplashScreen vscodeError={vscodeError} />;
  if (action.kind === "wait" || action.kind === "open") {
    const status = action.kind === "open" ? "opening" : action.status;
    return (
      <StartupSplashScreen
        statusMessage={t(STATUS[status])}
        statusDetail={action.kind === "wait" ? action.detail : null}
      />
    );
  }
  const href =
    action.kind === "redirect" && "workspaceId" in action.match
      ? buildHostWorkspaceRoute(serverId, action.match.workspaceId)
      : buildNewWorkspaceRoute({ serverId });
  return (
    <>
      <StartupSplashScreen />
      <Redirect href={href} />
    </>
  );
}
