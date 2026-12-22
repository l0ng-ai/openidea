import { executeAction } from "@/platform/actions";
import { airPromptEnabled, airPromptKey, setAirPromptEnabled } from "@/platform/goAirPrompt";
import { tx, txTemplate } from "@/platform/i18n";
import { IpcError, type RunConfig, type RunInfo } from "@/platform/ipc";
import { projectFolder, useProject } from "@/platform/project";
import { projectSession } from "@/platform/projectSession";
import { notifications } from "@/workbench/contributions";
import { ask } from "@/workbench/messages";
import { joinPath } from "./links";

/** Ask only after the host has checked the actual module, SDK and executable search path. */
export async function startGoWithAir(
  config: RunConfig,
  start: (run: RunConfig) => Promise<RunInfo>,
  signal: AbortSignal,
  current: () => boolean,
): Promise<RunInfo> {
  const session = projectSession();
  const check = () => {
    const project = useProject.getState().project;
    if (signal.aborted || !current() || projectSession() !== session || project?.trusted === false)
      throw new IpcError({ kind: "cancelled", message: "Cancelled" });
  };
  const attempt = (mode: "prompt" | "skip") => start({ ...config, params: { ...config.params, __airLaunch: mode } });
  try {
    return await attempt("prompt");
  } catch (e) {
    if (!(e instanceof IpcError) || e.data?.type !== "tool" || e.data.tool !== "air") throw e;
    check();
    if (!e.data.missing) {
      notifications().notify({
        group: "run",
        level: "warning",
        key: "run.air-path",
        title: tx("Running without Air"),
        body: txTemplate(e.message),
        actions: [{ label: "Go Settings…", run: () => void executeAction("file.settings", "languages.go") }],
      });
      return attempt("skip");
    }
  }
  const project = useProject.getState().project;
  const module = config.params?.module ?? config.module ?? config.cwd ?? "";
  const root = project && (projectFolder(project, joinPath(project.root, module))?.root ?? project.root);
  const key = root && airPromptKey(root);
  if (key && !airPromptEnabled(key)) return attempt("skip");
  const { button, checked } = await ask({
    title: "Install Air for Go hot reload?",
    body: "Air is not installed. OpenIDEA can install it with go install, or run this time without hot reload.",
    checkbox: key ? "Don't ask again for this project" : undefined,
    buttons: [
      { id: "install", label: "Install and Run", primary: true },
      { id: "cancel", label: "Run without Air" },
    ],
    signal,
  });
  check();
  if (key && checked) {
    try {
      setAirPromptEnabled(key, false);
    } catch {
      // Unavailable local storage must not prevent installation or running.
    }
  }
  if (button !== "install") return attempt("skip");
  await executeAction("tools.install", "air");
  check();
  // A cancelled or failed install also returns here. The host checks again and falls back to Go.
  return start(config);
}
