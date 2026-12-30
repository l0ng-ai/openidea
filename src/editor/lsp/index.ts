import { EditorView, tooltips } from "@codemirror/view";
import { MOVE_TO_FILE_COMMAND, moveToFile } from "./typescriptCommands";
import { chooseRoslynAction, ROSLYN_NESTED_COMMAND } from "./roslynActions";
import { serverCodeLenses } from "./serverCodeLens";
/**
 * LSP-backed editor features: completion, diagnostics, hover / quick docs,
 * parameter info, navigation, document highlights, intentions, rename,
 * formatting, inlay hints, inline completion and semantic highlighting. Everything is contributed
 * through `editor/api` as CodeMirror extensions plus actions; editor/core is
 * never imported.
 */
import { historyGroupExtension } from "./historyGroup";
import type { Extension } from "@codemirror/state";
import {
  blockRangeFormatter,
  registerEditorContribution,
  type EditorDocContext,
  type WorkingCopyResolver,
} from "@/editor/api";
import {
  registerEditorBanner,
  registerOverlay,
  registerStatusItem,
  registerToolWindow,
} from "@/workbench/contributions";
import { lspDoc, workingCopyTarget } from "./lsp";
import { hintExtension } from "./hint";
import { registerKeyClaim } from "@/platform/keymap";
import { completionExtension, lookupTabClaim } from "./completion";
import { inplaceRenameExtension } from "./inplaceRename";
import { diagnosticsExtension, installDiagnosticsEvents } from "./diagnostics";
import { hoverExtension, installDocumentationAutoUpdate } from "./hover";
import { parameterTabKeys, signatureExtension } from "./signature";
import { navigationExtension, workingCopyNavigation } from "./navigation";
import { intentionsExtension, registerClientCommand } from "./intentions";
import { inlayExtension } from "./inlay";
import { inlineCompletionExtension, registerInlineCompletionActions } from "./inlineCompletion";
import { semanticExtension } from "./semantic";
import { usagesLensExtension } from "./codeLens";
import { implementationsLens } from "./implementationLens";
import { unimplementedFunctionsExtension } from "./semantic/cpp/unimplemented";
import { unnecessaryBlockStatementExtension } from "./semantic/java/unnecessaryBlockStatement";
import { multipleVariablesInDeclarationExtension } from "./semantic/java/multipleVariablesInDeclaration";
import { defaultNotLastCaseInSwitchExtension } from "./semantic/java/defaultNotLastCaseInSwitch";
import { missortedModifiersExtension } from "./semantic/java/missortedModifiers";
import { textLabelInSwitchStatementExtension } from "./semantic/java/textLabelInSwitchStatement";
import { unnecessaryLabelOnBreakStatementExtension } from "./semantic/java/unnecessaryLabelOnBreakStatement";
import { arrowFunctionBracesExtension } from "./semantic/javascript/arrowFunctionBraces";
import { forLoopReplaceableByWhileExtension } from "./semantic/java/forLoopReplaceableByWhile";
import { operatorAssignmentExtension } from "./semantic/javascript/operatorAssignment";
import { shorthandPropertyExtension } from "./semantic/javascript/shorthandProperty";
import { duplicateAlternationBranchExtension } from "./semantic/javascript/duplicateAlternationBranch";
import { stringConcatenationExtension } from "./semantic/javascript/stringConcatenation";
import { traditionalArrayLiteralExtension } from "./semantic/php/traditionalArrayLiteral";
import { phpUnnecessaryDoubleQuotesExtension } from "./semantic/php/unnecessaryDoubleQuotes";
import { phpUnnecessaryElseBranchExtension } from "./semantic/php/unnecessaryElseBranch";
import { phpSwitchMatchExtension } from "./semantic/php/switchMatch";
import { phpIssetNestedAccessExtension } from "./semantic/php/issetNestedAccess";
import { arrayPushSingleElementExtension } from "./semantic/php/arrayPushSingleElement";
import { phpVoidReturnValueExtension } from "./semantic/php/voidReturnValue";
import { phpModernCallsExtension } from "./semantic/php/modernCalls";
import { phpUnnecessaryStopStatementExtension } from "./semantic/php/unnecessaryStopStatement";
import { autoImportExtension } from "./autoImport";
import { importPopupExtension } from "./importPopup";
import { jsxAttrValueExtension } from "./jsxAttrValue";
import { docCommentStubExtension } from "./docCommentStub";
import { pythonDocstringCompletionExtension } from "./semantic/python/docstringCompletion";
import { formatBlockRange } from "./format";
import { importsOnPasteExtension, registerImportsOnPasteActions } from "./importsOnPaste";
import { installConfigurationNavigationEvents } from "./configurationNavigation";
import { installJavaModuleNavigationEvents } from "./javaModuleNavigation";
import { installAvailabilityEvents } from "./availability";
import { registerActionsOnSave, registerFormatOnSave, registerLspActions } from "./actions";
import { lspTheme } from "./theme";
import { inspectionWidgetExtension } from "./inspectionWidget";
import { unresolvedReferences } from "./fileReferences";
import { syntaxErrorsExtension } from "./syntaxErrors";
import { spellingExtension } from "./spelling";
import { UsagesStatus } from "./UsagesStatus";
import { lazyComponent, lazyWhen } from "@/ui";
import { useTypeFromJson } from "./semantic/go/generateFromJson";
import { DOCUMENTATION_WINDOW } from "./docs";
import { prefetchMarkdown } from "./markdown";
import { outsideProjectBanner } from "./outsideProject";
import {
  implementationGutter,
  pythonStubGutter,
  registerNavigationActions,
  springAopGutter,
  springEventGutter,
  recursionGutter,
  lambdaGutter,
  phpInheritDoc,
  springBeanGutter,
  PYTHON_CREATE_TEST_DIALOG_ID,
} from "@/editor/navigation";
import {
  useExtractInterfaceDialog,
  useHierarchyDialog,
  usePythonMoveDialog,
  useSignatureDialog,
} from "@/editor/refactor/dialogStores";
import { usePythonCreateTestDialog } from "@/editor/navigation/pythonTestDialogStore";
import { lazyFunction } from "@/platform/lazyFunction";
import { useMemberChooser } from "./memberChooser";
import { useLspPopup } from "./popupStore";

