/**
 * Compare entry points (IDEA's Compare With…, Compare Files, Compare with
 * Clipboard) and the diff viewer's own actions (F7 / ⇧F7, F4).
 */
import { activeEditor } from "@/editor/api";
import { registerActions } from "@/platform/actions";
import { choosePath } from "@/platform/choosePath";
import { getContext } from "@/platform/context";
import { call, commands, isTauri } from "@/platform/ipc";
import { isRemoteWindow } from "@/platform/remote";
import { isVirtualUri } from "@/platform/virtualDocs";
import {
  maybeEditorService,
  notifications,
  projectViewContextLead,
  projectViewSelection,
} from "@/workbench/contributions";
import { promptText } from "./dialogs";
import { focusedDiffNavigator } from "./diffNavigator";
import { compareFilesData, displayPath } from "./compareData";
import {
  focusedDirectoryCompare,
  isArchiveComparisonPath,
  setWarnWhenDelete,
  showDirectoryComparison,
  warnWhenDelete,
  type DirectoryOperationSetter,
} from "./directoryCompareKind";
import { commitLineTarget, EXCLUDE_COMMIT_LINES, INCLUDE_COMMIT_LINES, setCommitLineInclusion } from "./hunkInclusion";
export { compareFilesData, displayPath } from "./compareData";
import { openDiff, openVcsDiff, type DiffData } from "./diffInput";
import type { FragmentRange } from "./fragmentSide";
import { baseName, dirName } from "./model";
import { tx } from "@/platform/i18n";
import { readClipboardPlainText } from "@/platform/clipboard";
import { workflowSettings } from "@/platform/workflowSettings";

function argPath(arg: unknown): string | undefined {
  if (typeof arg === "string") return arg;
  if (arg && typeof arg === "object" && "path" in arg && typeof (arg as { path: unknown }).path === "string")
    return (arg as { path: string }).path;
  return undefined;
}

function argPaths(arg: unknown): string[] {
  if (Array.isArray(arg)) return arg.filter((x): x is string => typeof x === "string");
  if (arg && typeof arg === "object" && "paths" in arg && Array.isArray((arg as { paths: unknown }).paths))
    return ((arg as { paths: unknown[] }).paths ?? []).filter((x): x is string => typeof x === "string");
  const p = argPath(arg);
  return p ? [p] : [];
}

/** Clipboard ↔ the file (editable) or ↔ the editor selection. */
export function clipboardDiffData(path: string, clipboard: string, range: FragmentRange | null): DiffData {
  const file = baseName(path);
  const selection = range && range.document.slice(range.from, range.to);
  const label = selection !== null ? tx`Selection from ${file}` : file;
  const labelDetail = dirName(displayPath(path));
  return {
    path,
    swappable: true,
    context: { kind: "vcs.clipboard" },
    title: selection !== null ? tx`Clipboard ↔ ${file} (selection)` : tx`Clipboard ↔ ${file}`,
    left: { type: "text", text: clipboard, label: tx("From Clipboard"), editable: true },
    right:
      selection !== null
        ? { type: "text", text: selection, label, labelDetail }
        : { type: "worktree", label, labelDetail },
    ...(range && { selection: range }),
  };
}

export interface TextsArg {
  path: string;
  title?: string;
  left: { text: string; label: string };
  right: { text: string; label: string };
  line?: number;
}

export function parseTextsArg(arg: unknown): TextsArg | null {
  if (!arg || typeof arg !== "object") return null;
  const a = arg as Record<string, unknown>;
  const side = (v: unknown) =>
    v && typeof v === "object" && typeof (v as { text?: unknown }).text === "string"
      ? { text: (v as { text: string }).text, label: String((v as { label?: unknown }).label ?? "") }
      : null;
  const left = side(a.left);
  const right = side(a.right);
  if (typeof a.path !== "string" || !left || !right) return null;
  return {
    path: a.path,
    title: typeof a.title === "string" ? a.title : undefined,
    left,
    right,
    line: typeof a.line === "number" ? a.line : undefined,
  };
}

let blankDiffs = 0;

/** Open Blank Diff Window: two empty sides to type or paste into; the editor's selection fills the left one. */
export function blankDiffData(selection: string | null): DiffData {
  return {
    // A path of its own, so each blank diff gets a new tab.
    path: `blank-diff:${++blankDiffs}`,
    title: tx("Blank Diff"),
    left: { type: "text", text: selection ?? "", label: "", editable: true },
    right: { type: "text", text: "", label: "", editable: true },
    swappable: true,
  };
}

