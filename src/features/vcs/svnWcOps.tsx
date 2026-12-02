/** Subversion working copy operations: Cleanup, Unlock (--force), Update Directory, Copy URL, Properties (BASE diff), and svn:ignore. */
import { Channel } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SvnDepth, SvnPropertyDiff } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { Button, Checkbox, Dialog, IconButton, Input, Select, Spinner, T, type MenuItem } from "@/ui";
import { notifications } from "@/workbench/contributions";
import commonStyles from "./common.module.css";
import { openDialog } from "./dialogs";
import { errorMessage, logConsole } from "./ops";
import { refreshNow, repoOf } from "./store";
import styles from "./svn.module.css";

const DEPTH_OPTIONS: { value: SvnDepth; label: string }[] = [
  { value: "infinity", label: "Fully recursive (infinity)" },
  { value: "immediates", label: "Immediate children (immediates)" },
  { value: "files", label: "File children only (files)" },
  { value: "empty", label: "Only this item (empty)" },
];

const PROPERTY_PRESETS = [
  "svn:ignore",
  "svn:eol-style",
  "svn:executable",
  "svn:keywords",
  "svn:mime-type",
  "svn:needs-lock",
  "svn:externals",
] as const;

/** Escapes SVN glob metacharacters (`[`, `]`, `*`, `?`) so literal file names match only themselves. */
export function escapeSvnIgnoreLiteral(name: string): string {
  return name.replace(/[[\]*?]/g, (c) => (c === "[" ? "[[]" : c === "]" ? "[]]" : c === "*" ? "[*]" : "[?]"));
}

function splitIgnorePath(path: string): { parent: string; rawName: string; name: string; extPattern: string | null } {
  const clean = path.replace(/[\\/]+$/, "");
  const sep = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const parent = sep >= 0 ? clean.slice(0, sep) : "";
  const rawName = sep >= 0 ? clean.slice(sep + 1) : clean;
  const dot = rawName.lastIndexOf(".");
  const ext = dot > 0 && dot < rawName.length - 1 ? rawName.slice(dot) : null;
  return {
    parent,
    rawName,
    name: escapeSvnIgnoreLiteral(rawName),
    extPattern: ext ? `*${escapeSvnIgnoreLiteral(ext)}` : null,
  };
}

/** Escaped exact base name (`report[[]1[]].log`) and wildcard extension (`*.log`) ignore patterns for `path`. */
export function svnIgnorePatternsForPath(path: string): { name: string; extPattern: string | null } {
  const { name, extPattern } = splitIgnorePath(path);
  return { name, extPattern };
}

export interface SvnIgnoreGroup {
  parent: string;
  items: { path: string; rawName: string; pattern: string }[];
  representativePath: string;
}

/**
 * Groups selected paths by parent directory so multi-folder ignores target each parent once,
 * offering a wildcard extension pattern only when every selected item shares the same extension.
 */
export function groupSvnIgnoreTargets(paths: readonly string[]): {
  groups: SvnIgnoreGroup[];
  sharedExtPattern: string | null;
} {
  const byParent = new Map<string, SvnIgnoreGroup>();
  let sharedExt: string | null = null;
  let mixedExt = paths.length === 0;

  for (const path of paths) {
    const { parent, rawName, name: pattern, extPattern } = splitIgnorePath(path);
    if (!rawName) continue;
    if (!extPattern) {
      mixedExt = true;
    } else if (sharedExt === null) {
      sharedExt = extPattern;
    } else if (sharedExt !== extPattern) {
      mixedExt = true;
    }

    let group = byParent.get(parent);
    if (!group) {
      group = { parent, items: [], representativePath: path };
      byParent.set(parent, group);
    }
    if (!group.items.some((item) => item.pattern === pattern)) {
      group.items.push({ path, rawName, pattern });
    }
  }

  return {
    groups: [...byParent.values()],
    sharedExtPattern: mixedExt ? null : sharedExt,
  };
}

export async function svnIgnorePattern(path: string, pattern: string) {
  try {
    logConsole("cmd", `svn propset svn:ignore +${pattern} ${path}`);
    await call(commands.svnIgnorePattern(path, pattern));
    await refreshNow();
    notifications().notify({ group: "vcs", level: "info", title: tx`Added ${pattern} to svn:ignore` });
  } catch (e) {
    notifications().notify({ group: "vcs", level: "error", title: tx("svn:ignore failed"), body: errorMessage(e) });
  }
}