const LspPopups = lazyWhen(
  () => useLspPopup((s) => s.popup !== null),
  () => import("./Popups").then((m) => m.LspPopups),
  { prefetch: true },
);
const DocumentationWindow = lazyComponent(() => import("./Popups").then((m) => m.DocumentationWindow));

/** Languages clangd serves: their prototypes without a definition are greyed out. */
const C_FAMILY = new Set(["c", "cpp", "objective-c", "objective-cpp"]);
/** Languages the JavaScript grammar reads: their built-in JavaScript inspections run. */
const JS_FAMILY = new Set(["javascript", "javascriptreact", "typescript", "typescriptreact", "svelte"]);

/** `java.action.applyRefactoringCommand`: the refactorings JDT LS offers as code actions. */
const JAVA_REFACTORING_COMMAND = "java.action.applyRefactoringCommand";
const runJavaRefactoringCommand = lazyFunction(() => import("@/editor/refactor"), "runJavaRefactoringCommand");

const HierarchyDialog = lazyWhen(
  () => useHierarchyDialog((s) => s.request !== null),
  () => import("@/editor/refactor").then((m) => m.HierarchyDialog),
);
const ChangeSignatureDialog = lazyWhen(
  () => useSignatureDialog((s) => s.request !== null),
  () => import("@/editor/refactor").then((m) => m.ChangeSignatureDialog),
);
const ExtractInterfaceDialog = lazyWhen(
  () => useExtractInterfaceDialog((s) => s.request !== null),
  () => import("@/editor/refactor").then((m) => m.ExtractInterfaceDialog),
);
const PythonMoveDialog = lazyWhen(
  () => usePythonMoveDialog((s) => s.request !== null),
  () => import("@/editor/refactor").then((m) => m.PythonMoveDialog),
);
const MemberChooserDialog = lazyWhen(
  () => useMemberChooser((s) => s.request !== null),
  () => import("./MemberChooserDialog").then((m) => m.MemberChooserDialog),
);
const PythonCreateTestDialog = lazyWhen(
  () => usePythonCreateTestDialog((s) => s.request !== null),
  () => import("@/editor/navigation/PythonCreateTestDialog").then((m) => m.PythonCreateTestDialog),
);

const useTypeFromJsonOpen = () => useTypeFromJson((s) => s.request !== null);

