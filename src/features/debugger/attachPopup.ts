import { executeAction } from "@/platform/actions";
import type { AndroidAttachSource } from "@/platform/android";
import { call, commands, isTauri, type RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import type { AndroidDeviceProcesses } from "./attach";
import { missingAdapter } from "./missingAdapter";
import { useOverlays } from "./ui/popoverStore";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The processes of every device; one that fails keeps its error and doesn't hide the others. */
async function androidDevices(source: AndroidAttachSource): Promise<AndroidDeviceProcesses[]> {
  return Promise.all(
    (await source.devices()).map(async (d) => {
      try {
        return { ...d, processes: await call(commands.androidDebuggableProcesses(d.serial)), error: null };
      } catch (e) {
        return { ...d, processes: [], error: message(e) };
      }
    }),
  );
}

/** Applies only the latest request of the open popup; results for a closed or refreshed one are dropped. */
export async function openAttachPopup(
  mode: "all" | "unity" | "android" = "all",
  runConfig?: RunConfig,
  android?: AndroidAttachSource,
) {
  if (!isTauri()) {
    notifications().notify({ group: "run", level: "warning", title: "Attaching needs the desktop app" });
    return;
  }
  const projectRoot = useProject.getState().project?.root ?? null;
  const pending = { processes: null, error: null, mode, projectRoot, runConfig, android };
  useOverlays.setState({ attach: pending });
  const current = () =>
    useOverlays.getState().attach === pending && (useProject.getState().project?.root ?? null) === projectRoot;
  try {
    if (android) {
      const devices = await androidDevices(android);
      if (current()) useOverlays.setState({ attach: { ...pending, processes: [], devices } });
      return;
    }
    const processes = await call(
      mode === "unity" ? commands.debugUnityProcesses() : commands.debugAttachableProcesses(),
    );
    if (current()) useOverlays.setState({ attach: { ...pending, processes } });
  } catch (e) {
    if (current())
      useOverlays.setState({
        attach: {
          ...pending,
          processes: [],
          error: message(e),
          installTool: mode === "unity" ? missingAdapter("unity", e)?.tool : undefined,
        },
      });
  }
}

export async function installAttachAdapter() {
  const state = useOverlays.getState().attach;
  if (!state?.installTool) return;
  await executeAction("tools.install", state.installTool);
  if (useOverlays.getState().attach === state && useProject.getState().project?.root === state.projectRoot) {
    await openAttachPopup(state.mode, state.runConfig);
  }
}