export async function svnIgnoreNames(paths: readonly string[]) {
  const { groups } = groupSvnIgnoreTargets(paths);
  const ops = groups.flatMap((group) => group.items);
  if (!ops.length) return;
  try {
    for (const item of ops) {
      logConsole("cmd", `svn propset svn:ignore +${item.pattern} ${item.path}`);
      // oxlint-disable-next-line no-await-in-loop -- serial writes avoid Subversion wc.db lock contention
      await call(commands.svnIgnorePattern(item.path, item.pattern));
    }
    await refreshNow();
    notifications().notify({
      group: "vcs",
      level: "info",
      title: ops.length > 1 ? tx`Added ${ops.length} items to svn:ignore` : tx`Added ${ops[0]!.pattern} to svn:ignore`,
    });
  } catch (e) {
    notifications().notify({ group: "vcs", level: "error", title: tx("svn:ignore failed"), body: errorMessage(e) });
  }
}

export async function svnIgnoreSharedExtension(paths: readonly string[]) {
  const { groups, sharedExtPattern } = groupSvnIgnoreTargets(paths);
  if (!sharedExtPattern || !groups.length) return;
  try {
    for (const group of groups) {
      logConsole("cmd", `svn propset svn:ignore +${sharedExtPattern} ${group.representativePath}`);
      // oxlint-disable-next-line no-await-in-loop -- serial writes avoid Subversion wc.db lock contention
      await call(commands.svnIgnorePattern(group.representativePath, sharedExtPattern));
    }
    await refreshNow();
    notifications().notify({ group: "vcs", level: "info", title: tx`Added ${sharedExtPattern} to svn:ignore` });
  } catch (e) {
    notifications().notify({ group: "vcs", level: "error", title: tx("svn:ignore failed"), body: errorMessage(e) });
  }
}

export function svnIgnoreSubmenuItems(paths: readonly string[]): MenuItem[] {
  const { groups, sharedExtPattern } = groupSvnIgnoreTargets(paths);
  const firstItem = groups[0]?.items[0];
  if (!firstItem) return [];
  const totalItems = groups.reduce((sum, g) => sum + g.items.length, 0);
  const items: MenuItem[] = [
    {
      label: totalItems > 1 ? tx`Ignore ${totalItems} selected items` : tx`Ignore ${firstItem.rawName}`,
      run: () => void svnIgnoreNames(paths),
    },
  ];
  if (sharedExtPattern) {
    items.push({
      label: tx`Ignore ${sharedExtPattern}`,
      run: () => void svnIgnoreSharedExtension(paths),
    });
  }
  return items;
}

export async function svnCopyUrl(path: string) {
  try {
    const url = await call(commands.svnItemUrl(path));
    await writeClipboardText(url);
    notifications().notify({ group: "vcs", level: "info", title: tx("Copied Subversion URL"), body: url });
  } catch (e) {
    notifications().notify({ group: "vcs", level: "error", title: tx("Copy URL failed"), body: errorMessage(e) });
  }
}

export function openSvnCleanupDialog(repo: string | null) {
  openDialog((close) => <SvnCleanupDialog repo={repo} onClose={close} />);
}

export function openSvnUnlockDialog(paths: string[]) {
  if (!paths.length) return;
  openDialog((close) => <SvnUnlockDialog paths={paths} onClose={close} />);
}

export function openSvnUpdateOptionsDialog(repo: string | null, paths: string[] = []) {
  openDialog((close) => <SvnUpdateOptionsDialog repo={repo} paths={paths} onClose={close} />);
}

export function openSvnPropertiesDiffDialog(path: string) {
  if (!repoOf(path)) return;
  openDialog((close) => <SvnPropertiesDiffDialog path={path} onClose={close} />);
}

