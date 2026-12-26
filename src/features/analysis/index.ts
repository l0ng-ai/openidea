/**
 * Code analysis: Inspect Code (batch language-server diagnostics), Locate
 * Duplicates and Search / Replace Structurally, and the Python inheritance
 * inspections the IDE computes from its own graph.
 */
import { registerEditorContribution } from "@/editor/api";
import { registerActions } from "@/platform/actions";
import { provideRulePrompt } from "@/platform/inspectionControls";
import { useProject } from "@/platform/project";
import { isSwitchingTransport, projectLocation } from "@/platform/remote";
import { promptInput } from "@/workbench/inputDialogs";
import { registerOverlay, registerToolWindow } from "@/workbench/contributions";
import {
  showCodeCleanupDialog,
  showDuplicatesDialog,
  showInspectCodeDialog,
  showReformatCodeDialog,
  showRunInspectionByNameDialog,
  showStructuralDialog,
} from "./AnalysisDialogs";
import { AnalysisDialogHost } from "./dialogs";
import { resetDuplicates, showDuplicatesDiff } from "./duplicates";
import { DuplicatesHeaderActions, DuplicatesView } from "./DuplicatesView";
import { htmlRequiredTitleElementExtension } from "./htmlRequiredTitleElement";
import { pythonInheritanceExtension } from "./inheritanceInspections";
import { installInspectionProfileSync, installInspectionReports, resetInspection, runInspection } from "./inspect";
import { htmlRequiredAltAttributeExtension } from "./htmlRequiredAltAttribute";
import { htmlExtraClosingTagExtension } from "./htmlExtraClosingTag";
import { htmlEmptySelfClosingTagExtension } from "./htmlEmptySelfClosingTag";
import { pythonIncorrectDocstringExtension } from "./pythonIncorrectDocstring";
import { pythonAugmentAssignmentExtension } from "./pythonAugmentAssignment";
import { pythonDefaultArgumentExtension } from "./pythonDefaultArgument";
import { pythonDivisionByZeroExtension } from "./pythonDivisionByZero";
import { pythonMethodFirstArgAssignmentExtension } from "./pythonMethodFirstArgAssignment";
import { pythonSimplifyBooleanCheckExtension } from "./pythonSimplifyBooleanCheck";
import { pythonChainedComparisonsExtension } from "./pythonChainedComparisons";
import { pythonComparisonWithNoneExtension } from "./pythonComparisonWithNone";
import { pythonLoopTargetInspectionExtension } from "./pythonLoopTargetInspection";
import { pythonShadowingExtension } from "./pythonShadowing";
import { pythonShadowingBuiltinsExtension } from "./pythonShadowingBuiltins";
import { pythonRedundantParenthesesExtension } from "./pythonRedundantParentheses";
import { pythonListCreationExtension } from "./pythonListCreation";
import { pythonDictCreationExtension } from "./pythonDictCreation";
import { pythonSingleQuotedDocstringExtension } from "./pythonSingleQuotedDocstring";
import { pythonNestedDecoratorsExtension } from "./pythonNestedDecorators";
import { pythonDecoratorOutsideClassExtension } from "./pythonDecoratorOutsideClass";
import { pythonUnnecessaryBackslashExtension } from "./pythonUnnecessaryBackslash";
import { yamlRecursiveAliasExtension } from "./yamlRecursiveAlias";
import { yamlIncompatibleTypesExtension } from "./yamlIncompatibleTypes";
import { propertiesTrailingSpacesExtension } from "./propertiesTrailingSpaces";
import { xmlEmptyTagBodyExtension } from "./xmlEmptyTagBody";
import { defaultScope } from "./scope";
import { InspectionHeaderActions, InspectionView, useInspectionHeaderMenu } from "./InspectionView";

