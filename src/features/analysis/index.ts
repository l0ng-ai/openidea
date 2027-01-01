/**
 * Code analysis: Inspect Code (batch language-server diagnostics), Locate
 * Duplicates and Search / Replace Structurally, and the Python inheritance
 * inspections the IDE computes from its own graph.
 */
import { activateForLanguages } from "@/editor/languageActivation";
import { registerActions } from "@/platform/actions";
import { lazyFunction } from "@/platform/lazyFunction";
import { provideRulePrompt } from "@/platform/inspectionControls";
import { useProject } from "@/platform/project";
import { isSwitchingTransport, projectLocation } from "@/platform/remote";
import { lazyComponent, lazyWhen } from "@/ui";
import { promptInput } from "@/workbench/inputDialogs";
import { registerOverlay, registerToolWindow } from "@/workbench/contributions";
import { useDialogs } from "./dialogStack";
import { resetDuplicates, showDuplicatesDiff } from "./duplicates";
import {
  canExportInspection,
  installInspectionProfileSync,
  installInspectionReports,
  resetInspection,
  runInspection,
  useInspection,
} from "./inspect";
import { defaultScope } from "./scope";
import { useInspectionHeaderMenu } from "./inspectionOptions";

const dialogs = () => import("./AnalysisDialogs");
const showInspectCodeDialog = lazyFunction(dialogs, "showInspectCodeDialog");
const showRunInspectionByNameDialog = lazyFunction(dialogs, "showRunInspectionByNameDialog");
const showCodeCleanupDialog = lazyFunction(dialogs, "showCodeCleanupDialog");
const showReformatCodeDialog = lazyFunction(dialogs, "showReformatCodeDialog");
const showDuplicatesDialog = lazyFunction(dialogs, "showDuplicatesDialog");
const exportInspection = lazyFunction(() => import("./inspectionExport"), "exportInspection");
const showStructuralDialog = lazyFunction(dialogs, "showStructuralDialog");

const DialogHost = lazyWhen(
  () => useDialogs((s) => s.stack.length > 0),
  () => import("./dialogs").then((m) => m.AnalysisDialogHost),
);

