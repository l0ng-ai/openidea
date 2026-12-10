/** The phone app: pairing and the project list first, then the workbench of the chosen project. */
import { useEffect, useRef, useState, type ComponentType } from "react";
import { mountWindowRoot } from "../windowBoot";
import { registerAction } from "@/platform/actions";
import { closeProject, confirmLeaveProject, useProject } from "@/platform/project";
import { onIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { maybeEditorService } from "@/workbench/contributions";
import { closingPhoneProject, forgetPhoneProject } from "./project";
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
  mountWindowRoot(PhoneApp);
}

function PhoneApp() {
  const [Workbench, setWorkbench] = useState<ComponentType | null>(null);
  const [picking, setPicking] = useState(true);
  const startup = useRef<Promise<ComponentType> | null>(null);
  // Fetch the workbench code while the phone connects or shows its picker. Activating it
  // needs a project and its route, so that still happens in opened().
  useEffect(() => {
    void import("../workbenchBoot").catch(() => {});
  }, []);

  useEffect(() => {
    return registerAction({
      id: "phone.projectsAndConnections",
      title: "Projects and Connections…",
      category: "File",
      icon: "remote",
      run: async () => {
        if (!(await confirmLeaveProject(false))) return;
        // The list is already there; the desktop closes the project meanwhile.
        forgetPhoneProject();
        setPicking(true);
        const close = closeProject().catch((error: unknown) => {
          maybeEditorService()?.cancelClose?.();
          console.warn("cannot close the project", error);
        });
        closingPhoneProject(close);
        await close;
      },
    });
  }, []);

  useEffect(() => {
    if (picking) return;
    return onIdeEvent("remoteConnectionLost", () => location.reload());
  }, [picking]);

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
    setPicking(false);
  };
  return (
    <>
      <PhoneGate visible={picking} onPicking={() => setPicking(true)} onOpened={opened} />
      {!picking && Workbench && <Workbench />}
    </>
  );
}