export function activate(): () => void {
  let location = projectLocation(useProject.getState().project?.root);
  const disposers = [
    registerEditorContribution({ id: "analysis.python-inheritance", extensions: pythonInheritanceExtension }),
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
    registerOverlay({ id: "analysis.dialogs", component: AnalysisDialogHost }),
    registerToolWindow({
      id: "inspection",
      title: "Inspection Results",
      icon: "toolwindow-inspection",
      anchor: "bottom",
      stripe: "onUse",
      order: 36,
      component: InspectionView,
      headerActions: InspectionHeaderActions,
      headerMenu: useInspectionHeaderMenu,
    }),
    registerToolWindow({
      id: "duplicates",
      title: "Duplicates",
      icon: "toolwindow-duplicates",
      anchor: "bottom",
      stripe: "onUse",
      order: 37,
      component: DuplicatesView,
      headerActions: DuplicatesHeaderActions,
    }),
    registerActions([
      {
        id: "analyze.inspectCode",
        title: "Inspect Code…",
        category: "Code",
        icon: "toolwindow-inspection",
        when: "projectOpen",
        keywords: ["inspection", "analyze", "diagnostics", "problems"],
        run: () => void showInspectCodeDialog(),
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
        run: () => void showRunInspectionByNameDialog(),
      },
      {
        id: "code.cleanup",
        title: "Code Cleanup…",
        category: "Code",
        when: "projectOpen",
        keywords: ["fix all", "cleanup", "organize imports", "reformat"],
        run: () => void showCodeCleanupDialog(),
      },
      {
        id: "code.reformatFiles",
        title: "Reformat Code…",
        description: "Reformat Code dialog for `{ files?, directories? }`, as for a project view selection.",
        category: "Code",
        hidden: true,
        when: "projectOpen",
        run: ({ arg }) => {
          const a = (arg ?? {}) as { files?: unknown; directories?: unknown };
          const paths = (v: unknown) => (Array.isArray(v) ? v.filter((p): p is string => typeof p === "string") : []);
          const targets = [
            ...paths(a.directories).map((path) => ({ path, dir: true })),
            ...paths(a.files).map((path) => ({ path, dir: false })),
          ];
          if (targets.length) showReformatCodeDialog(targets);
        },
      },
      {
        id: "analyze.locateDuplicates",
        title: "Locate Duplicates…",
        category: "Code",
        when: "projectOpen",
        keywords: ["duplicates", "clones", "copy paste", "cpd"],
        run: () => void showDuplicatesDialog(),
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
        run: () => void showStructuralDialog(false),
      },
      {
        id: "find.replaceStructural",
        title: "Replace Structurally…",
        category: "Find",
        icon: "replace",
        when: "projectOpen",
        keywords: ["ssr", "structural replace", "pattern", "ast"],
        run: () => void showStructuralDialog(true),
      },
    ]),
    registerEditorContribution({
      id: "analysis.python-simplify-boolean",
      extensions: pythonSimplifyBooleanCheckExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-loop-target-inspection",
      extensions: pythonLoopTargetInspectionExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-single-quoted-docstring",
      extensions: pythonSingleQuotedDocstringExtension,
    }),
    registerEditorContribution({ id: "analysis.python-shadowing", extensions: pythonShadowingExtension }),
    registerEditorContribution({
      id: "analysis.python-unnecessary-backslash",
      extensions: pythonUnnecessaryBackslashExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-method-first-arg-assignment",
      extensions: pythonMethodFirstArgAssignmentExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-chained-comparisons",
      extensions: pythonChainedComparisonsExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-redundant-parentheses",
      extensions: pythonRedundantParenthesesExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-comparison-with-none",
      extensions: pythonComparisonWithNoneExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-list-creation",
      extensions: pythonListCreationExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-incorrect-docstring",
      extensions: pythonIncorrectDocstringExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-nested-decorators",
      extensions: pythonNestedDecoratorsExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-dict-creation",
      extensions: pythonDictCreationExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-shadowing-builtins",
      extensions: pythonShadowingBuiltinsExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-augment-assignment",
      extensions: pythonAugmentAssignmentExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-decorator-outside-class",
      extensions: pythonDecoratorOutsideClassExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-default-argument",
      extensions: pythonDefaultArgumentExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-division-by-zero",
      extensions: pythonDivisionByZeroExtension,
    }),
    registerEditorContribution({
      id: "analysis.html-required-alt-attribute",
      extensions: htmlRequiredAltAttributeExtension,
    }),
    registerEditorContribution({
      id: "analysis.yaml-recursive-alias",
      extensions: yamlRecursiveAliasExtension,
    }),
    registerEditorContribution({
      id: "analysis.yaml-incompatible-types",
      extensions: yamlIncompatibleTypesExtension,
    }),
    registerEditorContribution({
      id: "analysis.properties-trailing-spaces",
      extensions: propertiesTrailingSpacesExtension,
    }),
    registerEditorContribution({
      id: "analysis.html-extra-closing-tag",
      extensions: htmlExtraClosingTagExtension,
    }),
    registerEditorContribution({
      id: "analysis.html-required-title-element",
      extensions: htmlRequiredTitleElementExtension,
    }),
    registerEditorContribution({
      id: "analysis.html-empty-self-closing-tag",
      extensions: htmlEmptySelfClosingTagExtension,
    }),
    registerEditorContribution({
      id: "analysis.xml-empty-tag-body",
      extensions: xmlEmptyTagBodyExtension,
    }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
