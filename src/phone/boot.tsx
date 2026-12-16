/** The phone app: pairing and the project list first, then the workbench of the chosen project. */
import { useEffect, useRef, useState, type ComponentType } from "react";
import { mountWindowRoot } from "../windowBoot";
import { registerActions } from "@/platform/actions";
import { closeProject, confirmLeaveProject, useProject } from "@/platform/project";
import { commands, type ProjectInfo } from "@/platform/ipc";
import { usePairedHost } from "@/platform/hostCommands";
import { maybeEditorService, registerWorkbenchBanner } from "@/workbench/contributions";
import { tx } from "@/platform/i18n";
import { ask, confirm, showError } from "@/workbench/messages";
import { forgetPhoneProject, lastPhoneProject } from "./project";
import { closeOnDesktop, phoneServes, phoneError } from "./route";
import { usePhoneRecovery } from "./session";
import { PhoneRecoveryBanner } from "./PhoneRecoveryBanner";
import { PhoneGate } from "./PhoneGate";
import { installPhoneViewport } from "./viewport";
import { installAndroidSystemBars } from "./systemBars";
import { setCommandsRunElsewhere } from "@/platform/choosePath";

export function bootPhone(): void {
  installPhoneViewport();
  installAndroidSystemBars();
  // File choosers browse the desktop's files, where every command runs.
  setCommandsRunElsewhere(true);
  if (import.meta.env.DEV) void import("./devEval").then((m) => m.installPhoneEval());
  registerWorkbenchBanner({ id: "phone.recovery", component: PhoneRecoveryBanner });
  mountWindowRoot(PhoneApp);
}

function PhoneApp() {
  const [Workbench, setWorkbench] = useState<ComponentType | null>(null);
  // Unmount the workbench in the same render that would show its desktop Welcome screen.
  const hasProject = useProject((s) => s.project !== null);
  const picking = !hasProject || !Workbench;
  const startup = useRef<Promise<ComponentType> | null>(null);
  // Fetch the workbench code while the phone connects or shows its picker. Activating it
  // needs a project and its route, so that still happens in opened().
  useEffect(() => {
    void import("../workbenchBoot").catch(() => {});
  }, []);

  useEffect(() => {
    async function leave(intent: "switch" | "detach" | "close") {
      const recovery = usePhoneRecovery.getState().current;
      if (recovery) {
        if (
          maybeEditorService()?.dirtyDocumentIds?.().length &&
          !(await confirm({
            title: tx("Switch Project…"),
            message: tx("Changes made while offline may be lost if you switch projects."),
            ok: tx("Switch Project…"),
            icon: "warning",
          }))
        )
          return false;
        recovery.leave();
        return true;
      }
      const session = usePairedHost.getState();
      const root = useProject.getState().project?.root;
      if (!(await confirmLeaveProject(false, intent === "close"))) return false;
      if (root !== useProject.getState().project?.root) return false;
      if (session !== usePairedHost.getState()) {
        maybeEditorService()?.cancelClose?.();
        return false;
      }
      if (intent === "switch") {
        // The gate already has the last project list. Only the next open needs to wait for detach.
        void commands.closeProject().catch((error: unknown) => {
          if (session === usePairedHost.getState()) void showError(tx("Switch Project…"), phoneError(error));
        });
        forgetPhoneProject();
        useProject.setState({ project: null, lightEdit: false });
        return true;
      }
      try {
        await closeProject();
        forgetPhoneProject();
        return true;
      } catch (error) {
        maybeEditorService()?.cancelClose?.();
        throw error;
      }
    }

    return registerActions([
      {
        id: "phone.reconnect",
        title: "Reconnect",
        category: "File",
        hidden: true,
        run: () => usePhoneRecovery.getState().current?.retry(),
      },
      {
        id: "phone.projectsAndConnections",
        title: "Switch Project…",
        category: "File",
        icon: "remote",
        run: async () => {
          try {
            await leave("switch");
          } catch (e) {
            await showError(tx("Switch Project…"), phoneError(e));
          }
        },
      },
      {
        id: "phone.closeProject",
        hidden: true,
        title: "Close Project",
        category: "File",
        icon: "close",
        run: async ({ arg }) => {
          const current = lastPhoneProject();
          const project = useProject.getState().project;
          const target = arg ?? { path: current, name: project?.displayName || project?.name };
          if (typeof target !== "object" || !("path" in target) || !("name" in target)) return;
          const { path, name } = target;
          if (typeof path !== "string" || typeof name !== "string") return;
          try {
            // Direct hosts and older desktops only support detaching the current view.
            if (!phoneServes("mobile_close_project")) {
              if (path === current) await leave("detach");
              return;
            }
            const result = await ask({
              title: tx`Close Project '${name}'?`,
              body: tx`This also closes the project on the computer and saves changes. Processes stop and agent tasks pause when the last view closes.`,
              buttons: [{ id: "close", label: tx`Close Project`, primary: true }],
              icon: "warning",
            });
            if (result.button !== "close" || current !== lastPhoneProject()) return;
            if (path === current && !(await leave("close"))) return;
            await closeOnDesktop(path);
          } catch (e) {
            await showError(tx("Close Project"), phoneError(e));
          }
        },
      },
    ]);
  }, []);

  const opened = async (project: ProjectInfo) => {
    useProject.setState({ project, settings: project.settings, lightEdit: false });
    startup.current ??= import("../workbenchBoot")
      .then((m) => m.initializeWorkbenchWindow({ phone: true }))
      .catch((error) => {
        startup.current = null;
        throw error;
      });
    const view = await startup.current;
    setWorkbench(() => view);
  };
  return (
    <>
      <PhoneGate visible={picking} onOpened={opened} />
      {!picking && <Workbench />}
    </>
  );
}
