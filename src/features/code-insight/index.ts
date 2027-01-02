/**
 * Code insight: Problems tool window, Find / Show Usages, call and
 * type hierarchies, and language server status. Editor-side LSP features live
 * in `editor/lsp`; the two talk only through actions.
 */
import { lazyWhen, lazyComponent } from "@/ui";
import { alsoInDiff } from "@/editor/lsp/lsp";
import { forgetInheritanceGraph } from "@/editor/navigation/inheritanceGraph";
import { registerActions } from "@/platform/actions";
import { useProject, basename } from "@/platform/project";
import { isSwitchingTransport, projectLocation, useRemote } from "@/platform/remote";
import {
  registerAgentContextSource,
  registerMenuGroup,
  registerOverlay,
  registerStatusItem,
  registerToolWindow,
} from "@/workbench/contributions";
import { getContext } from "@/platform/context";
import { formatMessage, tx } from "@/platform/i18n";
import { showContextMenu } from "@/ui/Menu";
import { clearProblems, installProblemsEvents, problemsReport, useProblems } from "./problemsStore";
import { installProblemDecorations } from "./decorations";
import { useProblemsHeaderMenu } from "./problemsViewState";
import { canExportUsages, exportUsagesToTextFile } from "./usagesExport";
import { FindUsagesSettingsOverlay, openFindUsagesSettings } from "./FindUsagesDialog";
import {
  findUsages,
  recentUsageSearches,
  rerunActiveUsages,
  rerunRecentUsages,
  resetUsages,
  showUsageResults,
  showUsagesPopup,
  usagesTreeActions,
  useUsagesPopup,
} from "./usages";
import { viewContext, type CaretContext } from "./ipc";
import { showBytecode } from "./bytecode";
import type { HierarchyMode } from "./hierarchy";
import { installServerEvents, linterCovers } from "./servers";
import { ServerStatus } from "./ServerStatus";
import { reportProblems } from "./problemsReport";
import { showTargetFiles } from "./targetFiles";
import { installWorkspaceEditUndo } from "./workspaceUndo";
import { useUsagesHeaderMenu } from "./usagesOptionsMenu";

const UsagesTabs = lazyComponent(() => import("./UsagesView").then((m) => m.UsagesTabs));
const UsagesView = lazyComponent(() => import("./UsagesView").then((m) => m.UsagesView));

const ProblemsTabs = lazyComponent(() => import("./ProblemsView").then((m) => m.ProblemsTabs));
const ProblemsView = lazyComponent(() => import("./ProblemsView").then((m) => m.ProblemsView));

const UsagesPopup = lazyWhen(
  () => useUsagesPopup((s) => s.open),
  () => import("./UsagesPopup").then((m) => m.UsagesPopup),
);

/** Set once a hierarchy was shown; before that there is none to reset or export. */
let hierarchy: typeof import("./hierarchy") | null = null;
const loadHierarchy = async () => (hierarchy = await import("./hierarchy"));
const showHierarchy = async (mode: HierarchyMode) => (await loadHierarchy()).showHierarchy(mode);

const loadHierarchyView = () => Promise.all([import("./HierarchyView"), loadHierarchy()]).then(([view]) => view);
const HierarchyTabs = lazyComponent(() => loadHierarchyView().then((m) => m.HierarchyTabs));
const HierarchyView = lazyComponent(() => loadHierarchyView().then((m) => m.HierarchyView));

const EDITOR_WHEN = "textEditorActive && (editorFocus || !toolWindowFocus) && !embeddedEditorFocus";

/** Recent Find Usages: IDEA's list of the last searches; the chosen one runs again in the tool window. */
function showRecentUsages() {
  const items = recentUsageSearches().map((search) => ({
    label: search.symbol ? formatMessage(tx("Usages of '{symbol}'"), { symbol: search.symbol }) : tx("Usages"),
    verbatim: true,
    shortcut: `${basename(search.path)}:${search.line + 1}`,
    run: () => void rerunRecentUsages(search),
  }));
  showContextMenu("center", items, { title: "Recent Find Usages" });
}

