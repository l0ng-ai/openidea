/**
 * Change lists: the default "Changes" list plus user lists in the Commit tool
 * window. Every changed file belongs to exactly one list (new changes go to the
 * active one); the state is persisted per project in `.openidea/changelists.json`.
 */
import { create } from "zustand";
import type {
  BackendChangelist,
  Changelist,
  ChangelistState,
  CommitApplySource,
  FileStatus,
  PendingCommitApply,
} from "@/bindings";
import { call, commands, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications, setLocalChanges, type LocalChangelist } from "@/workbench/contributions";
import type { CheckState } from "./changes";
import { checkOf, groupOf } from "./changes";
import { effectiveKind, relTo, stripSlash } from "./model";
import { localChangesMayBeAside, refreshNow, useVcs } from "./store";

export const DEFAULT_LIST_ID = "default";
export const DEFAULT_LIST_NAME = "Changes";

export function initialChangelists(): ChangelistState {
  return { lists: [{ id: DEFAULT_LIST_ID, name: DEFAULT_LIST_NAME, comment: "" }], active: DEFAULT_LIST_ID, files: {} };
}

/** The list a (project-relative) file belongs to. */
export function listOf(state: ChangelistState, rel: string): string {
  const id = state.files?.[rel];
  return id && state.lists.some((l) => l.id === id) ? id : state.active;
}

export function activeList(state: ChangelistState): Changelist {
  return state.lists.find((l) => l.id === state.active) ?? state.lists[0]!;
}

/**
 * Pins files that just became changed to the active list and forgets files that
 * are no longer changed, except the ones `keepGone` names: their changes are only out of
 * sight and keep their lists for when they come back.
 * Returns null when nothing changed.
 */
export function syncAssignments(
  state: ChangelistState,
  changed: readonly string[],
  keepGone: (rel: string) => boolean = () => false,
): ChangelistState | null {
  const live = new Set(changed);
  const files: Record<string, string> = {};
  let dirty = false;
  for (const [rel, id] of Object.entries(state.files ?? {})) {
    if ((live.has(rel) || keepGone(rel)) && state.lists.some((l) => l.id === id)) files[rel] = id;
    else dirty = true;
  }
  for (const rel of changed) {
    if (!(rel in files)) {
      files[rel] = state.active;
      dirty = true;
    }
  }
  return dirty ? { ...state, files } : null;
}

export function validateListName(state: ChangelistState, name: string, exceptId?: string): string | null {
  const n = name.trim();
  if (!n) return "Name must not be empty";
  // A server's lists are told apart by id (a Perforce number): two may share a name.
  if (perforceRoot()) return null;
  if (state.lists.some((l) => l.id !== exceptId && l.name.toLowerCase() === n.toLowerCase()))
    return `A changelist named '${n}' already exists`;
  return null;
}

