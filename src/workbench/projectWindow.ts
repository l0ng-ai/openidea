/** Where a project opens when this window already has one: System Settings › Project › "Open project in". */
import { executeAction } from "@/platform/actions";
import { t, tx } from "@/platform/i18n";
import type { OpenOutcome } from "@/bindings";
import { windowLabel } from "@/platform/auxWindow";
import { call, commands, type RemoteTarget } from "@/platform/ipc";
import { confirmLeaveProject, useProject } from "@/platform/project";
import { confirmProjectTrust } from "@/platform/projectTrust";
import {
  askDevContainer,
  connectRemote,
  isRemoteWindow,
  sameTarget,
  useRemote,
  type DevContainerOpening,
} from "@/platform/remote";
import { useFormFactor } from "@/platform/formFactor";
import { isWebMode } from "@/platform/webBridge";
import { isMacHost } from "@/platform/keymap";
import { ask } from "./messages";
import { maybeEditorService } from "./contributions";

/**
 * What the backend did with a project to open. A page that was loaded again after its process
 * crashed can lack the project the backend still has open in this window: focusing the window would
 * then show nothing, so the project opens here.
 */
function shownOutcome(outcome: OpenOutcome): OpenOutcome {
  const { project, lightEdit } = useProject.getState();
  const own = outcome.kind === "focused" && !project && !lightEdit && outcome.label === windowLabel();
  return own ? { kind: "current" } : outcome;
}

/** Opens `path` in the window that has it or in a new one; `current`: this window should open it. */
export async function requestProjectWindow(
  path: string,
  newWindow: boolean,
  files: readonly string[] = [],
  inTab = false,
  task: string | null = null,
  newTask: string | null = null,
): Promise<OpenOutcome> {
  return shownOutcome(await call(commands.windowOpenProject(path, newWindow, [...files], inTab, task, newTask)));
}

/** The window a modifier key picks for opening a recent project, whatever "Open project in" says. */
export type ProjectWindowOverride = "new" | "same";

/** The modifier keys of a click or a key press. */
export type ModifierKeys = Pick<KeyboardEvent | MouseEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">;

/**
 * The window a recent project opens in when it is picked with a modifier key, as in IntelliJ IDEA:
 * Shift or Ctrl (⌘ on macOS, where Ctrl+click is a right-click) is a new window, Alt this one.
 * `null`: no modifier, so "Open project in" decides.
 */
export function projectWindowOverride(e: ModifierKeys): ProjectWindowOverride | null {
  if (e.shiftKey || e.ctrlKey || (isMacHost() && e.metaKey)) return "new";
  return e.altKey ? "same" : null;
}

/** "Open project in": `new` | `same` | `attach` | `ask`. */
export function openPolicy(): "ask" | "new" | "same" | "attach" | "tab" {
  const v = useProject.getState().settings?.general?.openProjectIn;
  return v === "new" || v === "same" || v === "attach" || v === "tab" ? v : "ask";
}

/**
 * The window to open project `name` in: this one when it has no project (or LightEdit session), else
 * per "Open project in", asking when set to (and remembering "Don't ask again").
 * `null`: cancelled.
 */
