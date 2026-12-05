/**
 * Incoming, as IntelliJ's Incoming changes view (`IncomingChangesViewProvider`,
 * `CommittedChangesTreeBrowser`): the revisions committed after each working copy's BASE, of
 * every working copy in one tree grouped by date (`DateChangeListGroupingStrategy`), with the
 * selected revisions' files at the right (30%). A file's diff is the change its revision made.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SvnIncomingPath, SvnIncomingRevision, SvnIncomingRevisions } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { writeClipboardText } from "@/platform/clipboard";
import { tx, useI18n } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import {
  IconButton,
  Select,
  showContextMenu,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  Tree,
  type TreeHandle,
} from "@/ui";
import { openVcsDiff, withChain, type DiffData } from "./diffInput";
import { formatTime } from "./model";
import { errorMessage } from "./ops";
import { repoName, useSvnPanelRefresh, useVcs } from "./store";
import commonStyles from "./common.module.css";
import styles from "./svnToolWindow.module.css";

// ---------------------------------------------------------------------------
// Grouping (DateChangeListGroupingStrategy, and Group by User)

/** The start (local midnight) of the Sunday-first week of `d`, as Java's English calendar counts weeks. */
const weekStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate() - d.getDay()).getTime();

/**
 * IntelliJ's date group of a revision: Today, a weekday of this week, Last Week, a month of this
 * year, or "Month yyyy" before that; names in the UI's language.
 */
export function dateGroup(timeMs: number, now = Date.now()): string {
  const date = new Date(timeMs);
  const today = new Date(now);
  const locale = useI18n.getState().locale;
  if (date.toDateString() === today.toDateString()) return tx("Today");
  const week = weekStart(today);
  if (weekStart(date) === week) return date.toLocaleDateString(locale, { weekday: "long" });
  if (weekStart(date) === weekStart(new Date(week - 1))) return tx("Last Week");
  if (date.getFullYear() === today.getFullYear()) return date.toLocaleDateString(locale, { month: "long" });
  return date.toLocaleDateString(locale, { month: "long", year: "numeric" });
}

export type IncomingGroupBy = "date" | "user";

export interface IncomingNode {
  key: string;
  label: string;
  revision?: SvnIncomingRevision;
  children?: IncomingNode[];
}

const revisionKey = (r: SvnIncomingRevision) => `rev:${r.root}:${r.revision}`;

/** The revision tree: groups (by date or by user) in the order their newest revision comes. */
export function incomingTree(revisions: readonly SvnIncomingRevision[], by: IncomingGroupBy, now = Date.now()) {
  const groups = new Map<string, IncomingNode>();
  const sorted = [...revisions].sort((a, b) => (b.timeMs ?? 0) - (a.timeMs ?? 0) || b.revision - a.revision);
  for (const r of sorted) {
    const label = by === "date" ? dateGroup(r.timeMs ?? 0, now) : r.author || tx("<no author>");
    let group = groups.get(label);
    if (!group) {
      group = { key: `group:${label}`, label, children: [] };
      groups.set(label, group);
    }
    group.children!.push({ key: revisionKey(r), label: `#${r.revision}`, revision: r });
  }
  return [...groups.values()];
}

/** A revision's comment on one line, as IntelliJ's renderer shows it. */
export const oneLine = (message: string) => message.trim().replace(/\r?\n/g, " // ");

// ---------------------------------------------------------------------------
// A file's diff: the change its revision made

/** The diff of `path` as revision `r` changed it: before (r - 1) and at r. */
export function incomingDiff(r: SvnIncomingRevision, path: SvnIncomingPath): DiffData | null {
  if (!path.local) return null;
  const before = String(r.revision - 1);
  const at = String(r.revision);
  const absent = (label: string) => ({ type: "text" as const, text: "", label, absent: true });
  return {
    path: path.local,
    left: path.action === "A" ? absent(tx`r${before}`) : { type: "rev", rev: before, label: `r${before}` },
    right: path.action === "D" ? absent(tx`r${at}`) : { type: "rev", rev: at, label: `r${at}` },
  };
}

/** Show Diff of `path` with the other files of the revisions shown as its chain. */
function showIncomingDiff(rows: readonly ChangeRow[], at: ChangeRow) {
  const diffs = rows.flatMap((row) => {
    const d = incomingDiff(row.revision, row.path);
    return d ? [{ row, d }] : [];
  });
  const index = diffs.findIndex((x) => x.row === at);
  if (index < 0) return;
  void openVcsDiff(
    withChain(
      diffs.map((x) => x.d),
      index,
    ),
    { preview: true },
  );
}

interface ChangeRow {
  key: string;
  revision: SvnIncomingRevision;
  path: SvnIncomingPath;
}

const ACTION_CLASS: Record<string, string | undefined> = {
  A: styles.added,
  D: styles.deleted,
  M: styles.modified,
  R: styles.modified,
};