export function activate(): () => void {
  let location = projectLocation(useProject.getState().project?.root);
  const disposers = [
    activateForLanguages("analysis.python", ["python"], () => import("./pythonInspections")),
    activateForLanguages("analysis.markup", ["html", "xml", "yaml", "properties"], () => import("./markupInspections")),
    activateForLanguages(
      "analysis.styles",
      ["css", "scss", "sass", "less", "html", "vue", "svelte"],
      () => import("./styleInspections"),
    ),
    installInspectionProfileSync(),
    installInspectionReports(),
    provideRulePrompt(promptInput),
    useProject.subscribe((s, prev) => {
      const from = location;
      location = projectLocation(s.project?.root);
      // Another host can have a project at the same path.
      if (s.project?.root === prev.project?.root && (location === from || isSwitchingTransport())) return;
      resetInspection();
      resetDuplicates();
    }),
    registerOverlay({ id: "analysis.dialogs", component: DialogHost }),
    registerToolWindow({
      id: "inspection",
      title: "Inspection Results",
      icon: "toolwindow-inspection",
      anchor: "bottom",
      stripe: "onUse",
      order: 36,
      component: lazyComponent(() => import("./InspectionView").then((m) => m.InspectionView)),
      headerActions: lazyComponent(() => import("./InspectionView").then((m) => m.InspectionHeaderActions)),
      headerMenu: useInspectionHeaderMenu,
    }),
    registerToolWindow({
      id: "duplicates",
      title: "Duplicates",
      icon: "toolwindow-duplicates",
      anchor: "bottom",
      stripe: "onUse",
      order: 37,
      component: lazyComponent(() => import("./DuplicatesView").then((m) => m.DuplicatesView)),
      headerActions: lazyComponent(() => import("./DuplicatesView").then((m) => m.DuplicatesHeaderActions)),
    }),
    registerActions([
      {
        id: "analyze.inspectCode",
        title: "Inspect Code…",
        category: "Code",
        icon: "toolwindow-inspection",
        when: "projectOpen",
        keywords: ["inspection", "analyze", "diagnostics", "problems"],
        run: () => showInspectCodeDialog(),
      },
      {
        // IDEA's "Inspect Code with Editor Settings": the current file, no scope dialog.
        id: "analyze.inspectFile",
        title: "Inspect Current File",
        category: "Code",
        icon: "toolwindow-inspection",
        when: "projectOpen && textEditorActive",
        keywords: ["inspect code with editor settings", "inspection", "analyze file"],
        run: () => runInspection(defaultScope("file")),
      },
      {
        id: "analyze.runInspectionByName",
        title: "Run Inspection by Name…",
        category: "Code",
        icon: "toolwindow-inspection",
        when: "projectOpen",
        keywords: ["inspection by name", "run inspection", "analyze"],
        run: () => showRunInspectionByNameDialog(),
      },
      {
        id: "inspection.exportToHtml",
        title: "Export Inspection Results to HTML…",
        category: "Code",
        icon: "export",
        when: "projectOpen",
        keywords: ["inspection", "problems", "save", "report"],
        enabled: () => canExportInspection(useInspection.getState()),
        run: () => exportInspection("html"),
      },
      {
        id: "inspection.exportToXml",
        title: "Export Inspection Results to XML…",
        category: "Code",
        icon: "export",
        when: "projectOpen",
        keywords: ["inspection", "problems", "save", "report"],
        enabled: () => canExportInspection(useInspection.getState()),
        run: () => exportInspection("xml"),
      },
      {
        id: "code.cleanup",
        title: "Code Cleanup…",
        category: "Code",
        when: "projectOpen",
        keywords: ["fix all", "cleanup", "organize imports", "reformat"],
        run: () => showCodeCleanupDialog(),
      },
      {
        id: "code.reformatFiles",
        title: "Reformat Code…",
        description: "Reformat Code dialog for `{ files?, directories? }`, as for a project view selection.",
        category: "Code",
        hidden: true,
        when: "projectOpen",
        run: async ({ arg }) => {
          const a = (arg ?? {}) as { files?: unknown; directories?: unknown };
          const paths = (v: unknown) => (Array.isArray(v) ? v.filter((p): p is string => typeof p === "string") : []);
          const targets = [
            ...paths(a.directories).map((path) => ({ path, dir: true })),
            ...paths(a.files).map((path) => ({ path, dir: false })),
          ];
          if (targets.length) await showReformatCodeDialog(targets);
        },
      },
      {
        id: "analyze.locateDuplicates",
        title: "Locate Duplicates…",
        category: "Code",
        when: "projectOpen",
        keywords: ["duplicates", "clones", "copy paste", "cpd"],
        run: () => showDuplicatesDialog(),
      },
      {
        id: "analysis.duplicates.showDiff",
        title: "Show Diff",
        description: "Compares the selected duplicate with the first one of its group, or the group's first two",
        category: "Code",
        icon: "diff",
        hidden: true,
        keymap: true,
        when: "activeToolWindow == 'duplicates'",
        keyWhen: "activeToolWindow == 'duplicates'",
        // Enabled even with nothing to compare: a disabled claim would hand the key to Git's Show Diff.
        run: () => showDuplicatesDiff(),
      },
      {
        id: "find.structural",
        title: "Search Structurally…",
        category: "Find",
        icon: "search",
        when: "projectOpen",
        keywords: ["ssr", "structural search", "pattern", "ast"],
        run: () => showStructuralDialog(false),
      },
      {
        id: "find.replaceStructural",
        title: "Replace Structurally…",
        category: "Find",
        icon: "replace",
        when: "projectOpen",
        keywords: ["ssr", "structural replace", "pattern", "ast"],
        run: () => showStructuralDialog(true),
      },
    ]),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