export function SvnCleanupDialog({ repo, onClose }: { repo: string | null; onClose: () => void }) {
  const [removeUnversioned, setRemoveUnversioned] = useState(false);
  const [removeIgnored, setRemoveIgnored] = useState(false);
  const [includeExternals, setIncludeExternals] = useState(false);
  const [vacuumPristines, setVacuumPristines] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    logConsole("cmd", `svn cleanup ${repo ?? "."}`);
    try {
      await call(
        commands.svnCleanupOptions(repo, {
          removeUnversioned,
          removeIgnored,
          includeExternals,
          vacuumPristines,
        }),
      );
      await refreshNow();
      notifications().notify({ group: "vcs", level: "info", title: tx("Subversion cleanup completed") });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={repo ? tx`Cleanup Working Copy (${repo})` : tx("Cleanup Working Copy")}
      onClose={busy ? () => {} : onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Cleaning up…" : "Cleanup", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={480}
    >
      <div className={commonStyles.form}>
        <Checkbox
          checked={removeUnversioned}
          onChange={setRemoveUnversioned}
          label="Delete unversioned files and directories"
        />
        <Checkbox checked={removeIgnored} onChange={setRemoveIgnored} label="Delete ignored files and directories" />
        <Checkbox checked={includeExternals} onChange={setIncludeExternals} label="Include externals" />
        <Checkbox checked={vacuumPristines} onChange={setVacuumPristines} label="Vacuum pristines" />
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

export function SvnUnlockDialog({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    logConsole("cmd", `svn unlock${force ? " --force" : ""} (${paths.length})`);
    try {
      await call(commands.svnUnlock(paths, force));
      await refreshNow();
      notifications().notify({
        group: "vcs",
        level: "info",
        title: paths.length === 1 ? tx("Unlocked 1 file") : tx`Unlocked ${paths.length} files`,
      });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={paths.length === 1 ? tx("Unlock File") : tx`Unlock Files (${paths.length})`}
      onClose={busy ? () => {} : onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Unlocking…" : "Unlock", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={440}
    >
      <div className={commonStyles.form}>
        <Checkbox checked={force} onChange={setForce} label="Break existing locks owned by other users (--force)" />
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

export function SvnUpdateOptionsDialog({
  repo,
  paths,
  onClose,
}: {
  repo: string | null;
  paths: string[];
  onClose: () => void;
}) {
  const [revision, setRevision] = useState("");
  const [depth, setDepth] = useState<SvnDepth>("infinity");
  const [setDepthFlag, setSetDepthFlag] = useState(false);
  const [ignoreExternals, setIgnoreExternals] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    const rev = revision.trim();
    if (rev && rev.toUpperCase() !== "HEAD" && !/^\d+$/.test(rev)) {
      setError(tx("Enter HEAD or a numeric revision"));
      return;
    }
    setBusy(true);
    setError(null);
    setLog([]);
    const req = nextRequestId();
    const channel = new Channel<string>();
    logConsole("cmd", `svn update${rev ? ` -r ${rev}` : ""} --depth ${depth}`);
    channel.onmessage = (line) => {
      const trimmed = line.trimEnd();
      if (trimmed) {
        logConsole("out", trimmed);
        setLog((prev) => [...prev, trimmed]);
      }
    };
    try {
      const res = await call(
        commands.svnUpdateOptions(
          repo,
          req,
          paths,
          {
            revision: rev || null,
            depth,
            setDepth: setDepthFlag,
            ignoreExternals,
          },
          channel,
        ),
      );
      await refreshNow();
      const targetRepo = repo ?? (paths[0] ? repoOf(paths[0]) : null);
      if (res.conflicted > 0) {
        notifications().notify({
          group: "vcs",
          level: "warning",
          title: tx`Update finished with ${res.conflicted} conflicts`,
          actions: targetRepo
            ? [
                {
                  label: tx("Resolve…"),
                  run: () => void executeAction("vcs.resolveConflicts", { repositories: [targetRepo] }),
                },
              ]
            : undefined,
        });
      } else {
        notifications().notify({
          group: "vcs",
          level: "info",
          title: res.revision !== null ? tx`Updated to r${res.revision}` : tx("Updated working copy"),
        });
      }
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={repo ? tx`Update Subversion (${repo})` : tx("Update Directory")}
      onClose={busy ? () => {} : onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Updating…" : "Update", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={500}
    >
      <div className={commonStyles.form}>
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Revision</T>
          </span>
          <Input mono value={revision} onChange={(e) => setRevision(e.target.value)} placeholder="HEAD" />
        </div>
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Depth</T>
          </span>
          <Select value={depth} onChange={(v) => setDepth(v as SvnDepth)} options={DEPTH_OPTIONS} />
        </div>
        <Checkbox checked={setDepthFlag} onChange={setSetDepthFlag} label="Update depth permanently (--set-depth)" />
        <Checkbox checked={ignoreExternals} onChange={setIgnoreExternals} label="Ignore externals" />
        {log.length > 0 && <div className={styles.logBox}>{log.join("\n")}</div>}
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

type DiffRow = { key: number; name: string; value: string; deleted: boolean; baseValue: string | null };

export function SvnPropertiesDiffDialog({ path, onClose }: { path: string; onClose: () => void }) {
  const [rows, setRows] = useState<DiffRow[] | null>(null);
  const [original, setOriginal] = useState<SvnPropertyDiff[]>([]);
  const [recursive, setRecursive] = useState(false);
  const [preset, setPreset] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastKey = useRef(0);
  const nextRowKey = () => ++lastKey.current;

  useEffect(() => {
    let alive = true;
    void call(commands.svnPropertiesDiff(path)).then(
      (diffs) => {
        if (!alive) return;
        setOriginal(diffs);
        setRows(
          diffs.map((d) => ({
            key: nextRowKey(),
            name: d.name,
            value: d.value ?? "",
            deleted: d.value === null,
            baseValue: d.baseValue,
          })),
        );
      },
      (e) => {
        if (alive) setError(errorMessage(e));
      },
    );
    return () => {
      alive = false;
    };
  }, [path]);

  const activeRows = useMemo(() => (rows ?? []).filter((r) => !r.deleted), [rows]);
  const names = activeRows.map((r) => r.name.trim());
  const invalid = !rows || busy || names.some((name, i) => !name || /\s/.test(name) || names.indexOf(name) !== i);

  const editRow = (key: number, patch: Partial<DiffRow>) =>
    setRows((cur) => cur?.map((r) => (r.key === key ? { ...r, ...patch } : r)) ?? null);

  const addPreset = (name: string) => {
    setPreset("");
    if (!name) return;
    setRows((cur) => {
      if (!cur) return cur;
      const existing = cur.find((r) => r.name.trim() === name);
      if (existing)
        return existing.deleted ? cur.map((r) => (r.key === existing.key ? { ...r, deleted: false } : r)) : cur;
      return [...cur, { key: nextRowKey(), name, value: "", deleted: false, baseValue: null }];
    });
  };

  const save = async () => {
    if (!rows || busy) return;
    setBusy(true);
    setError(null);
    const had = new Map(original.map((d) => [d.name, d.value]));
    const kept = new Map(activeRows.map((r) => [r.name.trim(), r.value]));
    const deletes = original
      .filter((d) => d.value !== null && !kept.has(d.name))
      .map((d) => ({ name: d.name, value: null as string | null }));
    const sets = [...kept]
      .filter(([name, value]) => recursive || had.get(name) !== value)
      .map(([name, value]) => ({ name, value: value as string | null }));
    const changes = [...deletes, ...sets];
    try {
      for (const c of changes) {
        // oxlint-disable-next-line no-await-in-loop -- serialize propset/propdel calls on wc.db
        await call(commands.svnSetPropertyOptions(path, c.name, c.value, recursive));
      }
      await refreshNow();
      if (changes.length) notifications().notify({ group: "vcs", level: "info", title: tx("Properties saved") });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const statusBadge = (r: DiffRow) => {
    if (r.deleted) return tx("Deleted");
    if (r.baseValue === null) return tx("Added");
    if (r.value !== r.baseValue) return tx("Modified");
    return null;
  };

  return (
    <Dialog
      open
      title={tx`Subversion Properties: ${path.split(/[\\/]/).pop() ?? path}`}
      onClose={busy ? () => {} : onClose}
      width={620}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Saving…" : "Save", role: "default", disabled: invalid, onClick: () => void save() },
      ]}
    >
      <div className={styles.properties}>
        {!rows && !error && (
          <div className={styles.emptyBox}>
            <Spinner />
          </div>
        )}
        {rows?.length === 0 && (
          <p className={styles.empty}>
            <T>No properties are set.</T>
          </p>
        )}
        {rows?.map((row) => {
          const status = statusBadge(row);
          return (
            <div key={row.key} className={styles.propBlock}>
              <div className={styles.property}>
                <Input
                  mono
                  aria-label={tx("Property name")}
                  placeholder="svn:ignore"
                  value={row.name}
                  disabled={row.deleted}
                  onChange={(e) => editRow(row.key, { name: e.target.value })}
                />
                <textarea
                  className={styles.value}
                  aria-label={tx("Property value")}
                  rows={Math.min(6, Math.max(1, row.value.split("\n").length))}
                  spellCheck={false}
                  disabled={row.deleted}
                  value={row.value}
                  onChange={(e) => editRow(row.key, { value: e.target.value })}
                />
                <IconButton
                  icon="trash"
                  size="small"
                  title={row.baseValue !== null && !row.deleted ? "Delete Property" : "Remove Row"}
                  onClick={() =>
                    row.baseValue !== null
                      ? editRow(row.key, { deleted: !row.deleted })
                      : setRows((cur) => cur?.filter((x) => x.key !== row.key) ?? null)
                  }
                />
              </div>
              {(status || (row.baseValue !== null && row.baseValue !== row.value)) && (
                <div className={styles.propMeta}>
                  {status && <span className={styles.badge}>{status}</span>}
                  {row.baseValue !== null && row.baseValue !== row.value && (
                    <span className={styles.metaCell}>{tx`BASE: ${row.baseValue}`}</span>
                  )}
                </div>
              )}
            </div>
          );
        })}
        <div className={styles.inlineRow}>
          <Button
            disabled={!rows || busy}
            onClick={() =>
              setRows((cur) => [
                ...(cur ?? []),
                { key: nextRowKey(), name: "", value: "", deleted: false, baseValue: null },
              ])
            }
          >
            <T>Add Property</T>
          </Button>
          <Select
            aria-label={tx("Property preset")}
            value={preset}
            onChange={(v) => addPreset(v)}
            options={[{ value: "", label: tx("Preset…") }, ...PROPERTY_PRESETS.map((p) => ({ value: p, label: p }))]}
          />
          <Checkbox checked={recursive} onChange={setRecursive} label="Set recursively (-R)" />
        </div>
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
