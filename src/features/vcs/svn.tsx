/**
 * What only Subversion has (VCS › Subversion): Update File / Update Directory, Cleanup,
 * Lock / Unlock, Relocate, Properties and Create Branch or Tag. Everything else a Subversion
 * working copy does goes through the Git feature's own actions and `vcs_*` commands, routed
 * by the root's `vcsKind`.
 */
import type { SvnProperty } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { Button, Dialog, IconButton, Input, T } from "@/ui";
import { openDialog, promptText } from "./dialogs";
import { useProject } from "@/platform/project";
import { runOp, runRemoteRound, saveAll } from "./ops";
import { repoOf, vcsKindOf } from "./store";
import styles from "./svn.module.css";
import { openSvnCleanupDialog, openSvnPropertiesDiffDialog, openSvnUnlockDialog } from "./svnWcOps";

/** Lines of development New Branch may create: `branches/x`, `tags/x`. */
const LINE = /^(branches|tags)\/[^\s/][^\s]*$/;

/** `name` as the line New Branch creates: a bare name is a branch. */
export function svnLineName(name: string): string {
  const trimmed = name.trim();
  return /^(branches|tags)\//.test(trimmed) ? trimmed : `branches/${trimmed}`;
}

export function svnLineError(name: string): string | null {
  return LINE.test(svnLineName(name)) ? null : "Enter a branch name, or tags/<name> for a tag";
}

/** New Branch in a Subversion working copy: `svn copy` on the server, then a switch to it. */
export async function createSvnLine(repo: string | null) {
  const r = await promptText({
    title: "Create Branch or Tag",
    label: "Name:",
    labelPlacement: "inline",
    placeholder: "feature, branches/feature, tags/v1.0",
    okLabel: "Create",
    validate: (name) => (name.trim() ? svnLineError(name) : "Value must not be empty"),
  });
  if (!r) return;
  const line = svnLineName(r.value);
  await runOp(tx`Create ${line}`, () => call(commands.vcsCheckout(repo, line, true, null, null)), {
    success: tx`Created and switched to ${line}`,
  });
}

/**
 * Update File / Update Directory: `svn update` of the selected paths only, one update per
 * working copy, reported as Update Project is. Files of a Git repository are left out.
 */
export async function svnUpdateFiles(paths: readonly string[]) {
  const byRoot = new Map<string, string[]>();
  for (const path of paths) {
    const root = repoOf(path);
    if (root && vcsKindOf(root) === "subversion") byRoot.set(root, [...(byRoot.get(root) ?? []), path]);
  }
  if (!byRoot.size) return;
  const project = useProject.getState().project;
  await saveAll();
  if (project !== useProject.getState().project) return;
  await runRemoteRound([...byRoot].map(([repo, paths]) => ({ repo, op: { op: "updateFiles" as const, paths } })));
}

export function svnCleanup(repo: string | null) {
  openSvnCleanupDialog(repo);
}

export async function svnLock(paths: string[]) {
  if (!paths.length) return;
  const r = await promptText({
    title: "Lock Files",
    label: "Lock comment:",
    okLabel: "Lock",
    validate: () => null,
    checkbox: { label: "Steal existing locks", initial: false },
  });
  if (!r) return;
  await runOp(tx("Subversion Lock"), () => call(commands.svnLock(paths, r.value, r.checked)), {
    success: tx("Locked"),
  });
}

export function svnUnlock(paths: string[]) {
  openSvnUnlockDialog(paths);
}

export async function svnRelocate(repo: string | null) {
  const info = await runOp(tx("Read repository URL"), () => call(commands.svnRepositoryInfo(repo)), {
    refresh: false,
  });
  if (!info) return;
  const r = await promptText({
    title: "Relocate Working Copy",
    label: "New URL of the working copy:",
    initial: info.url,
    mono: true,
    okLabel: "Relocate",
    validate: (url) => (/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(url.trim()) ? null : "Enter a repository URL"),
  });
  if (!r || r.value === info.url) return;
  await runOp(tx("Subversion Relocate"), () => call(commands.svnRelocate(repo, r.value)), {
    success: tx`Relocated to ${r.value}`,
  });
}

/** VCS › Subversion › Properties of one file or folder. */
export function showSvnProperties(path: string) {
  if (!repoOf(path)) return;
  openSvnPropertiesDiffDialog(path);
}

/** What to set (a value) and delete (`null`) to turn `before` into `after`. */
export function svnPropertyChanges(
  before: readonly SvnProperty[],
  after: readonly SvnProperty[],
): { name: string; value: string | null }[] {
  const kept = new Map(after.map((p) => [p.name.trim(), p.value]));
  const had = new Map(before.map((p) => [p.name, p.value]));
  const deleted = before.filter((p) => !kept.has(p.name)).map((p) => ({ name: p.name, value: null }));
  const set = [...kept].filter(([name, value]) => had.get(name) !== value).map(([name, value]) => ({ name, value }));
  return [...deleted, ...set];
}
