/** Merge From…: the pure parts of IntelliJ's Quick Merge (source URL, commit message, local changes). */
import type { SvnBranchLayout } from "@/bindings";

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** The last segment of a URL, decoded: IntelliJ's `Url.getTail`. */
export function urlTail(url: string): string {
  const tail = trimSlash(url).split("/").pop() ?? "";
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
}

/** `url` is `base` or below it (`SvnUtil.isAncestor`). */
export function isAncestorOrSame(base: string, url: string): boolean {
  const b = trimSlash(base);
  const u = trimSlash(url);
  return u === b || u.startsWith(`${b}/`);
}

/** Merging from `source` into `target` when either holds the other: IntelliJ's "Cannot merge from self". */
export function mergesFromSelf(source: string, target: string): boolean {
  return isAncestorOrSame(source, target) || isAncestorOrSame(target, source);
}

/**
 * Where the working copy's place is in the chosen branch: the branch holding `layout.currentUrl`
 * (trunk or a configured branch) is swapped for `branchUrl`, so a working copy of `trunk/app`
 * merges from `branches/x/app`. A working copy outside every branch merges from the branch itself.
 */
export function sourceUrlIn(layout: SvnBranchLayout, branchUrl: string): string {
  const bases = [layout.trunkUrl, ...layout.branches.map((b) => b.url)].filter((u): u is string => !!u);
  const holder = bases
    .filter((base) => isAncestorOrSame(base, layout.currentUrl))
    .sort((a, b) => trimSlash(b).length - trimSlash(a).length)[0];
  const rest = holder ? trimSlash(layout.currentUrl).slice(trimSlash(holder).length) : "";
  return `${trimSlash(branchUrl)}${rest}`;
}

/** The branches and tags a configured location (`…/branches`) holds, as its popup lists them. */
export function branchesIn(layout: SvnBranchLayout, location: string) {
  const parent = trimSlash(location);
  return layout.branches.filter((b) => trimSlash(b.url).slice(0, trimSlash(b.url).lastIndexOf("/")) === parent);
}

/** `Merged from trunk`, then each merged revision's message and its number (`DefaultMergerCommitMessage`). */
export function mergeCommitMessage(
  branchName: string,
  revisions: readonly { revision: number; message: string }[],
): string {
  const lines = [`Merged from ${branchName}`];
  for (const { revision, message } of [...revisions].sort((a, b) => a.revision - b.revision)) {
    // IntelliJ formats the number with the grouping separator: `[from revision 4,987]`.
    lines.push(`${message.trim()} [from revision ${revision.toLocaleString("en-US")}]`);
  }
  return lines.join("\n");
}

/** The same file or folder, whatever the separators and a trailing slash. */
export const sameLocalPath = (a: string, b: string) =>
  a.replace(/\\/g, "/").replace(/\/+$/, "") === b.replace(/\\/g, "/").replace(/\/+$/, "");

/**
 * The local changes a merge of `mergedPaths` touches (`LocalChangesPromptTask`): those on a file
 * the merge changes, or all of them when it merges everything (`mergedPaths` null).
 */
export function intersectingChanges(localChanges: readonly string[], mergedPaths: readonly string[] | null): string[] {
  if (!mergedPaths) return [...localChanges];
  return localChanges.filter((p) => mergedPaths.some((m) => sameLocalPath(p, m)));
}
