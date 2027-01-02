/**
 * One policy for AI features on the client: a `.noai` marker file in the project root
 * turns them off for that project alone; other projects keep working.
 *
 * The backend applies the same policy (stopping agents, automations, the built-in MCP
 * server and inline completion for that project); this module hides the UI and publishes
 * the `aiEnabled` context key for action `when` clauses. It re-probes `.noai` when the
 * project changes and when the host reports the marker changed, so adding/removing it
 * reacts live.
 */
import { create } from "zustand";
import { clearContext, setContext } from "./context";
import { call, commands, isTauri, onIdeEvent } from "./ipc";
import { samePath, useProject } from "./project";

export const NOAI_FILE = ".noai";

/** `SettingsChanged` key the host emits when a project's `.noai` marker changes. */
export const NOAI_CHANGED_KEY = "ai.noai";

interface AiPolicyState {
  /** Whether the open project's root has a `.noai` marker. */
  projectNoai: boolean;
}

export const useAiPolicy = create<AiPolicyState>(() => ({ projectNoai: false }));

/** Whether AI features run for the open project (off only when its root has `.noai`). */
export function aiFeaturesEnabled(projectNoai: boolean = useAiPolicy.getState().projectNoai): boolean {
  return !projectNoai;
}

/** Reactive policy for components: re-renders when the marker changes. */
export function useAiEnabled(): boolean {
  return !useAiPolicy((s) => s.projectNoai);
}

/** Path of the `.noai` marker inside project root `root`. */
export function noaiMarkerPath(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, "");
  const sep = trimmed.includes("\\") && !trimmed.includes("/") ? "\\" : "/";
  return `${trimmed}${sep}${NOAI_FILE}`;
}

/** Installs the live `.noai` probe and publishes `aiEnabled` to actions/menus. */
export function installAiPolicy(): () => void {
  let generation = 0;
  const syncContext = () => setContext("aiEnabled", aiFeaturesEnabled());
  const sync = async () => {
    const root = useProject.getState().project?.root;
    const request = ++generation;
    let noai = false;
    if (root && isTauri()) {
      noai = (await call(commands.fsEntryKind(noaiMarkerPath(root))).catch(() => null)) === "file";
    }
    if (request !== generation || useProject.getState().project?.root !== root) return;
    if (useAiPolicy.getState().projectNoai !== noai) useAiPolicy.setState({ projectNoai: noai });
    syncContext();
  };
  syncContext();
  void sync();
  const offs = [
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) {
        syncContext();
        void sync();
      }
    }),
    useAiPolicy.subscribe(syncContext),
    onIdeEvent("fsChanged", (event) => {
      const root = useProject.getState().project?.root;
      if (!root) return;
      const marker = noaiMarkerPath(root);
      const paths = [...event.created, ...event.modified, ...event.removed];
      if (paths.some((p) => samePath(p, marker))) void sync();
    }),
    onIdeEvent("settingsChanged", (event) => {
      if (event.key === NOAI_CHANGED_KEY) void sync();
    }),
  ];
  return () => {
    generation++;
    offs.forEach((off) => off());
    clearContext("aiEnabled");
  };
}
