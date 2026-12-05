/** Where a project opens when this window already has one: System Settings › Project › "Open project in". */
import { t, tx } from "@/platform/i18n";
import { call, commands, type RemoteTarget } from "@/platform/ipc";
import { confirmLeaveProject, useProject } from "@/platform/project";
import { connectRemote, isRemoteWindow } from "@/platform/remote";
import { isWebMode } from "@/platform/webBridge";
import { isMacHost } from "@/platform/keymap";
import { ask } from "./messages";
import { maybeEditorService } from "./contributions";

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
  allowAttach = true,
): Promise<"new" | "same" | "attach" | "tab" | null> {
  const { project, lightEdit } = useProject.getState();
  if (!project && !lightEdit) return "same";
  // Attach adds a local folder to this local window's workspace; a project tab is a window of its
  // own joined to this one's group, so it takes remote projects and remote windows too.
  const canTab = !!project;
  const canAttach = allowAttach && canTab && !isRemoteWindow();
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
 * window that has it, else opens it in a new window, a project tab of this window or
 * (`here`) this one per "Open project in", or where `override` says. `false`: cancelled.
 */
export async function openRemoteProject(
  target: RemoteTarget,
  path: string,
  here: () => Promise<unknown> = () => connectRemote(target, path),
  override?: ProjectWindowOverride | null,
): Promise<boolean> {
  if ((await call(commands.windowOpenRemote(target, path, false, false))).kind === "focused") return true;
  const mode = override ?? (await chooseProjectWindow(path.replace(/\/+$/, "").split("/").pop() || path, false));
  if (!mode) return false;
  if (mode === "new" || mode === "tab") {
    await call(commands.windowOpenRemote(target, path, true, mode === "tab"));
    return true;
  }
  // The remote host's project doesn't take this window's untitled buffers.
  if (!(await confirmLeaveProject(false))) return false;
  try {
    await here();
    return true;
  } catch (e) {
    maybeEditorService()?.cancelClose?.();
    throw e;
  }
}