function newId(state: ChangelistState): string {
  let id: string;
  do id = `cl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  while (state.lists.some((l) => l.id === id));
  return id;
}

export function addList(
  state: ChangelistState,
  name: string,
  opts: { comment?: string; makeActive?: boolean } = {},
): { state: ChangelistState; id: string } {
  const id = newId(state);
  const list: Changelist = { id, name: name.trim(), comment: opts.comment ?? "" };
  return { id, state: { ...state, lists: [...state.lists, list], active: opts.makeActive ? id : state.active } };
}

export function editList(state: ChangelistState, id: string, name: string, comment: string): ChangelistState {
  return { ...state, lists: state.lists.map((l) => (l.id === id ? { ...l, name: name.trim(), comment } : l)) };
}

export function setActiveList(state: ChangelistState, id: string): ChangelistState {
  return state.lists.some((l) => l.id === id) ? { ...state, active: id } : state;
}

/** Deletes a list (never the active one); its files move to the active list. */
export function removeList(state: ChangelistState, id: string): ChangelistState {
  if (id === state.active || !state.lists.some((l) => l.id === id)) return state;
  const files = Object.fromEntries(
    Object.entries(state.files ?? {}).map(([rel, l]) => [rel, l === id ? state.active : l]),
  );
  return { ...state, lists: state.lists.filter((l) => l.id !== id), files };
}

export function moveFiles(state: ChangelistState, rels: readonly string[], id: string): ChangelistState {
  if (!state.lists.some((l) => l.id === id)) return state;
  const files = { ...state.files };
  for (const rel of rels) files[rel] = id;
  return { ...state, files };
}

/** Moves `rels` to the list named `name` (any case), adding that list when there is none. */
export function moveFilesToNamedList(state: ChangelistState, rels: readonly string[], name: string): ChangelistState {
  const existing = state.lists.find((list) => list.name.toLowerCase() === name.trim().toLowerCase());
  if (existing) return moveFiles(state, rels, existing.id);
  const created = addList(state, name);
  return moveFiles(created.state, rels, created.id);
}

export function appliedCommitList(state: ChangelistState, source: CommitApplySource): Changelist | undefined {
  return state.lists.find(
    (list) =>
      list.appliedCommit?.repo === source.repo &&
      list.appliedCommit.kind === source.kind &&
      list.appliedCommit.commit === source.commit &&
      list.appliedCommit.base === source.base,
  );
}

/** Only the paths in Git's stopped index are assigned to the generated list. */
export function addAppliedCommitList(
  state: ChangelistState,
  root: string,
  status: readonly FileStatus[],
  pending: PendingCommitApply,
  message: string,
): ChangelistState {
  if (appliedCommitList(state, pending.source)) return state;
  const paths = pending.paths.map((path) => relTo(root, path));
  const live = new Set(changedRels(status, root));
  if (!paths.some((path) => live.has(path))) return state;
  const subject = message.split("\n", 1)[0]!.trim().replace(/ {2,}/g, " ");
  if (!subject) return state;
  let name = subject;
  for (let n = 1; validateListName(state, name); n++) name = `${subject}-${n}`;
  const id = newId(state);
  const list: Changelist = { id, name, comment: message, appliedCommit: pending.source };
  return moveFiles({ ...state, lists: [...state.lists, list] }, paths, id);
}

/**
 * Like IDEA, only the active list's changes are included in a commit by default:
 * files of other lists without an explicit checkbox state start excluded.
 */
export function withListDefaults(
  status: readonly FileStatus[],
  root: string,
  state: ChangelistState,
  checks: ReadonlyMap<string, CheckState>,
): Map<string, CheckState> {
  const out = new Map(checks);
  if (state.lists.length < 2) return out;
  for (const f of status) {
    if (out.has(f.path) || groupOf(f) !== "changes") continue;
    if (listOf(state, relTo(root, stripSlash(f.path))) !== state.active) out.set(f.path, "none");
  }
  return out;
}

/**
 * Whether the Commit Changes dialog shows `f` with list `id` chosen: that list's changes, and the
 * files outside any list (unversioned), as IDEA's dialog (MultipleLocalChangeListsBrowser) does.
 */
export function inDialogList(f: FileStatus, root: string, state: ChangelistState, id: string): boolean {
  return groupOf(f) !== "changes" || listOf(state, relTo(root, stripSlash(f.path))) === id;
}

/**
 * The inclusion in the Commit Changes dialog with list `id` chosen: its changes follow their
 * checkboxes (included by default), the other lists' changes are left out whatever theirs say.
 */
export function dialogListChecks(
  status: readonly FileStatus[],
  root: string,
  state: ChangelistState,
  checks: ReadonlyMap<string, CheckState>,
  id: string,
): Map<string, CheckState> {
  const out = new Map(checks);
  for (const f of status) if (!inDialogList(f, root, state, id)) out.set(f.path, "none");
  return out;
}

/** The inclusion with `dialogList` chosen in the Commit Changes dialog, or without the dialog (null). */
export function effectiveListChecks(
  status: readonly FileStatus[],
  root: string,
  state: ChangelistState,
  checks: ReadonlyMap<string, CheckState>,
  dialogList: string | null,
): Map<string, CheckState> {
  return dialogList
    ? dialogListChecks(status, root, state, checks, dialogList)
    : withListDefaults(status, root, state, checks);
}

/** Checkbox states that include exactly the changes of list `id`. */
export function checksForList(
  status: readonly FileStatus[],
  root: string,
  state: ChangelistState,
  id: string,
): Map<string, CheckState> {
  const out = new Map<string, CheckState>();
  for (const f of status) {
    if (groupOf(f) !== "changes") continue;
    out.set(f.path, listOf(state, relTo(root, stripSlash(f.path))) === id ? "all" : "none");
  }
  return out;
}

/** The first included tracked change supplies the message context. */
export function changelistForCommit(
  status: readonly FileStatus[],
  root: string,
  state: ChangelistState,
  overrides: ReadonlyMap<string, CheckState>,
  includeByDefault: boolean,
): string {
  if (state.lists.length < 2) return state.active;
  const checks = withListDefaults(status, root, state, overrides);
  const first = status.find((file) => {
    if (groupOf(file) !== "changes") return false;
    const check = checkOf(file, checks, includeByDefault);
    return check !== "none" && (check !== "staged" || file.staged !== null);
  });
  return first ? listOf(state, relTo(root, stripSlash(first.path))) : state.active;
}

// ---------------------------------------------------------------------------
// Store (loaded per project, saved on change)

interface ChangelistStore {
  state: ChangelistState;
  loaded: boolean;
  root: string | null;
}

export const useChangelists = create<ChangelistStore>(() => ({
  state: initialChangelists(),
  loaded: false,
  root: null,
}));

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saving = Promise.resolve();

/** Waits for the on-disk assignments used by automatic Shelf saves. */
export function flushChangelists(): Promise<void> {
  if (saveTimer === undefined) return saving;
  clearTimeout(saveTimer);
  saveTimer = undefined;
  const { loaded, state } = useChangelists.getState();
  const root = useProject.getState().project?.root;
  if (loaded && root && isTauri()) {
    saving = saving
      .then(async () => {
        if (root === useProject.getState().project?.root) await call(commands.vcsChangelistsSave(state));
      })
      .catch(() => undefined);
  }
  return saving;
}

// ---------------------------------------------------------------------------
// Lists a version control system keeps itself (Perforce's pending changelists):
// the server holds them, so they are read from it after every status change and
// an edit made in the UI is sent to it instead of being saved in the project.

/**
 * The selected repository's root when it is a Perforce workspace: its lists are the server's.
 * (A Subversion working copy keeps the IDE's lists, reconciled by `backendChangelists.ts`.)
 */
export function perforceRoot(): string | null {
  const s = useVcs.getState();
  const root = s.repo ?? s.roots[0];
  return root && s.kinds[root] === "perforce" ? root : null;
}

/** Ids the UI gave lists it created → the ids the server gave them, until the lists are read again. */
const createdIds = new Map<string, string>();

/** The changelist number behind a list id (0 = the default changelist). */
export function perforceChange(id: string): number {
  if (id === DEFAULT_LIST_ID) return 0;
  const number = Number(createdIds.get(id) ?? id);
  return Number.isInteger(number) ? number : 0;
}

/** The server's lists as the lists of the Commit window; `active` is kept when it still exists. */
export function backendState(lists: readonly BackendChangelist[], root: string, active: string): ChangelistState {
  const files: Record<string, string> = {};
  for (const list of lists) for (const file of list.files) files[relTo(root, stripSlash(file))] = list.id;
  const shown = lists.map(({ id, name, comment }) => ({ id, name, comment }));
  if (!shown.some((l) => l.id === DEFAULT_LIST_ID))
    shown.unshift({ id: DEFAULT_LIST_ID, name: "Default", comment: "" });
  return { lists: shown, files, active: shown.some((l) => l.id === active) ? active : DEFAULT_LIST_ID };
}

let backendLoad = 0;
/** Edits queued or being sent: the lists are read again once the last one is done. */
let backendEdits = 0;
let backendQueue: Promise<void> = Promise.resolve();

async function loadBackendChangelists(root: string): Promise<void> {
  if (backendEdits) return;
  const token = ++backendLoad;
  try {
    const lists = await call(commands.vcsBackendChangelists(root));
    if (!lists || token !== backendLoad || backendEdits || perforceRoot() !== root) return;
    const { active } = useChangelists.getState().state;
    useChangelists.setState({
      state: backendState(lists, useVcs.getState().root ?? root, createdIds.get(active) ?? active),
      loaded: true,
    });
    createdIds.clear();
  } catch (e) {
    if (token === backendLoad) notifyBackend("Cannot read the changelists", e);
  }
}

function notifyBackend(title: string, e: unknown) {
  notifications().notify({ group: "vcs", level: "error", title, body: e instanceof Error ? e.message : String(e) });
}

/** Sends the difference between two list states to the server, one command at a time. */
async function applyBackend(root: string, cur: ChangelistState, next: ChangelistState): Promise<void> {
  const projectRoot = useVcs.getState().root ?? root;
  const abs = (rel: string) => (rel.startsWith("/") ? rel : `${projectRoot}/${rel}`);
  const server = (id: string) => createdIds.get(id) ?? id;
  for (const list of next.lists) {
    if (cur.lists.some((l) => l.id === list.id)) continue;
    // oxlint-disable-next-line no-await-in-loop -- one command at a time: each changes the same working copy
    createdIds.set(list.id, await call(commands.vcsBackendChangelistCreate(root, list.name, list.comment ?? "")));
  }
  for (const list of next.lists) {
    const before = cur.lists.find((l) => l.id === list.id);
    if (!before || list.id === DEFAULT_LIST_ID) continue;
    if (before.name !== list.name || before.comment !== list.comment)
      // oxlint-disable-next-line no-await-in-loop -- one command at a time: each changes the same working copy
      await call(commands.vcsBackendChangelistEdit(root, server(list.id), list.name, list.comment ?? ""));
  }
  const moves = new Map<string, string[]>();
  for (const [rel, id] of Object.entries(next.files ?? {})) {
    const from = cur.files?.[rel];
    if (from === undefined || from === id) continue;
    moves.set(server(id), [...(moves.get(server(id)) ?? []), abs(rel)]);
  }
  // oxlint-disable-next-line no-await-in-loop -- files must reach their lists before an emptied list is deleted
  for (const [target, paths] of moves) await call(commands.vcsBackendChangelistMove(paths, target));
  for (const list of cur.lists) {
    if (list.id !== DEFAULT_LIST_ID && !next.lists.some((l) => l.id === list.id))
      // oxlint-disable-next-line no-await-in-loop -- one command at a time: each changes the same working copy
      await call(commands.vcsBackendChangelistDelete(root, server(list.id)));
  }
}

/**
 * Shows `next` at once and queues sending it: edits reach the server in the order they were made,
 * so a list created by one is not created again by the next. The server's lists are read back
 * once the queue is empty.
 */
function queueBackend(root: string, cur: ChangelistState, next: ChangelistState) {
  useChangelists.setState({ state: next });
  backendEdits++;
  backendQueue = backendQueue.then(async () => {
    try {
      await applyBackend(root, cur, next);
    } catch (e) {
      notifyBackend("The changelist was not updated", e);
    }
    if (--backendEdits) return;
    await loadBackendChangelists(root);
    void refreshNow();
  });
}

export function updateChangelists(fn: (s: ChangelistState) => ChangelistState) {
  const cur = useChangelists.getState().state;
  const next = fn(cur);
  if (next === cur) return;
  const backend = perforceRoot();
  if (backend) {
    queueBackend(backend, cur, next);
    return;
  }
  useChangelists.setState({ state: next });
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void flushChangelists(), 250);
}

/** Project-relative paths of the changed files that belong to change lists. */
export function changedRels(status: readonly FileStatus[], root: string): string[] {
  return status
    .filter((f) => {
      const group = groupOf(f);
      return group === "changes" || group === "conflicts";
    })
    .map((f) => relTo(root, stripSlash(f.path)));
}

/** The lists with their files, for the `useLocalChanges` service (conflicted files stay in their list). */
export function localChangelists(
  status: readonly FileStatus[],
  root: string,
  state: ChangelistState,
): LocalChangelist[] {
  const lists = state.lists.map((l): LocalChangelist => ({
    id: l.id,
    name: l.name,
    active: l.id === state.active,
    files: [],
  }));
  const byId = new Map(lists.map((l) => [l.id, l]));
  for (const f of status) {
    const group = groupOf(f);
    if (group !== "changes" && group !== "conflicts") continue;
    const path = stripSlash(f.path);
    const list = byId.get(listOf(state, relTo(root, path))) ?? lists[0];
    list?.files.push(effectiveKind(f) === "deleted" ? { path, deleted: true } : { path });
  }
  return lists;
}

export function relOf(path: string): string {
  return relTo(useVcs.getState().root ?? "", stripSlash(path));
}

export function installChangelists(): () => void {
  let loadedFor: string | null = null;
  let loadRequest = 0;
  const sync = () => {
    const { status, root, available, statusLoaded, rootsSettled, unavailableRoots, operations, heads } =
      useVcs.getState();
    if (!available || !root || !statusLoaded) return;
    const backend = perforceRoot();
    if (backend) {
      void loadBackendChangelists(backend);
      return;
    }
    if (!useChangelists.getState().loaded) return;
    const { state } = useChangelists.getState();
    // Local changes put aside by a merge, rebase or update; and those of a repository that is not
    // found yet after the project opened, or is away.
    const keepAll = !rootsSettled || localChangesMayBeAside();
    const keepGone = (rel: string) => keepAll || unavailableRoots.some((r) => `${root}/${rel}`.startsWith(`${r}/`));
    const next = syncAssignments(state, changedRels(status, root), keepGone) ?? state;
    const used = new Set(Object.values(next.files ?? {}));
    const lists = next.lists.filter(
      (list) =>
        !list.appliedCommit ||
        list.id === next.active ||
        used.has(list.id) ||
        !heads[list.appliedCommit.repo] ||
        operations[list.appliedCommit.repo] === (list.appliedCommit.kind ?? "cherry-pick"),
    );
    updateChangelists(() => (lists.length === next.lists.length ? next : { ...next, lists }));
  };
  const load = () => {
    const root = useProject.getState().project?.root ?? null;
    if (root === loadedFor) return;
    loadedFor = root;
    const request = ++loadRequest;
    clearTimeout(saveTimer);
    saveTimer = undefined;
    useChangelists.setState({ state: initialChangelists(), loaded: false, root });
    if (!root || !isTauri()) return;
    void call(commands.vcsChangelistsLoad())
      .then((state) => {
        if (loadRequest !== request) return;
        useChangelists.setState({ state, loaded: true });
        sync();
      })
      .catch(() => {
        if (loadRequest === request) useChangelists.setState({ loaded: true });
      });
  };
  load();
  const offProject = useProject.subscribe((s, p) => {
    if (s.project !== p.project) load();
  });
  const offVcs = useVcs.subscribe((s, p) => {
    if (s.status !== p.status || s.kinds !== p.kinds || s.repo !== p.repo) sync();
  });
  let clearPublished: (() => void) | null = null;
  const publish = () => {
    const { status, root, available } = useVcs.getState();
    if (!available || !root) {
      clearPublished?.();
      clearPublished = null;
      return;
    }
    clearPublished = setLocalChanges("vcs", localChangelists(status, root, useChangelists.getState().state));
  };
  publish();
  const offPublishVcs = useVcs.subscribe((s, p) => {
    if (s.status !== p.status || s.root !== p.root || s.available !== p.available) publish();
  });
  const offPublishLists = useChangelists.subscribe((s, p) => {
    if (s.state !== p.state) publish();
  });
  return () => {
    loadRequest++;
    offProject();
    offVcs();
    offPublishVcs();
    offPublishLists();
    clearPublished?.();
    clearTimeout(saveTimer);
    saveTimer = undefined;
  };
}