function info(title: string) {
  notifications().notify({ group: "vcs", level: "info", title });
}

async function pickFile(near: string): Promise<string | null> {
  const dir = near.slice(0, near.lastIndexOf("/")) || undefined;
  return choosePath({ directory: false, title: tx("Compare With"), defaultPath: dir });
}

/**
 * The file to compare `path` against: a project-host path in the app; a
 * browser file picker's contents in the browser build,
 * compared as text since no absolute path is available to the backend.
 */
async function pickComparison(
  path: string,
): Promise<{ type: "file"; path: string } | { type: "text"; text: string; label: string } | null> {
  if (isTauri()) {
    const picked = await pickFile(path);
    return picked ? { type: "file", path: picked } : null;
  }
  if (typeof document === "undefined") {
    info("Compare With needs the desktop app or a browser file picker");
    return null;
  }
  const chosen = await new Promise<File | null>((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.onchange = () => resolve(input.files?.[0] ?? null);
    // Chrome fires `cancel` (or focus returns) when the dialog is dismissed.
    input.addEventListener("cancel", () => resolve(null));
    input.click();
  });
  if (!chosen) return null;
  return { type: "text", text: await chosen.text(), label: chosen.name };
}

const contextPath = (arg: unknown) => argPath(arg) ?? maybeEditorService()?.activePath() ?? undefined;

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await call(commands.fsEntryKind(path))) === "dir";
  } catch {
    return false;
  }
}

/** A folder, or an archive (jar, zip…) that Compare Directories reads as one. */
async function isComparableFolder(path: string): Promise<boolean> {
  if (!isArchiveComparisonPath(path)) return isDirectory(path);
  try {
    return (await call(commands.fsEntryKind(path.split("!")[0]!))) === "file";
  } catch {
    return false;
  }
}

/** The focused Compare Directories table's Set … operations (IDEA's DirDiff context menu). */
const DIRECTORY_SETTERS: [id: string, title: string, setter: DirectoryOperationSetter][] = [
  ["diff.dirs.setCopyToRight", "Set Copy to Right", "copyToRight"],
  ["diff.dirs.setCopyToLeft", "Set Copy to Left", "copyToLeft"],
  ["diff.dirs.setDelete", "Set Delete", "delete"],
  ["diff.dirs.setDoNothing", "Set Do Nothing", "none"],
  ["diff.dirs.setMirrorToRight", "Set Mirror to Right", "mirrorToRight"],
  ["diff.dirs.setMirrorToLeft", "Set Mirror to Left", "mirrorToLeft"],
  ["diff.dirs.setDefault", "Set Default", "default"],
];

async function pickDirectory(near: string): Promise<string | null> {
  if (isRemoteWindow() || !isTauri()) {
    const picked = await promptText({ title: "Compare With", label: "Directory path", initial: near, mono: true });
    return picked?.value ?? null;
  }
  const { open } = await import("@/platform/dialog");
  const picked = await open({ multiple: false, directory: true, title: tx("Compare With"), defaultPath: near });
  return (Array.isArray(picked) ? picked[0] : picked) ?? null;
}

