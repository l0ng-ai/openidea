/** Compare Directories tab input; kept apart from `DirectoryCompare` so opening one does not load it. */
import { editorService, type EditorInput } from "@/workbench/contributions";
import { baseName } from "./model";

export const DIRECTORY_COMPARE_KIND = "directoryCompare";

export interface DirectoryCompareData {
  left: string;
  right: string;
}

/** Files compared as folders, as the backend browses them (`ide_vfs::ARCHIVE_EXTENSIONS`, `.tar.gz`). */
const ARCHIVE = /\.(?:jar|zip|war|ear|aar|srcjar|tar\.gz)$/i;

/** An archive file (`lib.jar`), its root (`lib.jar!`) or a folder inside it (`lib.jar!/META-INF`). */
export function isArchiveComparisonPath(path: string): boolean {
  const bang = path.indexOf("!");
  return ARCHIVE.test(bang < 0 ? path : path.slice(0, bang));
}

/** The folder form of a comparison side: an archive file becomes its root, `lib.jar!`. */
export function comparisonRoot(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return ARCHIVE.test(trimmed) ? `${trimmed}!` : path;
}

export function directoryCompareInput(left: string, right: string): EditorInput {
  [left, right] = [comparisonRoot(left), comparisonRoot(right)];
  return { kind: DIRECTORY_COMPARE_KIND, key: `directoryCompare:${left}\n${right}`, data: { left, right } };
}

/** "a ↔ b", or with the parent folders when both folders have the same name (`x/config ↔ y/config`). */
export function directoryCompareTitle({ left, right }: DirectoryCompareData): string {
  const [l, r] = [left, right].map((p) => p.replace(/[\\/]+$/, "").replace(/!$/, "")) as [string, string];
  const same = baseName(l) === baseName(r);
  const name = (path: string) => (same ? path.split(/[\\/]/).slice(-2).join("/") : baseName(path));
  return `${name(l)} ↔ ${name(r)}`;
}

export function showDirectoryComparison(left: string, right: string) {
  if (comparisonRoot(left) === comparisonRoot(right)) return;
  void editorService().openInput(directoryCompareInput(left, right), { focus: true });
}

/** IDEA's per-row operation setters (the table's context menu), applied to the selected rows. */
export type DirectoryOperationSetter =
  | "copyToRight"
  | "copyToLeft"
  | "delete"
  | "none"
  | "mirrorToRight"
  | "mirrorToLeft"
  | "default";

/** What the Compare Directories actions do in the focused comparison. */
export interface DirectoryCompareController {
  showDiff(): void;
  canShowDiff(): boolean;
  swapSides(): void;
  jumpToSource(): void;
  canJumpToSource(): boolean;
  compareNewFiles(): void;
  canCompareNewFiles(): boolean;
  synchronize(scope: "selected" | "all"): void;
  canSynchronize(scope: "selected" | "all"): boolean;
  setOperation(setter: DirectoryOperationSetter): void;
  canSetOperation(setter: DirectoryOperationSetter): boolean;
  undoOperation(): void;
  canUndoOperation(): boolean;
}

let focused: DirectoryCompareController | null = null;

/** The comparison that has (or last had) the focus; actions run there. */
export function focusedDirectoryCompare(): DirectoryCompareController | null {
  return focused;
}

export function setFocusedDirectoryCompare(controller: DirectoryCompareController | null) {
  focused = controller;
}

/** Row operations handed to the comparison a tab is about to open (Swap Sides keeps them). */
const handedOver = new Map<string, ReadonlyArray<readonly [string, string]>>();

export function handOverOperations(left: string, right: string, operations: ReadonlyArray<readonly [string, string]>) {
  handedOver.set(directoryCompareInput(left, right).key, operations);
}

/** The operations handed to this comparison, once. */
export function takeHandedOverOperations(left: string, right: string): ReadonlyArray<readonly [string, string]> {
  const key = directoryCompareInput(left, right).key;
  const operations = handedOver.get(key) ?? [];
  handedOver.delete(key);
  return operations;
}

const WARN_KEY = "openidea.directoryCompare.warnWhenDelete";

/** IDEA's "Warn When Delete": confirm a synchronisation that deletes or overwrites. On by default. */
export function warnWhenDelete(): boolean {
  try {
    return localStorage.getItem(WARN_KEY) !== "false";
  } catch {
    return true;
  }
}

export function setWarnWhenDelete(on: boolean) {
  try {
    localStorage.setItem(WARN_KEY, String(on));
  } catch {
    // ignore
  }
}
