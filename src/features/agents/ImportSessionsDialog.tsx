/** Pick external sessions and import them as agent tasks. */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import {
  Button,
  Dialog,
  Icon,
  List,
  SearchField,
  SegmentedControl,
  Select,
  Spinner,
  T,
  listNavigate,
  rowSelectionMode,
  selectRow,
  tooltipAttrs,
} from "@/ui";
import { useRowHeight } from "@/ui/density";
import { hasPrimaryModifier } from "@/platform/keymap";
import { basename, relativePath, samePath, useProject } from "@/platform/project";
import { ipcPath, isSameOrInside } from "@/platform/paths";
import { useTx } from "@/platform/i18n";
import { useGitEnabled } from "@/platform/gitEnabled";
import type { SessionWorktree } from "@/bindings";
import { age } from "./model";
import {
  agentIcon,
  externalKey,
  forkExternalSessions,
  hideImportSessions,
  importExternalSessions,
  refreshExternalSessions,
  useAgents,
} from "./store";
import {
  setSessionListOptions,
  useSessionListOptions,
  type SessionScope,
  type SessionSort,
} from "./sessionListOptions";
import styles from "./Agents.module.css";
import { sessionTooltip } from "./sessionTooltip";

const ROW = 24;

interface Row {
  key: string;
  provider: string;
  sessionId: string;
  title: string;
  cwd: string | null;
  /** Where it ran, shown as written when that is another project. */
  folder: string;
  updatedMs: number;
  createdMs: number | null;
  /** Open in another app, which would keep writing to it too. */
  inUse: boolean;
  /** Has a transcript to copy; a session an ACP agent lists can only be imported. */
  forkable: boolean;
  /** The worktree it ran in, listed for the repository only. */
  worktree: SessionWorktree | null;
  /** The listed session that started this one: it nests under it and is not imported on its own. */
  parentKey: string | null;
  /** 0 for a session listed on its own, 1+ under a parent. */
  depth: number;
  /** Direct children listed under it; 0 when it is not a parent. */
  childCount: number;
}

/** A subagent's session: listed to show what the parent started, never a row to import by itself. */
const isChild = (r: Row) => r.depth > 0;

/**
 * Roots in sort order, each followed by the sessions it started, depth first. A child whose parent
 * was filtered out stays at the top, so a search by a subagent's title still finds it.
 */
function nest(rows: readonly Row[], collapsed: ReadonlySet<string>): Row[] {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const children = new Map<string, Row[]>();
  for (const r of rows) {
    if (!r.parentKey || !byKey.has(r.parentKey)) continue;
    children.set(r.parentKey, [...(children.get(r.parentKey) ?? []), r]);
  }
  const out: Row[] = [];
  const seen = new Set<string>();
  const walk = (r: Row, depth: number) => {
    if (seen.has(r.key)) return;
    seen.add(r.key);
    out.push({ ...r, depth, childCount: children.get(r.key)?.length ?? 0 });
    if (collapsed.has(r.key)) return;
    for (const child of children.get(r.key) ?? []) walk(child, depth + 1);
  };
  for (const r of rows) if (!r.parentKey) walk(r, 0);
  // A cycle in the recorded parents must not hide rows: whoever is left starts afresh, unless a
  // collapsed parent is above it.
  const hidden = (r: Row) => {
    let parent = r.parentKey;
    for (let steps = 0; parent && steps <= rows.length; steps++) {
      if (collapsed.has(parent)) return true;
      parent = byKey.get(parent)?.parentKey ?? null;
    }
    return false;
  };
  for (const r of rows) if (!seen.has(r.key) && !hidden(r)) walk(r, 0);
  return out;
}

interface Selection {
  leadKey: string | null;
  anchorKey: string | null;
  keys: ReadonlySet<string> | null;
}

export function ImportSessionsOverlay() {
  const open = useAgents((s) => s.importOpen);
  return open ? <ImportSessionsDialog /> : null;
}

/** `cwd` shown relative to the project; another project's own folder name when it ran elsewhere. */
function folderOf(
  cwd: string | null,
  root: string | undefined,
  scope: SessionScope,
  worktree: SessionWorktree | null,
): string {
  if (!cwd || (root && samePath(cwd, root))) return "";
  if (root && isSameOrInside(cwd, root)) return relativePath(root, cwd);
  if (worktree) {
    const [folder, tree] = [ipcPath(cwd), ipcPath(worktree.path)];
    return isSameOrInside(folder, tree) ? `${basename(tree)}${folder.slice(tree.length)}` : basename(folder);
  }
  // All-projects rows name the project they belong to, not the whole path.
  return scope === "all" ? basename(cwd) : cwd;
}