// ---------------------------------------------------------------------------
// The view

export function SvnIncomingPanel() {
  const roots = useVcs((s) => s.roots);
  const kinds = useVcs((s) => s.kinds);
  const incomingVersion = useSvnPanelRefresh((s) => s.incomingVersion);
  const svnRoots = useMemo(() => roots.filter((r) => kinds[r] === "subversion"), [roots, kinds]);
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ key: string; data: SvnIncomingRevisions | null; error: string | null }>({
    key: "",
    data: null,
    error: null,
  });
  const fetchKey = svnRoots.length ? `${svnRoots.join("\0")}::${tick}::${incomingVersion}` : "";
  const loading = !!fetchKey && state.key !== fetchKey;
  const data = state.data;

  useEffect(() => {
    if (!fetchKey) return;
    let alive = true;
    void call(commands.svnIncomingRevisions(nextRequestId()))
      .then((res) => alive && setState({ key: fetchKey, data: res, error: null }))
      .catch((e) => alive && setState({ key: fetchKey, data: null, error: errorMessage(e) }));
    return () => {
      alive = false;
    };
  }, [fetchKey]);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  const [groupBy, setGroupBy] = useState<IncomingGroupBy>("date");
  const [filterBy, setFilterBy] = useState<"none" | "user">("none");
  const [users, setUsers] = useState<ReadonlySet<string>>(() => new Set());
  const [details, setDetails] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string> | null>(null);
  const tree = useRef<TreeHandle>(null);

  const revisions = useMemo(() => data?.revisions ?? [], [data]);
  const authors = useMemo(() => [...new Set(revisions.map((r) => r.author))].sort(), [revisions]);
  const shown = useMemo(
    () => (filterBy === "user" && users.size ? revisions.filter((r) => users.has(r.author)) : revisions),
    [revisions, filterBy, users],
  );
  const nodes = useMemo(() => incomingTree(shown, groupBy), [shown, groupBy]);
  const groupKeys = useMemo(() => nodes.map((n) => n.key), [nodes]);
  // IntelliJ's tree shows every group open.
  const open = expanded ?? new Set(groupKeys);
  const chosen = useMemo(
    () => shown.filter((r) => selected.has(revisionKey(r))).sort((a, b) => b.revision - a.revision),
    [shown, selected],
  );
  const changes = useMemo<ChangeRow[]>(
    () =>
      chosen.flatMap((revision) =>
        revision.paths.map((path) => ({ key: `${revisionKey(revision)}:${path.path}`, revision, path })),
      ),
    [chosen],
  );
  const [changeKey, setChangeKey] = useState<string | null>(null);

  const copyRevisions = () => {
    if (chosen.length) void writeClipboardText(chosen.map((r) => String(r.revision)).join(", "));
  };
  const updateProject = () => void executeAction("vcs.update");
  const menu = (e: { clientX: number; clientY: number }) =>
    showContextMenu({ x: e.clientX, y: e.clientY }, [
      { label: "Refresh", icon: "refresh", run: refresh },
      { label: "Show Details", checked: details, run: () => setDetails((d) => !d) },
      { label: "Update Project", run: updateProject },
      { label: "Copy Revision Number", icon: "copy", disabled: !chosen.length, run: copyRevisions },
    ]);

  if (!svnRoots.length) {
    return (
      <div className={styles.empty}>
        <T>No Subversion working copies detected in the project</T>
      </div>
    );
  }

  const errors =
    state.key === fetchKey
      ? [...(state.error ? [state.error] : []), ...(data?.errors ?? []).map((e) => `${repoName(e.root)}: ${e.message}`)]
      : [];

  return (
    <SplitGroup orientation="horizontal" className={styles.incoming} storageKey="openidea.svn.incomingSplit">
      <SplitPanel id="revisions" defaultSize="70%" minSize="30%">
        <div className={styles.column}>
          <div className={styles.topToolbar} role="toolbar" aria-label={tx("Incoming")}>
            <IconButton icon="refresh" title="Refresh" size="small" disabled={loading} onClick={refresh} />
            <IconButton
              icon="preview-details"
              title="Show Details"
              size="small"
              pressed={details}
              onClick={() => setDetails((d) => !d)}
            />
            <IconButton icon="git-pull" title="Update Project" size="small" onClick={updateProject} />
            <span className={styles.toolbarSeparator} aria-hidden />
            <label className={styles.toolbarSelect}>
              <T>Filter by</T>
              <Select
                aria-label={tx("Filter by")}
                variant="ghost"
                value={filterBy}
                options={[
                  { value: "none", label: "None" },
                  { value: "user", label: "User" },
                ]}
                onChange={(v) => setFilterBy(v === "user" ? "user" : "none")}
              />
            </label>
            <label className={styles.toolbarSelect}>
              <T>Group by</T>
              <Select
                aria-label={tx("Group by")}
                variant="ghost"
                value={groupBy}
                options={[
                  { value: "date", label: "Date" },
                  { value: "user", label: "User" },
                ]}
                onChange={(v) => setGroupBy(v === "user" ? "user" : "date")}
              />
            </label>
            <IconButton
              icon="expand-all"
              title="Expand All"
              size="small"
              onClick={() => setExpanded(new Set(groupKeys))}
            />
            <IconButton icon="collapse-all" title="Collapse All" size="small" onClick={() => setExpanded(new Set())} />
            <IconButton
              icon="copy"
              title="Copy Revision Number"
              size="small"
              disabled={!chosen.length}
              onClick={copyRevisions}
            />
          </div>
          {errors.map((message) => (
            <div key={message} className={commonStyles.error} role="alert">
              {message}
            </div>
          ))}
          <div className={styles.revisionsArea}>
            {filterBy === "user" && (
              <div className={styles.userFilter} role="listbox" aria-label={tx("User")} aria-multiselectable>
                {authors.map((author) => (
                  <div
                    key={author}
                    role="option"
                    aria-selected={users.has(author)}
                    className={styles.userRow}
                    data-selected={users.has(author) || undefined}
                    onClick={() =>
                      setUsers((s) => {
                        const next = new Set(s);
                        if (next.has(author)) next.delete(author);
                        else next.add(author);
                        return next;
                      })
                    }
                  >
                    {author || tx("<no author>")}
                  </div>
                ))}
              </div>
            )}
            {loading && !data ? (
              <div className={styles.empty}>
                <Spinner />
              </div>
            ) : !shown.length ? (
              <div className={styles.empty}>
                <T>There are no incoming changes</T>
              </div>
            ) : (
              <Tree<IncomingNode>
                handleRef={tree}
                className={styles.revisionTree}
                aria-label={tx("Incoming revisions")}
                roots={nodes}
                getKey={(n) => n.key}
                getLabel={(n) => (n.revision ? `#${n.revision.revision} ${oneLine(n.revision.message)}` : n.label)}
                getChildren={(n) => n.children}
                isExpandable={(n) => !!n.children}
                expanded={open}
                onExpandedChange={(next) => setExpanded(next)}
                selected={selected}
                onSelectionChange={(next) => setSelected(next)}
                multiSelect
                speedSearch
                renderNode={(n) =>
                  n.revision ? <RevisionRow r={n.revision} /> : <span className={styles.groupRow}>{n.label}</span>
                }
                onContextMenu={(_n, _s, e) => menu(e)}
              />
            )}
          </div>
        </div>
      </SplitPanel>
      <SplitHandle />
      <SplitPanel id="changes" defaultSize="30%" minSize="15%">
        <div className={styles.column}>
          {details && chosen.length > 0 && (
            <div className={styles.details}>
              {chosen.map((r) => (
                <div key={revisionKey(r)}>
                  <div className={styles.detailsTitle}>
                    {tx`Revision ${r.revision}`} · {r.author} · {formatTime(r.timeMs)} · {repoName(r.root)}
                  </div>
                  <pre className={styles.detailsMessage}>{r.message.trim() || tx("<no comment>")}</pre>
                </div>
              ))}
            </div>
          )}
          <div
            className={styles.changeList}
            role="listbox"
            aria-label={tx("Changed files")}
            tabIndex={0}
            onKeyDown={(e) => {
              const at = changes.find((c) => c.key === changeKey);
              if (at && (e.key === "Enter" || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d"))) {
                e.preventDefault();
                showIncomingDiff(changes, at);
              }
            }}
          >
            {changes.map((c) => (
              <div
                key={c.key}
                role="option"
                aria-selected={changeKey === c.key}
                className={styles.changeRow}
                data-selected={changeKey === c.key || undefined}
                title={c.path.path}
                onClick={() => setChangeKey(c.key)}
                onDoubleClick={() => showIncomingDiff(changes, c)}
              >
                <span className={ACTION_CLASS[c.path.action] ?? styles.modified}>{c.path.action}</span>
                <span className={styles.changePath}>{c.path.path}</span>
              </div>
            ))}
          </div>
        </div>
      </SplitPanel>
    </SplitGroup>
  );
}

function RevisionRow({ r }: { r: SvnIncomingRevision }) {
  const message = oneLine(r.message);
  return (
    <span className={styles.revisionRow}>
      <span className={styles.revisionNumber}>#{r.revision}</span>
      <span className={message ? styles.revisionMessage : styles.noComment}>{message || tx("<no comment>")}</span>
      <span className={styles.revisionAuthor}>{r.author}</span>
      <span className={styles.revisionDate}>, {formatTime(r.timeMs)}</span>
    </span>
  );
}