export function registerCompareActions(): () => void {
  return registerActions([
    {
      id: "vcs.openDiff",
      title: "Open Diff",
      description: "Opens the diff viewer for a `DiffData` argument (e.g. a pull request file).",
      category: "Diff",
      icon: "diff",
      when: "projectOpen",
      hidden: true,
      run: ({ arg }) => {
        const data = arg as (DiffData & { preview?: boolean; focus?: boolean }) | undefined;
        if (!data || typeof data.path !== "string" || !data.left || !data.right) return;
        const { preview, focus, ...diff } = data;
        return openDiff(diff, { preview, focus });
      },
    },
    {
      id: "diff.nextDifference",
      title: "Next Difference",
      category: "Diff",
      icon: "arrow-down",
      when: "diffEditorFocus",
      run: () => focusedDiffNavigator()?.next(),
    },
    {
      id: "diff.prevDifference",
      title: "Previous Difference",
      category: "Diff",
      icon: "arrow-up",
      when: "diffEditorFocus",
      run: () => focusedDiffNavigator()?.prev(),
    },
    ...(
      [
        [INCLUDE_COMMIT_LINES, "Include Selected Lines in Commit", true],
        [EXCLUDE_COMMIT_LINES, "Exclude Selected Lines from Commit", false],
      ] as const
    ).map(([id, title, include]) => ({
      id,
      title,
      category: "Git",
      hidden: true,
      enabled: ({ arg }: { arg?: unknown }) => !!commitLineTarget(arg, include),
      run: ({ arg }: { arg?: unknown }) => {
        const target = commitLineTarget(arg, include);
        if (target) setCommitLineInclusion(target.path, target.view, target.selection, include);
      },
    })),
    {
      id: "diff.showSettings",
      title: "Diff Settings",
      category: "Diff",
      icon: "settings",
      keywords: ["ignore whitespace", "highlighting", "side-by-side", "unified"],
      when: "diffEditorFocus",
      run: () => focusedDiffNavigator()?.showSettings(),
    },
    {
      // Diff.FocusOppositePane; it beats the Switcher's ⌃⇧⇥ while a side-by-side diff is focused.
      id: "diff.focusOppositePane",
      title: "Select Opposite Diff Pane",
      category: "Diff",
      when: "diffEditorFocus",
      keyWhen: "diffEditorFocus && !popupOpen",
      enabled: () => (focusedDiffNavigator()?.viewer?.()?.panes().length ?? 0) > 1,
      run: () => void focusedDiffNavigator()?.focusOpposite(),
    },
    {
      // CloseDiffEditor: Esc in a diff tab that nothing in the diff takes (see DiffEditor).
      id: "diff.closeEditor",
      title: "Close Diff Editor",
      category: "Diff",
      when: "diffEditorFocus",
      run: () => void focusedDiffNavigator()?.close(),
    },
    {
      id: "diff.swapSides",
      title: "Swap Sides",
      description: "Swaps the left and right sides of the diff",
      category: "Diff",
      icon: "swap-panels",
      when: "diffEditorFocus || vcsCompareFocus || directoryCompareFocus",
      run: async ({ ctx }) => {
        if (ctx.directoryCompareFocus && !ctx.diffEditorFocus) focusedDirectoryCompare()?.swapSides();
        else if (ctx.vcsCompareFocus && !ctx.diffEditorFocus) (await import("./compareTool")).swapComparisonSides();
        else focusedDiffNavigator()?.swapSides();
      },
    },
    {
      id: "diff.showInExternalTool",
      title: "Show Diff in External Tool",
      category: "Diff",
      icon: "external-tools",
      when: "diffEditorFocus",
      enabled: () => {
        const { enabled, path } = workflowSettings().externalDiff;
        return enabled && !!path;
      },
      run: () => void focusedDiffNavigator()?.showInExternalTool(),
    },
    {
      id: "diff.openBlankDiff",
      title: "Open Blank Diff Window",
      description: "Opens two editors side by side to compare their content",
      category: "Diff",
      icon: "diff",
      keywords: ["empty diff", "new diff", "compare text", "paste"],
      run: () => {
        const ed = activeEditor();
        const sel = ed?.view.state.selection.main;
        return openDiff(blankDiffData(sel && !sel.empty ? ed!.view.state.sliceDoc(sel.from, sel.to) : null));
      },
    },
    {
      id: "diff.nextFile",
      title: "Compare Next File",
      category: "Diff",
      icon: "arrow-right",
      when: "diffEditorFocus",
      run: () => focusedDiffNavigator()?.file(1),
    },
    {
      id: "diff.prevFile",
      title: "Compare Previous File",
      category: "Diff",
      icon: "arrow-left",
      when: "diffEditorFocus",
      run: () => focusedDiffNavigator()?.file(-1),
    },
    {
      id: "diff.applyAllClipboard",
      title: "Apply All",
      category: "Diff",
      icon: "diff-apply-all",
      when: "diffEditorFocus",
      enabled: () => !!focusedDiffNavigator()?.applyAllClipboard,
      run: () => focusedDiffNavigator()?.applyAllClipboard?.(),
    },
    {
      id: "diff.applyLeftSide",
      title: "Accept Left Side",
      description: "Copies the change at the caret from the left side to the right one",
      category: "Diff",
      icon: "arrow-right",
      when: "diffEditorFocus",
      run: () => void focusedDiffNavigator()?.applyChange("a"),
    },
    {
      id: "diff.applyRightSide",
      title: "Accept Right Side",
      description: "Copies the change at the caret from the right side to the left one",
      category: "Diff",
      icon: "arrow-left",
      when: "diffEditorFocus",
      run: () => void focusedDiffNavigator()?.applyChange("b"),
    },
    {
      id: "diff.jumpToSource",
      title: "Jump to Source",
      category: "Diff",
      icon: "edit-source",
      when: "diffEditorFocus || vcsCompareFocus || directoryCompareFocus",
      run: async ({ ctx }) => {
        if (ctx.directoryCompareFocus && !ctx.diffEditorFocus) focusedDirectoryCompare()?.jumpToSource();
        else if (ctx.vcsCompareFocus && !ctx.diffEditorFocus) (await import("./compareTool")).jumpToComparisonSource();
        else focusedDiffNavigator()?.jumpToSource();
      },
    },
    {
      // DirDiffMenu.SynchronizeDiff: the selected rows' operations.
      id: "diff.dirs.synchronizeSelected",
      title: "Synchronize Selected",
      category: "Diff",
      when: "directoryCompareFocus",
      enabled: () => !!focusedDirectoryCompare()?.canSynchronize("selected"),
      run: () => focusedDirectoryCompare()?.synchronize("selected"),
    },
    {
      // DirDiffMenu.SynchronizeDiff.All
      id: "diff.dirs.synchronizeAll",
      title: "Synchronize All",
      category: "Diff",
      when: "directoryCompareFocus",
      keyWhen: "directoryCompareFocus && !diffEditorFocus",
      enabled: () => !!focusedDirectoryCompare()?.canSynchronize("all"),
      run: () => focusedDirectoryCompare()?.synchronize("all"),
    },
    {
      id: "diff.dirs.showDiff",
      title: "Show Diff",
      description: "Opens the selected file's diff in an editor tab",
      category: "Diff",
      icon: "diff",
      hidden: true,
      keymap: true,
      when: "directoryCompareTableFocus",
      keyWhen: "directoryCompareTableFocus",
      enabled: () => !!focusedDirectoryCompare()?.canShowDiff(),
      run: () => focusedDirectoryCompare()?.showDiff(),
    },
    {
      id: "diff.dirs.compareNewFiles",
      title: "Compare New Files with Each Other",
      description: "Compares a file only on the left with one only on the right",
      category: "Diff",
      icon: "diff",
      when: "directoryCompareFocus",
      enabled: () => !!focusedDirectoryCompare()?.canCompareNewFiles(),
      run: () => focusedDirectoryCompare()?.compareNewFiles(),
    },
    ...DIRECTORY_SETTERS.map(([id, title, setter]) => ({
      id,
      title,
      category: "Diff",
      when: "directoryCompareFocus",
      enabled: () => !!focusedDirectoryCompare()?.canSetOperation(setter),
      run: () => focusedDirectoryCompare()?.setOperation(setter),
    })),
    {
      // Undoes the last change of the operations column, not a file change (the table takes ⌘Z / Ctrl+Z).
      id: "diff.dirs.undoOperation",
      title: "Undo Operation Change",
      category: "Diff",
      when: "directoryCompareFocus",
      enabled: () => !!focusedDirectoryCompare()?.canUndoOperation(),
      run: () => focusedDirectoryCompare()?.undoOperation(),
    },
    {
      id: "diff.dirs.warnWhenDelete",
      title: "Warn When Delete",
      description: "Asks before Compare Directories deletes or overwrites files",
      category: "Diff",
      toggled: warnWhenDelete,
      run: () => setWarnWhenDelete(!warnWhenDelete()),
    },
    {
      id: "vcs.compare.refresh",
      title: "Refresh Comparison",
      category: "Git",
      icon: "refresh",
      when: "vcsCompareOpen",
      run: async () => (await import("./compareTool")).useCompareTool.getState().refresh(),
    },
    {
      id: "diff.compareWith",
      title: "Compare With…",
      category: "Diff",
      icon: "diff",
      when: "projectOpen",
      keywords: ["diff", "compare files", "compare folders"],
      run: async ({ arg }) => {
        const path = argPath(arg) ?? projectViewSelection()[0] ?? contextPath(arg);
        if (!path) return info("Open or select a file to compare");
        const directoryArg = !!arg && typeof arg === "object" && "directory" in arg && arg.directory === true;
        if (directoryArg || (isTauri() && (await isDirectory(path)))) {
          const other = await pickDirectory(path);
          if (!other || other === path) return;
          if (!(await isDirectory(other))) return info("Select a directory to compare");
          showDirectoryComparison(path, other);
          return;
        }
        const other = await pickComparison(path);
        if (!other) return;
        if (other.type === "file") {
          if (other.path === path) return;
          await openVcsDiff({ ...compareFilesData(path, other.path), swappable: true });
        } else {
          await openVcsDiff({
            path,
            left: { type: "text", text: other.text, label: other.label },
            right: { type: "worktree", label: displayPath(path) },
            swappable: true,
          });
        }
      },
    },
    {
      id: "diff.compareDirectories",
      title: "Compare Directories",
      category: "Diff",
      icon: "diff",
      when: "projectOpen",
      keywords: ["diff", "folders", "compare folders", "jar", "zip", "archives"],
      run: async ({ arg }) => {
        const paths = arg === undefined ? projectViewSelection() : argPaths(arg);
        if (paths.length !== 2 || !(await isComparableFolder(paths[0]!)) || !(await isComparableFolder(paths[1]!)))
          return info("Select two directories to compare");
        showDirectoryComparison(paths[0]!, paths[1]!);
      },
    },
    {
      id: "diff.compareFiles",
      title: "Compare Files",
      category: "Diff",
      icon: "diff",
      when: "projectOpen",
      run: async ({ arg }) => {
        const paths = (arg === undefined ? projectViewSelection() : argPaths(arg)).filter((p) => !p.endsWith("/"));
        const dirs = await Promise.all(paths.map(isDirectory));
        if ((paths.length !== 2 && paths.length !== 3) || dirs.some(Boolean))
          return info("Select two or three files to compare");
        // Three files: the middle one is the base, as in IDEA.
        if (paths.length === 3) await openVcsDiff(compareFilesData(paths[0]!, paths[2]!, paths[1]!));
        else await openVcsDiff({ ...compareFilesData(paths[0]!, paths[1]!), swappable: true });
      },
    },
    {
      // IDEA's CompareFileWithEditor: the selected file ↔ the active editor's file, at its caret.
      id: "diff.compareFileWithEditor",
      title: "Compare File with Editor",
      category: "Diff",
      when: "projectOpen",
      run: async ({ arg, ctx }) => {
        // Over the editor the selected file is the editor's own, as in IDEA: nothing to compare.
        const fromTree = ctx.projectViewFocus || projectViewContextLead();
        const paths = arg !== undefined ? argPaths(arg) : fromTree ? projectViewSelection() : [];
        const path = paths.length === 1 ? paths[0]! : null;
        const notFile = "Select a file in the Project view to compare with the editor";
        if (!path || path.endsWith("/")) return info(notFile);
        // Revisions, library classes and untitled buffers have no file on disk to diff against.
        const editorPath = getContext().editorPath;
        if (typeof editorPath !== "string" || !editorPath || isVirtualUri(editorPath))
          return info("Open a file in the editor to compare with");
        if (editorPath === path) return info("The selected file is the one open in the editor");
        if (await isDirectory(path)) return info(notFile);
        const ed = activeEditor();
        const state = ed?.ctx.path === editorPath ? ed.view.state : null;
        const head = state?.selection.main.head ?? 0;
        const caret = state?.doc.lineAt(head);
        await openVcsDiff({
          ...compareFilesData(path, editorPath),
          line: caret && caret.number - 1,
          col: caret && head - caret.from,
          swappable: true,
        });
      },
    },
    {
      id: "diff.compareWithClipboard",
      title: "Compare with Clipboard",
      category: "Diff",
      icon: "diff-with-clipboard",
      when: "projectOpen",
      run: async ({ arg }) => {
        const path = contextPath(arg);
        if (!path) return info("Open or select a file to compare with the clipboard");
        let clipboard: string;
        try {
          clipboard = await readClipboardPlainText();
        } catch {
          return info("The clipboard could not be read");
        }
        const ed = activeEditor();
        const state = ed?.ctx.path === path ? ed.view.state : null;
        const sel = state?.selection.main;
        const range =
          state && sel && !sel.empty ? { from: sel.from, to: sel.to, document: state.doc.toString() } : null;
        await openVcsDiff(clipboardDiffData(path, clipboard, range));
      },
    },
    {
      // Parameterised: { path, title?, left: { text, label }, right: { text, label }, line? }.
      id: "diff.compareTexts",
      title: "Compare Texts",
      category: "Diff",
      hidden: true,
      run: async ({ arg }) => {
        const a = parseTextsArg(arg);
        if (!a) return;
        await openVcsDiff({
          path: a.path,
          title: a.title,
          line: a.line,
          left: { type: "text", text: a.left.text, label: a.left.label },
          right: { type: "text", text: a.right.text, label: a.right.label },
        });
      },
    },
  ]);
}