const SCOPE_OPTIONS: { value: SessionScope; label: string }[] = [
  { value: "project", label: "This project" },
  { value: "repository", label: "This repository" },
  { value: "all", label: "All projects" },
];

const SORT_OPTIONS: { value: SessionSort; label: string }[] = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
  { value: "inUse", label: "In use first" },
];

/** Orders the listed sessions by the chosen sort, newest activity first for the ties. */
function sortedSessions(rows: readonly Row[], sort: SessionSort): Row[] {
  const newest = (a: Row, b: Row) => b.updatedMs - a.updatedMs;
  if (sort === "newest") return [...rows].sort(newest);
  if (sort === "oldest") return [...rows].sort((a, b) => a.updatedMs - b.updatedMs);
  return [...rows].sort((a, b) => Number(b.inUse === true) - Number(a.inUse === true) || newest(a, b));
}

function ImportSessionsDialog() {
  const tx = useTx();
  const rowHeight = useRowHeight(ROW);
  const listId = useId();
  const root = useProject((s) => s.project?.root);
  const external = useAgents((s) => s.external);
  const externalError = useAgents((s) => s.externalError);
  const importing = useAgents((s) => s.importing);
  const providers = useAgents((s) => s.providers);
  const gitOn = useGitEnabled();
  const inRepository = useProject((s) => s.project?.isGit ?? false) && gitOn;
  const chosenScope = useSessionListOptions((s) => s.scope);
  // The choice is shared by every project: one without Git has no repository to list.
  const scope = chosenScope === "repository" && !inRepository ? "project" : chosenScope;
  const sort = useSessionListOptions((s) => s.sort);
  // Scanned on every open, so sessions started meanwhile show up; no stale rows or "nothing found" first.
  const [scannedScope, setScannedScope] = useState<SessionScope | null>(null);
  const loading = scannedScope !== scope;
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  // A new scope lists again: the other project's transcripts were never read before.
  useEffect(() => {
    let cancelled = false;
    void refreshExternalSessions(scope).then(() => {
      if (!cancelled) setScannedScope(scope);
    });
    return () => {
      cancelled = true;
    };
  }, [scope]);
  const [query, setQuery] = useState("");
  // By key, so a filter or rescan never moves the selection onto another session.
  const [sel, setSel] = useState<Selection>({ leadKey: null, anchorKey: null, keys: null });
  const [progress, setProgress] = useState<{ done: number; total: number; fork?: boolean } | null>(null);
  // Parents start open; collapsing one hides the sessions it started.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  // The batch's rows, listed while it imports (they leave `external` one by one).
  const [frozen, setFrozen] = useState<Row[] | null>(null);
  const abort = useRef<AbortController | null>(null);

  const matched = useMemo<Row[]>(() => {
    const q = query.trim().toLowerCase();
    const rows: Row[] = external
      .map((s) => ({
        key: externalKey(s.provider, s.sessionId),
        provider: s.provider,
        sessionId: s.sessionId,
        title: s.title,
        cwd: s.cwd ?? null,
        folder: folderOf(s.cwd ?? null, root, scope, s.worktree ?? null),
        updatedMs: s.updatedMs ?? 0,
        createdMs: s.createdMs ?? null,
        inUse: s.inUse,
        forkable: s.forkable,
        worktree: s.worktree ?? null,
        parentKey: s.parentSessionId ? externalKey(s.provider, s.parentSessionId) : null,
        depth: 0,
        childCount: 0,
      }))
      .filter((r) => !importing.has(r.key));
    // A parent the scan did not list (another folder, or gone) leaves its child on its own.
    const listed = new Set(rows.map((r) => r.key));
    for (const r of rows) if (r.parentKey && !listed.has(r.parentKey)) r.parentKey = null;
    const matching = rows.filter(
      (r) =>
        !q ||
        r.title.toLowerCase().includes(q) ||
        r.folder.toLowerCase().includes(q) ||
        r.worktree?.branch?.toLowerCase().includes(q) ||
        r.sessionId.toLowerCase().includes(q),
    );
    // A matching subagent keeps the parents above it, or its row would point at nothing.
    const shown = new Set(matching.map((r) => r.key));
    const byKey = new Map(rows.map((r) => [r.key, r]));
    for (const r of matching) {
      let parent = r.parentKey;
      while (parent && !shown.has(parent)) {
        shown.add(parent);
        parent = byKey.get(parent)?.parentKey ?? null;
      }
    }
    return nest(
      sortedSessions(
        rows.filter((r) => shown.has(r.key)),
        sort,
      ),
      collapsed,
    );
  }, [external, importing, query, root, scope, sort, collapsed]);
  // Every match is listed: the list is virtual, so a long history costs only the rows on screen.
  const view = frozen ?? matched;

  // The lead is drawn as selected: keep it on a selected row the list still shows, else on none.
  let lead = view.findIndex((r) => r.key === sel.leadKey);
  if (sel.keys) {
    if (lead < 0 || !sel.keys.has(view[lead]!.key)) lead = view.findIndex((r) => sel.keys!.has(r.key));
  } else if (lead < 0) lead = view.findIndex((r) => !isChild(r));
  const chosen = sel.keys ? view.filter((r) => sel.keys!.has(r.key)) : lead >= 0 ? [view[lead]!] : [];
  const busy = progress !== null;
  const shown = !loading && !externalError;
  // Importing a session another app has open would let both write to it: a fork is a safe copy.
  // An agent continues a session in the folder it ran in, so that folder has to exist.
  const canImport = !chosen.some((r) => r.worktree?.missing);
  const canFork = canImport && chosen.every((r) => r.forkable);
  const forkByDefault = canFork && chosen.some((r) => r.inUse);

  const select = (index: number, e?: KeyboardEvent | MouseEvent) => {
    if (busy) return;
    const anchor = view.findIndex((r) => r.key === sel.anchorKey);
    const next = selectRow(
      view,
      { lead, anchor: anchor < 0 ? lead : anchor, keys: sel.keys },
      index,
      rowSelectionMode(e),
      isChild,
    );
    setSel({ leadKey: view[next.lead]?.key ?? null, anchorKey: view[next.anchor]?.key ?? null, keys: next.keys });
  };
  const selectAll = () => {
    if (busy || !view.length) return;
    // A parent brings only itself: its subagents are listed to be seen, not imported one by one.
    const present = view.filter((r) => !isChild(r) && !r.worktree?.missing);
    const rows = present.length ? present : view.filter((r) => !isChild(r));
    if (!rows.length) return;
    setSel({
      leadKey: (rows.find((r) => r.key === view[lead]?.key) ?? rows[0]!).key,
      anchorKey: rows[0]!.key,
      keys: new Set(rows.map((r) => r.key)),
    });
  };
  const runChosen = (fork: boolean) => {
    if (busy || !shown || !chosen.length || !(fork ? canFork : canImport)) return;
    setFrozen(chosen);
    setSel({ leadKey: chosen[0]!.key, anchorKey: chosen[0]!.key, keys: new Set(chosen.map((r) => r.key)) });
    const total = chosen.length;
    setProgress({ done: 0, total, fork });
    const controller = new AbortController();
    abort.current = controller;
    const progress = (done: number) => live.current && setProgress({ done, total, fork });
    const finish = () => live.current && hideImportSessions();
    if (fork) {
      const batch = chosen.map((r) => ({
        provider: r.provider,
        sessionId: r.sessionId,
        cwd: r.cwd ?? root ?? "",
        title: r.title,
      }));
      void forkExternalSessions(batch, progress, controller.signal).finally(finish);
    } else {
      const batch = chosen.map((r) => ({ provider: r.provider, sessionId: r.sessionId, title: r.title }));
      void importExternalSessions(batch, progress, controller.signal).finally(finish);
    }
  };
  const importChosen = () => runChosen(false);
  // Cancel, Esc and the close button stop a running batch after the import in flight.
  const close = () => {
    abort.current?.abort();
    hideImportSessions();
  };
  const forkChosen = () => runChosen(true);
  const runDefault = () => runChosen(forkByDefault);
  const onFilterKey = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runDefault();
      return;
    }
    // Home / End move the caret in the filter text.
    if (e.key === "Home" || e.key === "End") return;
    const next = listNavigate(e.key, { items: view, active: lead, isSection: isChild, pageSize: 10 });
    if (next === null) return;
    e.preventDefault();
    select(next, e);
  };
  const onListKey = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runDefault();
    } else if (e.key.toLowerCase() === "a" && hasPrimaryModifier(e)) {
      e.preventDefault();
      selectAll();
    }
  };
  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;
  /** One session row: a parent carries the toggle of what it started, a child is only shown. */
  const sessionRow = (r: Row, child: boolean) => (
    <span
      className={child ? styles.chooserChild : styles.chooserRow}
      {...tooltipAttrs(sessionTooltip(r, tx), undefined, true)}
    >
      {child ? (
        <Icon name="toolwindow-hierarchy" size={12} className={styles.chooserChildIcon} label={tx("Subagent")} />
      ) : (
        <button
          type="button"
          className={styles.chooserToggle}
          aria-expanded={!collapsed.has(r.key)}
          aria-label={tx("Show subagents")}
          disabled={!r.childCount}
          tabIndex={r.childCount ? 0 : -1}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            if (!r.childCount) return;
            setCollapsed((c) => {
              const next = new Set(c);
              if (next.has(r.key)) next.delete(r.key);
              else next.add(r.key);
              return next;
            });
          }}
        >
          {r.childCount > 0 && <Icon name={collapsed.has(r.key) ? "chevron-right" : "chevron-down"} size={12} />}
        </button>
      )}
      <Icon name={agentIcon(r.provider, providers)} size={16} label={providerName(r.provider)} />
      <span className={styles.title}>{r.title}</span>
      {r.folder && <span className={styles.chooserFolder}>{r.folder}</span>}
      {r.worktree?.branch && (
        <span className={styles.chooserBranch}>
          <Icon name="branch" size={12} />
          <span>{r.worktree.branch}</span>
        </span>
      )}
      {r.worktree?.missing && (
        <span className={styles.inUse}>
          <T>Missing</T>
        </span>
      )}
      {r.inUse && (
        <span className={styles.inUse} title={tx("Open in another app")}>
          <T>In use</T>
        </span>
      )}
      <span className={styles.age}>{age(r.updatedMs)}</span>
    </span>
  );
  const importLabel = chosen.length > 1 ? tx`Import ${chosen.length}` : tx("Import");
  const forkLabel = chosen.length > 1 ? tx`Fork ${chosen.length}` : tx("Fork");

  return (
    <Dialog
      open
      onClose={close}
      title="Import Sessions"
      width={560}
      footerStart={
        <span className={styles.chooserFooter}>
          <Button onClick={selectAll} disabled={busy || !shown || !view.length}>
            <T>Select All</T>
          </Button>
          {progress ? (
            <span className={styles.chooserHint}>
              {progress.fork
                ? tx`Forking ${Math.min(progress.done + 1, progress.total)} of ${progress.total}…`
                : tx`Importing ${Math.min(progress.done + 1, progress.total)} of ${progress.total}…`}
            </span>
          ) : shown && !canImport ? (
            <span className={styles.chooserHint}>
              <T>The folder this session ran in is missing.</T>
            </span>
          ) : shown && forkByDefault ? (
            <span className={styles.chooserHint}>
              <T>Another app has this session open. Fork copies it so both can continue.</T>
            </span>
          ) : null}
        </span>
      }
      buttons={[
        { label: "Cancel", role: "cancel" },
        {
          label: forkLabel,
          role: forkByDefault ? "default" : undefined,
          onClick: forkChosen,
          disabled: busy || !shown || !chosen.length || !canFork,
        },
        {
          label: importLabel,
          role: forkByDefault ? undefined : "default",
          onClick: importChosen,
          disabled: busy || !shown || !chosen.length || !canImport,
        },
      ]}
    >
      <div className={styles.chooser}>
        <div className={styles.chooserControls}>
          <SegmentedControl
            aria-label={tx("Sessions to list")}
            value={scope}
            options={inRepository ? SCOPE_OPTIONS : SCOPE_OPTIONS.filter((o) => o.value !== "repository")}
            onChange={(value) => setSessionListOptions({ scope: value })}
          />
          <Select
            value={sort}
            options={SORT_OPTIONS}
            onChange={(value) => setSessionListOptions({ sort: value })}
            aria-label={tx("Sort sessions")}
          />
        </div>
        <SearchField
          value={query}
          onChange={setQuery}
          clearable
          placeholder={tx("Filter sessions")}
          aria-label={tx("Filter sessions")}
          role="combobox"
          aria-expanded
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={shown && lead >= 0 ? `${listId}-${lead}` : undefined}
          onKeyDown={onFilterKey}
        />
        <div
          className={styles.chooserList}
          onKeyDown={onListKey}
          onDoubleClick={(e) => {
            if ((e.target as Element).closest('[role="option"]')) runDefault();
          }}
        >
          {loading ? (
            <div className={styles.loading}>
              <Spinner />
            </div>
          ) : externalError ? (
            <div className={styles.empty}>{externalError}</div>
          ) : (
            <List<Row>
              id={listId}
              items={view}
              getKey={(r) => r.key}
              activeIndex={lead}
              onSelect={select}
              isSection={isChild}
              isSelected={(r) => !!sel.keys?.has(r.key)}
              rowHeight={rowHeight}
              aria-label={tx("Sessions from other apps")}
              empty={
                <div className={styles.empty}>
                  {query.trim() ? (
                    <T>No matching sessions</T>
                  ) : scope === "all" ? (
                    <T>No sessions on this machine</T>
                  ) : scope === "repository" ? (
                    <T>No sessions in this repository</T>
                  ) : (
                    <T>No sessions in this project</T>
                  )}
                </div>
              }
              renderItem={(r) => sessionRow(r, false)}
              // A subagent's session shows under its parent and is not imported on its own.
              renderSection={(r) => sessionRow(r, true)}
            />
          )}
        </div>
      </div>
    </Dialog>
  );
}
