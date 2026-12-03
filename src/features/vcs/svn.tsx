/**
 * What only Subversion has (VCS › Subversion): Update File / Update Directory, Cleanup,
 * Lock / Unlock, Relocate, Properties and Create Branch or Tag. Everything else a Subversion
 * working copy does goes through the Git feature's own actions and `vcs_*` commands, routed
 * by the root's `vcsKind`.
 */
import { useEffect, useRef, useState } from "react";
import type { SvnProperty } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { Button, Dialog, IconButton, Input, T } from "@/ui";
import { openDialog, promptText } from "./dialogs";
import { useProject } from "@/platform/project";
import { runOp, runRemoteRound, saveAll } from "./ops";
import { repoOf, vcsKindOf } from "./store";
import styles from "./svn.module.css";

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
  return runOp(tx("Subversion Cleanup"), () => call(commands.svnCleanup(repo)), { success: tx("Cleanup finished") });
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
  if (!paths.length) return;
  return runOp(tx("Subversion Unlock"), () => call(commands.svnUnlock(paths, false)), { success: tx("Unlocked") });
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
  const close = openDialog(() => <PropertiesDialog path={path} onClose={() => close()} />);
}

function PropertiesDialog({ path, onClose }: { path: string; onClose: () => void }) {
  // Each row keeps its key while its name is edited.
  const [rows, setRows] = useState<(SvnProperty & { key: number })[] | null>(null);
  const lastKey = useRef(0);
  const keyed = (property: SvnProperty) => ({ ...property, key: ++lastKey.current });
  const [original, setOriginal] = useState<SvnProperty[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    call(commands.svnProperties(path)).then(
      (properties) => {
        setRows(properties.map(keyed));
        setOriginal(properties);
      },
      (e) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, [path]);
  const edit = (index: number, change: Partial<SvnProperty>) =>
    setRows((current) => current?.map((row, i) => (i === index ? { ...row, ...change } : row)) ?? null);
  const names = (rows ?? []).map((row) => row.name.trim());
  const invalid = names.some((name, i) => !name || /\s/.test(name) || names.indexOf(name) !== i);
  // A second Save while the first runs would set every property again.
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (!rows || saving) return;
    setSaving(true);
    const changes = svnPropertyChanges(original, rows);
    const done = await runOp(
      tx("Set Subversion properties"),
      async () => {
        // One at a time: each `svn propset` takes the working copy's lock.
        await changes.reduce(
          (done, change) => done.then(() => call(commands.svnSetProperty(path, change.name, change.value))),
          Promise.resolve(null),
        );
        return true;
      },
      { success: changes.length ? tx("Properties saved") : undefined },
    );
    if (done) onClose();
    else setSaving(false);
  };
  return (
    <Dialog
      open
      title={tx`Subversion Properties: ${path.split(/[\\/]/).pop() ?? path}`}
      onClose={onClose}
      width={560}
      buttons={[
        { label: "Save", role: "default", disabled: !rows || invalid || saving, onClick: () => void save() },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.properties}>
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        {rows?.length === 0 && (
          <p className={styles.empty}>
            <T>No properties are set.</T>
          </p>
        )}
        {rows?.map((row, i) => (
          <div key={row.key} className={styles.property}>
            <Input
              mono
              aria-label={tx("Property name")}
              placeholder="svn:ignore"
              value={row.name}
              onChange={(e) => edit(i, { name: e.target.value })}
            />
            <textarea
              className={styles.value}
              aria-label={tx("Property value")}
              rows={Math.min(6, Math.max(1, row.value.split("\n").length))}
              spellCheck={false}
              value={row.value}
              onChange={(e) => edit(i, { value: e.target.value })}
            />
            <IconButton
              icon="trash"
              size="small"
              title="Delete Property"
              onClick={() => setRows((current) => current?.filter((_, index) => index !== i) ?? null)}
            />
          </div>
        ))}
        <div>
          <Button
            disabled={!rows}
            onClick={() => setRows((current) => [...(current ?? []), keyed({ name: "", value: "" })])}
          >
            <T>Add Property</T>
          </Button>
        </div>
      </div>
    </Dialog>
  );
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
