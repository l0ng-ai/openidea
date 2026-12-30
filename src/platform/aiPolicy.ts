/**
 * One policy for AI features on the client: the global `ai.enabled` setting (default
 * on) and a `.noai` marker file in the project root. Project settings cannot turn
 * features back on: `ai` is a user-only setting and `.noai` always disables them.
 *
 * The backend applies the same policy (stopping agents, automations, the MCP server
 * and inline completion); this module hides the UI and publishes the `aiEnabled`
 * context key for action `when` clauses. It re-probes `.noai` when files or the
 * `ai` setting change, so adding/removing the marker reacts live.
 */
import { create } from "zustand";
import type { Settings } from "@/bindings";
import { clearContext, setContext } from "./context";
import { call, commands, isTauri, onIdeEvent } from "./ipc";
import { samePath, useProject } from "./project";

export const NOAI_FILE = ".noai";

interface AiPolicyState {
  /** Whether the open project's root has a `.noai` marker. */
  projectNoai: boolean;
}

export const useAiPolicy = create<AiPolicyState>(() => ({ projectNoai: false }));

/** Whether the global switch is on (the setting defaults to on). */
export function globalAiEnabled(settings: Settings | null | undefined = useProject.getState().settings): boolean {
  const ai = (settings as { ai?: { enabled?: boolean } | null } | null)?.ai;
  return ai?.enabled !== false;
}

/** Effective policy for the current project (or globally when none is open). */
export function aiFeaturesEnabled(
  settings: Settings | null | undefined = useProject.getState().settings,
  projectNoai: boolean = useAiPolicy.getState().projectNoai,
): boolean {
  return globalAiEnabled(settings) && !projectNoai;
}

/** Why AI features are off, or `null` when they are on. */
export function aiDisabledReason(
  settings: Settings | null | undefined = useProject.getState().settings,
  projectNoai: boolean = useAiPolicy.getState().projectNoai,
): string | null {
  if (!globalAiEnabled(settings))
    return "AI features are turned off in Settings › Appearance & Behavior › System Settings › AI";
  if (projectNoai) return `AI features are disabled for this project by its ${NOAI_FILE} file`;
  return null;
}

/** Reactive effective policy for components: re-renders when the setting or marker changes. */
export function useAiEnabled(): boolean {
  const global = useProject((s) => globalAiEnabled(s.settings));
  const noai = useAiPolicy((s) => s.projectNoai);
  return global && !noai;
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
      const rootChanged = s.project?.root !== prev.project?.root;
      const globalChanged = globalAiEnabled(s.settings) !== globalAiEnabled(prev.settings);
      if (rootChanged || globalChanged) {
        syncContext();
        if (rootChanged) void sync();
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
      if (event.key === "ai" || event.key.startsWith("ai.")) {
        syncContext();
        void sync();
      }
    }),
  ];
  return () => {
    generation++;
    offs.forEach((off) => off());
    clearContext("aiEnabled");
  };
}