function useErrorBadge(): number | null {
  return useProblems((s) => s.counts.error || null);
}

export function activate(): () => void {
  let location = projectLocation(useProject.getState().project?.root);
  const resetProject = () => {
    forgetInheritanceGraph();
    clearProblems();
    resetUsages();
    hierarchy?.resetHierarchy();
  };
  const unsubProject = useProject.subscribe((s, prev) => {
    const from = location;
    location = projectLocation(s.project?.root);
    // Another host can have a project at the same path.
    if (s.project?.root === prev.project?.root && (location === from || isSwitchingTransport())) return;
    resetProject();
  });
  const unsubRemote = useRemote.subscribe((s, prev) => {
    if (!prev.session) return;
    if (s.session !== prev.session || (s.lost !== null && prev.lost === null)) resetProject();
  });
  const disposers = [
    unsubProject,
    unsubRemote,
    installProblemsEvents(),
    registerAgentContextSource({
      id: "problems",
      title: "Problems",
      description: "The project's errors and warnings",
      icon: "problems",
      resolve: async () => {
        const root = useProject.getState().project?.root;
        const text = root ? problemsReport(useProblems.getState().map, root) : null;
        return text ? { kind: "block", info: "problems", text } : null;
      },
    }),
    reportProblems(),
    installProblemDecorations(),
    installServerEvents(),
    // WebStorm's editor popup offers Fix ESLint / Stylelint Problems wherever that linter lints the file.
    registerMenuGroup({
      id: "codeInsight.eslint",
      menus: ["editor"],
      order: 40,
      items: (_menu, { paths }) => {
        if (paths.length !== 1) return [];
        const language = getContext().editorLangId as string | null;
        return [
          ["eslint", "code.fixEslintProblems"],
          ["stylelint", "code.fixStylelintProblems"],
        ]
          .filter(([server]) => linterCovers(server!, paths[0]!, language))
          .map(([, action]) => ({ kind: "action" as const, action: action! }));
      },
    }),
    installWorkspaceEditUndo(),
    registerToolWindow({
      id: "problems",
      title: "Problems",
      icon: "toolwindow-problems",
      anchor: "bottom",
      order: 30,
      component: ProblemsView,
      headerContent: ProblemsTabs,
      headerMenu: useProblemsHeaderMenu,
      useBadge: useErrorBadge,
    }),
    registerToolWindow({
      id: "usages",
      title: "Find Usages",
      icon: "toolwindow-usages",
      anchor: "bottom",
      stripe: "onUse",
      sessionContent: true,
      order: 35,
      component: UsagesView,
      headerContent: UsagesTabs,
      headerMenu: useUsagesHeaderMenu,
    }),
    registerToolWindow({
      id: "hierarchy",
      title: "Hierarchy",
      icon: "toolwindow-hierarchy",
      anchor: "right",
      stripe: "onUse",
      order: 40,
      component: HierarchyView,
      headerContent: HierarchyTabs,
    }),
    registerStatusItem({
      id: "code-insight.servers",
      align: "right",
      // IDEA: after Position, before LineSeparator.
      priority: 25,
      component: ServerStatus,
      title: "Language Services",
    }),
    registerOverlay({ id: "code-insight.usagesPopup", component: UsagesPopup }),
    registerOverlay({ id: "code-insight.findUsagesSettings", component: FindUsagesSettingsOverlay }),
    registerActions([
      alsoInDiff(
        {
          id: "find.usages",
          title: "Find Usages",
          category: "Find",
          when: EDITOR_WHEN,
          run: ({ arg }: { arg?: unknown }) => findUsages(arg as CaretContext | undefined),
        },
        (view) => findUsages(viewContext(view)),
      ),
      alsoInDiff(
        {
          id: "find.showUsages",
          title: "Show Usages",
          category: "Find",
          when: `${EDITOR_WHEN} || usagesWidenable`,
          run: () => showUsagesPopup(),
        },
        (view) => showUsagesPopup(viewContext(view)),
      ),
      {
        id: "find.recentUsages",
        title: "Recent Find Usages",
        category: "Find",
        when: "projectOpen",
        enabled: () => recentUsageSearches().length > 0,
        run: showRecentUsages,
      },
      alsoInDiff(
        {
          id: "find.usagesSettings",
          title: "Find Usages Settings…",
          category: "Find",
          icon: "settings",
          keywords: ["find usages", "options", "skip one usage", "scope", "text occurrences"],
          when: EDITOR_WHEN,
          run: () => openFindUsagesSettings(),
        },
        (view) => openFindUsagesSettings(viewContext(view)),
      ),
      {
        // ⌘R in the Find Usages tool window, as in IDEA.
        id: "usages.rerun",
        title: "Rerun Find Usages",
        category: "Find",
        icon: "rerun",
        when: "projectOpen && activeToolWindow == 'usages'",
        run: rerunActiveUsages,
      },
      {
        id: "usages.expandAll",
        title: "Expand All",
        category: "Find",
        icon: "expand-all",
        when: "projectOpen && activeToolWindow == 'usages'",
        keyWhen: "!embeddedEditorFocus && !findBarFocus",
        run: () => usagesTreeActions.setAll?.(false),
      },
      {
        id: "usages.collapseAll",
        title: "Collapse All",
        category: "Find",
        icon: "collapse-all",
        when: "projectOpen && activeToolWindow == 'usages'",
        keyWhen: "!embeddedEditorFocus && !findBarFocus",
        run: () => usagesTreeActions.setAll?.(true),
      },
      {
        // IDEA's ExportToTextFile in the Find tool window.
        id: "usages.exportToTextFile",
        title: "Export to Text File…",
        description: "Save the Find Usages results as a text file",
        category: "Find",
        icon: "export",
        when: "projectOpen && activeToolWindow == 'usages'",
        keywords: ["usages", "results", "save", "report", "txt"],
        enabled: canExportUsages,
        run: exportUsagesToTextFile,
      },
      {
        id: "find.showUsageResults",
        title: "Show Usage Results",
        category: "Find",
        hidden: true,
        description:
          "Shows `{ symbol, locations }` (found elsewhere, e.g. by Safe Delete) in the Find Usages tool window.",
        run: ({ arg }) => showUsageResults(arg),
      },
      {
        id: "navigate.chooseTargetFile",
        title: "Choose Target File",
        category: "Navigate",
        hidden: true,
        description: "Shows a chooser of the targets given as its argument (e.g. the classes a console link can mean).",
        run: ({ arg }) => showTargetFiles(arg as Parameters<typeof showTargetFiles>[0]),
      },
      {
        id: "navigate.callHierarchy",
        title: "Call Hierarchy",
        category: "Navigate",
        when: EDITOR_WHEN,
        run: () => showHierarchy("call"),
      },
      {
        id: "navigate.typeHierarchy",
        title: "Type Hierarchy",
        category: "Navigate",
        // IDEA: Ctrl+H works on a class selected in the Project tree as well as at the editor caret.
        when: `${EDITOR_WHEN} || projectViewFocus`,
        run: () => showHierarchy("type"),
      },
      {
        id: "navigate.methodHierarchy",
        title: "Method Hierarchy",
        category: "Navigate",
        when: EDITOR_WHEN,
        run: () => showHierarchy("method"),
      },
      {
        // IDEA's ExportToTextFile in the Hierarchy tool window.
        id: "hierarchy.exportToTextFile",
        title: "Export to Text File…",
        description: "Save the hierarchy as a text file",
        category: "Navigate",
        icon: "export",
        when: "projectOpen && activeToolWindow == 'hierarchy'",
        keywords: ["hierarchy", "callers", "subtypes", "save", "report", "txt"],
        enabled: () => hierarchy?.canExportHierarchy() ?? false,
        run: () => import("./hierarchyExport").then((m) => m.exportHierarchyToTextFile()),
      },
      {
        id: "view.showBytecode",
        title: "Show Bytecode",
        description: "Shows the javap output of the compiled class at the caret",
        category: "View",
        when: `${EDITOR_WHEN} && editorLangId == java`,
        keywords: ["javap", "class file", "disassemble"],
        run: () => showBytecode(),
      },
    ]),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