export async function chooseProjectWindow(
  name: string,
  allowAttach = !isRemoteWindow(),
): Promise<"new" | "same" | "attach" | "tab" | null> {
  const { project, lightEdit } = useProject.getState();
  if (!project && !lightEdit) return "same";
  // A phone shows one project at a time.
  if (useFormFactor.getState().formFactor === "phone") return "same";
  // Attach needs both folders on the current project host. A tab has its own project host.
  const canTab = !!project;
  const canAttach = allowAttach && canTab;
  const mode = openPolicy();
  // A project tab needs this window's project beside it; without one, a new window is the closest.
  if (mode === "tab") return canTab ? "tab" : "new";
  // Attach without asking still needs somewhere to attach to; a remote window or LightEdit can't.
  if (mode === "attach") return canAttach ? "attach" : "same";
  if (mode !== "ask") return mode;
  const r = await ask({
    title: t("app.window.askTitle"),
    // Leave room for all four (or five) actions, including New Tab for remote projects.
    width: canTab ? 640 : undefined,
    body: canAttach
      ? tx`Projects can be opened in a new window, replace the current project, be attached to the already opened projects, or open as a new tab of this window.\nHow would you like to open "${name}"?`
      : canTab
        ? tx`Projects can be opened in a new window, replace the current project, or open as a new tab of this window.\nHow would you like to open "${name}"?`
        : t("app.window.askBody", { name }),
    buttons: [
      { id: "cancel", label: t("common.cancel") },
      ...(canAttach ? [{ id: "attach", label: t("app.window.askAttach") }] : []),
      // Web "new" is a browser tab; naming the in-app tab the same would show two "New Tab" buttons.
      ...(canTab ? [{ id: "tab", label: isWebMode() ? tx("New tab in current window") : tx`New Tab` }] : []),
      { id: "new", label: isWebMode() ? tx`New Tab` : t("app.window.askNew") },
      { id: "same", label: t("app.window.askThis"), primary: true },
    ],
    checkbox: t("app.window.askRemember"),
  });
  // "Attach" can be remembered too, so "Open project in" has a value for every button.
  if (r.button !== "same" && r.button !== "new" && r.button !== "attach" && r.button !== "tab") return null;
  if (r.checked) {
    try {
      useProject.setState({
        settings: await call(commands.settingsSet("global", "general.openProjectIn", JSON.stringify(r.button))),
      });
    } catch {
      /* the choice still applies to this open */
    }
  }
  return r.button;
}

/**
 * Opens folder `path` of `target` (an SSH host or a WSL distribution): focuses the
 * window that has it, else opens it per "Open project in" or where `override` says.
 * A folder on the current target can also be attached to its workspace. `false`: cancelled.
 */
export async function openRemoteProject(
  target: RemoteTarget,
  path: string,
  here: (opening?: DevContainerOpening) => Promise<unknown> = (opening) => connectRemote(target, path, opening),
  override?: ProjectWindowOverride | null,
): Promise<boolean> {
  if (shownOutcome(await call(commands.windowOpenRemote(target, path, false, false))).kind === "focused") return true;
  const { session } = useRemote.getState();
  const connected = () => {
    const current = useRemote.getState();
    return current.session === session && !current.lost && !current.reconnecting && !current.takenOver;
  };
  const folder = path.trim();
  const allowAttach =
    !!session &&
    connected() &&
    target.kind !== "devContainer" &&
    folder.startsWith("/") &&
    sameTarget(session.target, target) &&
    session.commands.includes("workspace_attach");
  const mode = override ?? (await chooseProjectWindow(path.replace(/\/+$/, "").split("/").pop() || path, allowAttach));
  if (!mode) return false;
  if (mode === "attach") {
    if (!allowAttach || !connected()) return false;
    await confirmProjectTrust(folder, "current", true, connected);
    if (!connected()) return false;
    await call(commands.workspaceAttach(folder));
    const project = await commands.projectCurrent();
    if (project && connected()) {
      useProject.setState({ project, settings: project.settings });
      await executeAction("project.reveal", folder);
    }
    return true;
  }
  if (mode === "new" || mode === "tab") {
    await call(commands.windowOpenRemote(target, path, true, mode === "tab"));
    return true;
  }
  // Asked before leaving the project: cancelling keeps it as it is.
  const opening = target.kind === "devContainer" ? await askDevContainer(target) : undefined;
  if (opening === null) return false;
  // The remote host's project doesn't take this window's untitled buffers.
  if (!(await confirmLeaveProject(false))) return false;
  try {
    await here(opening);
    return true;
  } catch (e) {
    maybeEditorService()?.cancelClose?.();
    throw e;
  }
}