export function lspExtensions(ctx: EditorDocContext): Extension[] {
  return [
    lspDoc.of(ctx),
    serverCodeLenses(ctx),
    lspTheme,
    hintExtension(),
    diagnosticsExtension(),
    inspectionWidgetExtension(),
    hoverExtension(),
    signatureExtension(),
    completionExtension(),
    inplaceRenameExtension(),
    historyGroupExtension,
    navigationExtension(),
    intentionsExtension(),
    inlayExtension(),
    inlineCompletionExtension(),
    semanticExtension(ctx),
    usagesLensExtension(),
    implementationsLens(),
    ...(C_FAMILY.has(ctx.language ?? "") ? [unimplementedFunctionsExtension()] : []),
    ...(JS_FAMILY.has(ctx.language ?? "")
      ? [
          shorthandPropertyExtension(),
          operatorAssignmentExtension(),
          arrowFunctionBracesExtension(),
          stringConcatenationExtension(),
          duplicateAlternationBranchExtension(),
        ]
      : []),
    ...(ctx.language === "java"
      ? [
          unnecessaryLabelOnBreakStatementExtension(),
          unnecessaryBlockStatementExtension(),
          multipleVariablesInDeclarationExtension(),
          defaultNotLastCaseInSwitchExtension(),
          missortedModifiersExtension(),
          textLabelInSwitchStatementExtension(),
        ]
      : []),
    ...(ctx.language === "php"
      ? [
          phpUnnecessaryStopStatementExtension(),
          traditionalArrayLiteralExtension(),
          phpUnnecessaryDoubleQuotesExtension(),
          phpUnnecessaryElseBranchExtension(),
          phpSwitchMatchExtension(),
          phpIssetNestedAccessExtension(),
          arrayPushSingleElementExtension(),
          phpVoidReturnValueExtension(),
          phpModernCallsExtension(),
        ]
      : []),
    autoImportExtension(),
    ...(ctx.language === "python" ? [importPopupExtension()] : []),
    ...(ctx.language === "java" ? [forLoopReplaceableByWhileExtension()] : []),
    jsxAttrValueExtension(ctx.language),
    ...(ctx.language === "csharp" ? [docCommentStubExtension] : []),
    ...(ctx.language === "python" ? [pythonDocstringCompletionExtension()] : []),
    blockRangeFormatter.of(formatBlockRange),
    importsOnPasteExtension(),
    unresolvedReferences(),
    syntaxErrorsExtension(),
    spellingExtension(),
  ];
}

/**
 * A notebook code cell: completion, hover / quick docs, parameter info, diagnostics, highlights,
 * ⌘/Ctrl-click navigation and the intentions menu (⌥↵), which is where a language contributes its
 * own entries (Python's "create function") next to the server's code actions. Features that edit
 * other files or need an editor tab (rename, inlay hints, lenses) stay with text editors.
 */
export function cellLspExtensions(ctx: EditorDocContext): Extension[] {
  return [
    lspDoc.of(ctx),
    lspTheme,
    hintExtension(),
    diagnosticsExtension(),
    hoverExtension(),
    signatureExtension(),
    completionExtension(),
    navigationExtension(),
    intentionsExtension(),
    ...(ctx.language === "python" ? [pythonDocstringCompletionExtension()] : []),
  ];
}

/**
 * A diff pane showing a file's open document: hover / quick docs, ⌘/Ctrl-click
 * navigation and semantic highlighting, so colours match the editor while
 * reviewing. Editing features are added only to editable panes (see
 * {@link editableDiffLspExtensions}); panes without a document (revisions) get
 * nothing from the semantic extension (`docOf` is null).
 */
export function diffLspExtensions(ctx: EditorDocContext): Extension[] {
  return [lspDoc.of(ctx), lspTheme, hintExtension(), hoverExtension(), navigationExtension(), semanticExtension(ctx)];
}

/** A pane showing a past revision: ⌘/Ctrl-click and the navigation actions continue in the working copy. */
export function revisionLspExtensions(target: WorkingCopyResolver): Extension[] {
  return [workingCopyTarget.of(target), workingCopyNavigation()];
}

/**
 * An editable diff pane showing a file's open document: the editing features of
 * a text editor on top of the diff pane's review features (completion, the
 * live-template completion source, parameter info, auto-import and imports on
 * paste, JSX attribute values).
 */
function editableDiffLspExtensions(ctx: EditorDocContext): Extension[] {
  return [
    signatureExtension(),
    completionExtension(),
    autoImportExtension(),
    ...(ctx.language === "python" ? [importPopupExtension()] : []),
    jsxAttrValueExtension(ctx.language),
    ...(ctx.language === "csharp" ? [docCommentStubExtension] : []),
    importsOnPasteExtension(),
  ];
}

/** Above the dialog (`--z-dialog`), as a popup opened from it. */
const findPreviewTooltipLayer = EditorView.theme({ ".cm-tooltip": { zIndex: "var(--z-popup)" } });

/**
 * The Find in Files dialog's source editor: quick docs on hover and ⌘/Ctrl-click to the
 * declaration, as in an editor tab. Its tooltips live under the body so the dialog doesn't clip them.
 */
function findPreviewLspExtensions(ctx: EditorDocContext): Extension {
  return [diffLspExtensions(ctx), tooltips({ parent: document.body }), findPreviewTooltipLayer];
}

