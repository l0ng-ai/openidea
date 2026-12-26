/** What the Problems window shows and how; the window itself loads when it is shown. */
/** Problems tool window: "File" (current editor) and "Project Errors" tabs. */
import { create } from "zustand";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { type MenuItem } from "@/ui";
import { DEFAULT_PROBLEM_ORDER, type ProblemOrder } from "./problemsStore";

export type Tab = "file" | "project";

export interface ViewState {
  tab: Tab;
  show: Record<"error" | "warning" | "info", boolean>;
  setTab(tab: Tab): void;
  toggle(sev: "error" | "warning" | "info"): void;
}

export const useProblemsView = create<ViewState>((set) => ({
  tab: "file",
  show: { error: true, warning: true, info: true },
  setTab: (tab) => set({ tab }),
  toggle: (sev) => set((s) => ({ show: { ...s.show, [sev]: !s.show[sev] } })),
}));

// ---------------------------------------------------------------------------
// View options (persisted), in the tool window's ⋮ menu. IDEA's defaults:
// no autoscroll, no preview, sorted by severity.

const OPTIONS_KEY = "openidea.problems.view.v1";

export interface ProblemsOptions extends ProblemOrder {
  /** Selecting a problem opens it in the editor. */
  autoscroll: boolean;
  /** Source preview in the Problems tool window. */
  preview: boolean;
  /** A file's problems under the inspection that reported them. */
  groupByInspection: boolean;
}

function loadOptions(): Partial<ProblemsOptions> {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(OPTIONS_KEY) ?? "{}") as Partial<ProblemsOptions>;
  } catch {
    return {};
  }
}

export const useProblemsOptions = create<ProblemsOptions>(() => ({
  autoscroll: false,
  preview: false,
  groupByInspection: false,
  ...DEFAULT_PROBLEM_ORDER,
  ...loadOptions(),
}));

useProblemsOptions.subscribe((s) => {
  try {
    globalThis.localStorage?.setItem(OPTIONS_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
});

/** The Problems tool window's ⋮ menu entries. */
export function useProblemsHeaderMenu(): MenuItem[] {
  const o = useProblemsOptions();
  const tscWatch = useProject((s) => s.settings?.languages?.typescript?.watchProblems ?? false);
  const hasProject = useProject((s) => s.project !== null);
  const toggle = (key: keyof ProblemsOptions) => () => useProblemsOptions.setState({ [key]: !o[key] });
  return [
    { kind: "header", label: "Sort By" },
    { id: "bySeverity", label: "Severity", checked: o.bySeverity, run: toggle("bySeverity") },
    { id: "byName", label: "Name", checked: o.byName, run: toggle("byName") },
    { kind: "separator" },
    {
      id: "groupByInspection",
      label: "Group by Inspection",
      checked: o.groupByInspection,
      run: toggle("groupByInspection"),
    },
    { kind: "separator" },
    { id: "preview", label: "Show Preview", checked: o.preview, run: toggle("preview") },
    { id: "autoscroll", label: "Autoscroll to Source", checked: o.autoscroll, run: toggle("autoscroll") },
    { kind: "separator" },
    {
      id: "tscWatch",
      label: "TypeScript Project Errors (tsc --watch)",
      checked: tscWatch,
      disabled: !hasProject,
      run: () => void setTscWatch(!tscWatch),
    },
  ];
}

/** Runs the project's own `tsc --watch` and lists its errors in Problems (project setting). */
async function setTscWatch(on: boolean) {
  const settings = await call(
    commands.settingsSet("project", "languages.typescript.watchProblems", JSON.stringify(on)),
  );
  useProject.setState({ settings });
}
