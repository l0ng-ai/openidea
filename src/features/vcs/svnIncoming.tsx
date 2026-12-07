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
  List,
  Select,
  showContextMenu,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  rowSelectionMode,
  Tree,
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
export function dateGroup(timeMs: number, now = Date.now(), locale = useI18n.getState().locale): string {
  const date = new Date(timeMs);
  const today = new Date(now);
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
export function incomingTree(
  revisions: readonly SvnIncomingRevision[],
  by: IncomingGroupBy,
  now = Date.now(),
  locale = useI18n.getState().locale,
) {
  const groups = new Map<string, IncomingNode>();
  const sorted = [...revisions].sort((a, b) => (b.timeMs ?? 0) - (a.timeMs ?? 0) || b.revision - a.revision);
  for (const r of sorted) {
    const label = by === "date" ? dateGroup(r.timeMs ?? 0, now, locale) : r.author || tx("<no author>");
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

/**
 * The files of revision `r` as IntelliJ's `SvnChangeList` lists them, each with the repository
 * path its "before" side is read at (`null`: it had none). A file added as a copy of one the same
 * revision deleted is a move: its before side is the old path, and the deletion is not a row of
 * its own. A plain copy is an addition. A file changed under a copied folder is compared with its
 * place in the folder copied.
 */
export function revisionChanges(r: SvnIncomingRevision): { path: SvnIncomingPath; before: string | null }[] {
  const deleted = new Set(r.paths.filter((p) => p.action === "D").map((p) => p.path));
  const copies = r.paths.filter((p) => p.copyFrom && (p.action === "A" || p.action === "R"));
  const moved = new Set(copies.flatMap((c) => (deleted.has(c.copyFrom!) ? [c.copyFrom!] : [])));
  return r.paths
    .filter((p) => !(p.action === "D" && moved.has(p.path)))
    .map((p) => {
      if (p.copyFrom) return { path: p, before: moved.has(p.copyFrom) ? p.copyFrom : null };
      const folder = copies.find((c) => p.path.startsWith(`${c.path}/`));
      if (folder && p.action !== "A") return { path: p, before: folder.copyFrom + p.path.slice(folder.path.length) };
      return { path: p, before: p.action === "A" ? null : p.path };
    });
}

/**
 * The diff of `path` as revision `r` changed it: `before` at r - 1 (the path it had then) and the
 * path at r, both read from the repository (the working copy has neither a file added after its
 * BASE nor one outside it).
 */
export function incomingDiff(
  r: SvnIncomingRevision,
  path: SvnIncomingPath,
  before: string | null = path.action === "A" ? null : path.path,
): DiffData {
  const previous = String(r.revision - 1);
  const at = String(r.revision);
  const absent = (label: string) => ({ type: "text" as const, text: "", label, absent: true });
  return {
    path: path.local ?? path.path,
    left:
      before === null || r.revision <= 1
        ? absent(`r${previous}`)
        : { type: "rev", rev: previous, label: `r${previous}`, svn: { repo: r.root, path: before } },
    right:
      path.action === "D"
        ? absent(`r${at}`)
        : { type: "rev", rev: at, label: `r${at}`, svn: { repo: r.root, path: path.path } },
  };
}

/** Show Diff of `rows[index]` with the other files of the revisions shown as its chain. */
function showIncomingDiff(rows: readonly ChangeRow[], index: number) {
  if (!rows[index]) return;
  void openVcsDiff(
    withChain(
      rows.map((row) => incomingDiff(row.revision, row.path, row.before)),
      index,
    ),
    { preview: true },
  );
}

interface ChangeRow {
  key: string;
  revision: SvnIncomingRevision;
  path: SvnIncomingPath;
  /** The repository path its before side is read at (a move's old path). */
  before: string | null;
}

const ACTION_CLASS: Record<string, string | undefined> = {
  A: styles.added,
  D: styles.deleted,
  M: styles.modified,
  R: styles.modified,
};

// ---------------------------------------------------------------------------
// The view

/**
 * What the tab had when it was last shown: its revisions (for the same working copies and
 * refresh) and its options, so coming back to the tab neither reads the server again nor forgets
 * the grouping.
 */
const remembered: {
  key: string;
  data: SvnIncomingRevisions | null;
  groupBy: IncomingGroupBy;
  filterBy: "none" | "user";
  users: ReadonlySet<string>;
  details: boolean;
} = { key: "", data: null, groupBy: "date", filterBy: "none", users: new Set(), details: false };

/** Forgets the tab's revisions and options (a project closes). */
export function forgetIncoming() {
  Object.assign(remembered, {
    key: "",
    data: null,
    groupBy: "date",
    filterBy: "none",
    users: new Set(),
    details: false,
  });
}

export function SvnIncomingPanel() {
  const locale = useI18n((s) => s.locale);
  const roots = useVcs((s) => s.roots);
  const kinds = useVcs((s) => s.kinds);
  const incomingVersion = useSvnPanelRefresh((s) => s.incomingVersion);
  const svnRoots = useMemo(() => roots.filter((r) => kinds[r] === "subversion"), [roots, kinds]);
  const rootsKey = svnRoots.join("\0");
  const [tick, setTick] = useState(0);
  const fetchKey = svnRoots.length ? `${rootsKey}::${tick}::${incomingVersion}` : "";
  const [state, setState] = useState<{ key: string; data: SvnIncomingRevisions | null; error: string | null }>(() =>
    remembered.key === fetchKey
      ? { key: fetchKey, data: remembered.data, error: null }
      : { key: "", data: null, error: null },
  );
  const byUser = useRef(false);
  // The revisions remembered for this key need no read.
  const cached = useRef(state.key);
  const loading = !!fetchKey && state.key !== fetchKey;
  // Another project's revisions never show while this one's load.
  const data = state.key.startsWith(`${rootsKey}::`) ? state.data : null;

  useEffect(() => {
    if (!fetchKey || cached.current === fetchKey) return;
    let alive = true;
    const request = nextRequestId();
    // Opening the tab, or an update, reads without asking for a login; Refresh may ask.
    const quiet = !byUser.current;
    byUser.current = false;
    void call(commands.svnIncomingRevisions(request, quiet))
      .then((res) => {
        if (!alive) return;
        Object.assign(remembered, { key: fetchKey, data: res });
        setState({ key: fetchKey, data: res, error: null });
      })
      .catch((e) => alive && setState({ key: fetchKey, data: null, error: errorMessage(e) }))
      .finally(() => {
        alive = false;
      });
    return () => {
      if (alive) void commands.cancelRequest(request).catch(() => undefined);
      alive = false;
    };
  }, [fetchKey]);
  const refresh = useCallback(() => {
    byUser.current = true;
    setTick((t) => t + 1);
  }, []);

  const [groupBy, setGroupByState] = useState<IncomingGroupBy>(remembered.groupBy);
  const [filterBy, setFilterByState] = useState<"none" | "user">(remembered.filterBy);
  const [users, setUsersState] = useState<ReadonlySet<string>>(remembered.users);
  const [details, setDetailsState] = useState(remembered.details);
  const setGroupBy = (v: IncomingGroupBy) => setGroupByState((remembered.groupBy = v));
  const setFilterBy = (v: "none" | "user") => setFilterByState((remembered.filterBy = v));
  const setUsers = (v: ReadonlySet<string>) => setUsersState((remembered.users = v));
  const toggleDetails = () => setDetailsState((remembered.details = !remembered.details));
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string> | null>(null);
  const [userLead, setUserLead] = useState(0);

  const revisions = useMemo(() => data?.revisions ?? [], [data]);
  const authors = useMemo(() => [...new Set(revisions.map((r) => r.author))].sort(), [revisions]);
  // A user whose revisions are all gone no longer filters (the list can no longer unselect them).
  const activeUsers = useMemo(() => new Set(authors.filter((a) => users.has(a))), [authors, users]);
  const shown = useMemo(
    () => (filterBy === "user" && activeUsers.size ? revisions.filter((r) => activeUsers.has(r.author)) : revisions),
    [revisions, filterBy, activeUsers],
  );
  const nodes = useMemo(() => incomingTree(shown, groupBy, undefined, locale), [shown, groupBy, locale]);
  const groupKeys = useMemo(() => nodes.map((n) => n.key), [nodes]);
  // IntelliJ's tree shows every group open.
  const open = useMemo(() => expanded ?? new Set(groupKeys), [expanded, groupKeys]);
  const chosenOf = (keys: ReadonlySet<string>) =>
    shown.filter((r) => keys.has(revisionKey(r))).sort((a, b) => b.revision - a.revision);
  const chosen = useMemo(
    () => shown.filter((r) => selected.has(revisionKey(r))).sort((a, b) => b.revision - a.revision),
    [shown, selected],
  );
  const changes = useMemo<ChangeRow[]>(
    () =>
      chosen.flatMap((revision) =>
        revisionChanges(revision).map(({ path, before }) => ({
          key: `${revisionKey(revision)}:${path.path}`,
          revision,
          path,
          before,
        })),
      ),
    [chosen],
  );
  // The first file of the revisions chosen is the current one, as IntelliJ's changes pane selects it.
  const [changeAt, setChangeAt] = useState<{ of: readonly ChangeRow[]; index: number }>({ of: [], index: 0 });
  const changeIndex = changeAt.of === changes ? changeAt.index : 0;
  const setChangeIndex = (index: number) => setChangeAt({ of: changes, index });

  const copyRevisions = (revs: readonly SvnIncomingRevision[]) => {
    if (revs.length) void writeClipboardText(revs.map((r) => String(r.revision)).join(", "));
  };
  const updateProject = () => void executeAction("vcs.update");
  const menu = (e: { clientX: number; clientY: number }, keys: ReadonlySet<string>) => {
    const revs = chosenOf(keys);
    showContextMenu({ x: e.clientX, y: e.clientY }, [
      { label: "Refresh", icon: "refresh", run: refresh },
      { label: "Show Details", checked: details, run: toggleDetails },
      { label: "Update Project", icon: "git-pull", run: updateProject },
      { label: "Copy Revision Number", icon: "copy", disabled: !revs.length, run: () => copyRevisions(revs) },
    ]);
  };

  if (!svnRoots.length) {
    return (
      <div className={styles.empty}>
        <T>No Subversion working copies detected in the project</T>
      </div>
    );
  }

  const errors =
    state.key === fetchKey
      ? [
          ...(state.error ? [{ key: "", message: state.error }] : []),
          ...(data?.errors ?? []).map((e) => ({ key: e.root, message: `${repoName(e.root)}: ${e.message}` })),
        ]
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
              onClick={toggleDetails}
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
              onClick={() => copyRevisions(chosen)}
            />
          </div>
          {errors.map((e) => (
            <div key={e.key} className={commonStyles.error} role="alert">
              {e.message}
            </div>
          ))}
          <div className={styles.revisionsArea}>
            {filterBy === "user" && (
              <List<string>
                className={styles.userFilter}
                aria-label={tx("User")}
                items={authors}
                getKey={(author) => `user:${author}`}
                activeIndex={userLead}
                isSelected={(author) => activeUsers.has(author)}
                onSelect={(index, e) => {
                  setUserLead(index);
                  const author = authors[index];
                  if (author === undefined) return;
                  const next = rowSelectionMode(e) === "toggle" ? new Set(activeUsers) : new Set<string>();
                  if (next.has(author)) next.delete(author);
                  else next.add(author);
                  setUsers(next);
                }}
                renderItem={(author) => <span className={styles.userRow}>{author || tx("<no author>")}</span>}
              />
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
                onContextMenu={(_node, sel, e) => {
                  setSelected(sel);
                  menu(e, sel);
                }}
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
                    {[tx`Revision ${r.revision}`, r.author, formatTime(r.timeMs), repoName(r.root)]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                  <pre className={styles.detailsMessage}>{r.message.trim() || tx("<no comment>")}</pre>
                </div>
              ))}
            </div>
          )}
          <div
            className={styles.changeList}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d") {
                e.preventDefault();
                showIncomingDiff(changes, changeIndex);
              }
            }}
            onDoubleClick={() => showIncomingDiff(changes, changeIndex)}
          >
            <List<ChangeRow>
              aria-label={tx("Changed files")}
              items={changes}
              getKey={(c) => c.key}
              activeIndex={changeIndex}
              onActiveChange={setChangeIndex}
              onActivate={(_c, index, e) => {
                if (e.type === "keydown") showIncomingDiff(changes, index);
              }}
              onContextMenu={(_c, index, e) => {
                setChangeIndex(index);
                showContextMenu({ x: e.clientX, y: e.clientY }, [
                  { label: "Show Diff", icon: "diff", run: () => showIncomingDiff(changes, index) },
                ]);
              }}
              renderItem={(c) => (
                <span
                  className={styles.changeRow}
                  title={c.before && c.before !== c.path.path ? `${c.path.path} ← ${c.before}` : c.path.path}
                >
                  <span className={ACTION_CLASS[c.path.action] ?? styles.modified}>{c.path.action}</span>
                  <span className={styles.changePath}>{c.path.path}</span>
                </span>
              )}
            />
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
      {r.author && <span className={styles.revisionAuthor}>{r.author}</span>}
      <span className={styles.revisionDate}>
        {r.author ? ", " : ""}
        {formatTime(r.timeMs)}
      </span>
    </span>
  );
}