/**
 * A window that shows diffs without editor tabs (Show Diff in New Window, comparisons): the
 * diff panes' language features (`diffLspExtensions`) and the popups their quick docs open.
 */
export function activateDiffLsp(): () => void {
  const disposers = [
    installAvailabilityEvents(),
    // These windows have no editor tabs, so only the diff panes get extensions.
    registerEditorContribution({
      id: "lsp",
      order: 50,
      extensions: () => [],
      diffExtensions: diffLspExtensions,
      diffEditExtensions: editableDiffLspExtensions,
    }),
    registerOverlay({ id: "editor-lsp.popups", component: LspPopups }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}

export function activate(): () => void {
  const disposers = [
    installDiagnosticsEvents(),
    installAvailabilityEvents(),
    installConfigurationNavigationEvents(),
    installDocumentationAutoUpdate(),
    installJavaModuleNavigationEvents(),
    registerEditorContribution({
      id: "lsp",
      order: 50,
      extensions: lspExtensions,
      cellExtensions: cellLspExtensions,
      diffExtensions: diffLspExtensions,
      diffEditExtensions: editableDiffLspExtensions,
      revisionExtensions: revisionLspExtensions,
      findPreviewExtensions: findPreviewLspExtensions,
    }),
    // After the run icons (order 55), as their own gutter column.
    registerEditorContribution({ id: "lsp.lineMarkers", order: 56, extensions: implementationGutter }),
    registerEditorContribution({ id: "lsp.pythonStubs", order: 57, extensions: pythonStubGutter }),
    registerEditorContribution({ id: "lsp.springBeans", order: 58, extensions: springBeanGutter }),
    registerEditorContribution({ id: "lsp.springAop", order: 59, extensions: springAopGutter }),
    registerEditorContribution({ id: "lsp.springEvents", order: 60, extensions: springEventGutter }),
    registerEditorContribution({ id: "lsp.recursiveCalls", order: 61, extensions: recursionGutter }),
    registerEditorContribution({ id: "lsp.lambdas", order: 62, extensions: lambdaGutter }),
    registerEditorContribution({ id: "lsp.phpInheritDoc", order: 63, extensions: phpInheritDoc }),
    // After the templates (order 90): live template / postfix expansion keeps ⇥ first.
    registerEditorContribution({
      id: "lsp.parameterTab",
      order: 95,
      extensions: () => parameterTabKeys,
      diffEditExtensions: () => parameterTabKeys,
    }),
    registerOverlay({ id: "editor-lsp.popups", component: LspPopups }),
    registerOverlay({ id: "editor-lsp.hierarchyDialog", component: HierarchyDialog }),
    registerOverlay({ id: "editor-lsp.changeSignatureDialog", component: ChangeSignatureDialog }),
    registerOverlay({ id: "editor-lsp.extractInterfaceDialog", component: ExtractInterfaceDialog }),
    registerOverlay({ id: "editor-lsp.pythonMoveDialog", component: PythonMoveDialog }),
    registerOverlay({ id: "editor-lsp.memberChooser", component: MemberChooserDialog }),
    registerOverlay({ id: PYTHON_CREATE_TEST_DIALOG_ID, component: PythonCreateTestDialog }),
    registerOverlay({
      id: "editor-lsp.goTypeFromJson",
      component: lazyWhen(useTypeFromJsonOpen, () =>
        import("./GoTypeFromJsonDialog").then((m) => m.GoTypeFromJsonDialog),
      ),
    }),
    registerClientCommand(JAVA_REFACTORING_COMMAND, runJavaRefactoringCommand),
    registerClientCommand(MOVE_TO_FILE_COMMAND, moveToFile),
    registerClientCommand(ROSLYN_NESTED_COMMAND, chooseRoslynAction),
    registerEditorBanner(outsideProjectBanner),
    registerStatusItem({ id: "editor-lsp.usagesStatus", align: "left", priority: 10, component: UsagesStatus }),
    // IDEA's Documentation tool window: right side, listed once F1 moved documentation there.
    registerToolWindow({
      id: DOCUMENTATION_WINDOW,
      title: "Documentation",
      icon: "toolwindow-documentation",
      anchor: "right",
      secondary: true,
      stripe: "onUse",
      order: 90,
      component: DocumentationWindow,
    }),
    registerLspActions(),
    registerKeyClaim(lookupTabClaim),
    registerImportsOnPasteActions(),
    registerInlineCompletionActions(),
    registerNavigationActions(),
    registerFormatOnSave(),
    registerActionsOnSave(),
  ];
  prefetchMarkdown();
  return () => disposers.reverse().forEach((d) => d());
}
