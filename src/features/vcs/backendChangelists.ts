/**
 * Keeps the Commit window's changelists and those a working copy keeps itself (`svn
 * changelist`) the same, for the changed files of such a root. The UI and its state stay the
 * IDE's (`changelists.ts`); this only reconciles the two after each status refresh and each
 * edit of the lists:
 *
 * - a membership that changed in the working copy since the last look (a list made in a
 *   terminal or another client) wins and is shown;
 * - otherwise the IDE's list is written to the working copy: a move, a renamed list (its files
 *   move to the new name), a deleted list (its files go where the IDE put them).
 *
 * The IDE's default list is "in no list" there. Unversioned files, folders, unchanged files
 * and empty lists are the IDE's alone, as are all files of Git repositories.
 */
import type { BackendChangelist, Changelist, ChangelistState, FileStatus } from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { DEFAULT_LIST_ID, listOf, useChangelists } from "./changelists";
import { groupOf } from "./changes";
import { relTo, rootOf, stripSlash } from "./model";
import { errorMessage } from "./ops";
import { useVcs } from "./store";

/** Project-relative path → the list's name in the working copy; absent = in no list. */
export type Membership = ReadonlyMap<string, string>;

export interface Reconciled {
  /** The IDE state with the working copy's own changes laid over it. */
  state: ChangelistState;
  /** Files to move in the working copy, by target list name (`null`: out of every list). */
  moves: { name: string | null; rels: string[] }[];
}

/** The working copy's list name for `rel` as the IDE has it: `null` for the default list. */
function desired(state: ChangelistState, rel: string): string | null {
  const id = listOf(state, rel);
  return id === DEFAULT_LIST_ID ? null : (state.lists.find((l) => l.id === id)?.name ?? null);
}

/**
 * One reconciliation. `candidates` are the changed, versioned files of the working copies;
 * `actual` is what the working copies say now, `previous` what they said last time (`null`
 * before the first look), and `seen` the candidates of last time.
 */
export function reconcile(
  state: ChangelistState,
  candidates: readonly string[],
  actual: Membership,
  previous: Membership | null,
  seen: ReadonlySet<string>,
): Reconciled {
  let lists = state.lists;
  const files = { ...state.files };
  let dirty = false;
  const listId = (name: string): string => {
    // Never the default list, which is "in no list" there, even when an svn list has its name.
    const known = lists.find((l) => l.name === name && l.id !== DEFAULT_LIST_ID);
    if (known) return known.id;
    const list: Changelist = { id: `backend:${name}`, name, comment: "" };
    lists = [...lists, list];
    dirty = true;
    return list.id;
  };
  const assign = (rel: string, id: string) => {
    if (files[rel] !== id) {
      files[rel] = id;
      dirty = true;
    }
  };
  const moves = new Map<string | null, string[]>();
  const hasDefault = state.lists.some((l) => l.id === DEFAULT_LIST_ID);
  for (const rel of candidates) {
    const now = actual.get(rel) ?? null;
    const before = previous && seen.has(rel) ? (previous.get(rel) ?? null) : undefined;
    // Changed in the working copy since the last look, or a file new here that is in a list there.
    const theirs = before === undefined ? now !== null || previous === null : before !== now;
    if (theirs) {
      if (now !== null) assign(rel, listId(now));
      else if (desired({ ...state, lists, files }, rel) !== null && hasDefault) assign(rel, DEFAULT_LIST_ID);
      continue;
    }
    const wanted = desired({ ...state, lists, files }, rel);
    if (wanted !== now) moves.set(wanted, [...(moves.get(wanted) ?? []), rel]);
  }
  return {
    state: dirty ? { ...state, lists, files } : state,
    moves: [...moves].map(([name, rels]) => ({ name, rels })),
  };
}

/**
 * Whether a root's lists are reconciled here. Git's lists are the IDE's alone; a Perforce
 * workspace's are its pending changelists, which the Commit window shows as they are
 * (`perforceRoot` in `changelists.ts`).
 */
function reconciled(kind: string | undefined): boolean {
  return !!kind && kind !== "git" && kind !== "perforce";
}

/** The changed files a working copy can put in a list: versioned, not folders' own rows. */
export function listable(
  status: readonly FileStatus[],
  kinds: Readonly<Record<string, string>>,
  roots: readonly string[],
) {
  return status.filter((f) => {
    if (f.dir || f.path.endsWith("/")) return false;
    const root = rootOf(f.path, roots);
    const group = groupOf(f);
    return !!root && reconciled(kinds[root]) && (group === "changes" || group === "conflicts");
  });
}

/** Starts reconciling; returns the disposer. */
export function installBackendChangelists(): () => void {
  let previous: Membership | null = null;
  let seen: ReadonlySet<string> = new Set();
  // Moved without an error but not in the list after (svn keeps no folders in lists): the
  // IDE's alone from then on, like unversioned files, instead of bouncing back.
  let refused = new Set<string>();
  let running = false;
  let again = false;
  let disposed = false;

  const run = async () => {
    const { status, root, roots, kinds, statusLoaded } = useVcs.getState();
    const backendRoots = roots.filter((r) => reconciled(kinds[r]));
    if (!root || !statusLoaded || !backendRoots.length || !useChangelists.getState().loaded || !isTauri()) {
      previous = null;
      seen = new Set();
      return;
    }
    const fetched = await Promise.all(
      backendRoots.map(async (r) => ({ root: r, lists: (await call(commands.vcsBackendChangelists(r))) ?? [] })),
    );
    if (disposed || useVcs.getState().root !== root) return;
    const actual = new Map<string, string>();
    const ids = new Map<string, Map<string, string>>();
    for (const { root: r, lists } of fetched) {
      ids.set(r, new Map(lists.map((l: BackendChangelist) => [l.name, l.id])));
      for (const list of lists) for (const file of list.files) actual.set(relTo(root, stripSlash(file)), list.name);
    }
    const changed = listable(status, kinds, roots);
    refused = new Set(changed.map((f) => relTo(root, stripSlash(f.path))).filter((rel) => refused.has(rel)));
    const files = changed.filter((f) => !refused.has(relTo(root, stripSlash(f.path))));
    const candidates = files.map((f) => relTo(root, stripSlash(f.path)));
    const result = reconcile(useChangelists.getState().state, candidates, actual, previous, seen);
    if (result.state !== useChangelists.getState().state) useChangelists.setState({ state: result.state });
    const next = new Map(actual);
    const jobs: { root: string; name: string | null; paths: string[]; rels: string[] }[] = [];
    for (const { name, rels } of result.moves) {
      const byRoot = new Map<string, { paths: string[]; rels: string[] }>();
      for (const rel of rels) {
        const path = files[candidates.indexOf(rel)]!.path;
        const r = rootOf(path, roots);
        if (!r) continue;
        const job = byRoot.get(r) ?? { paths: [], rels: [] };
        job.paths.push(stripSlash(path));
        job.rels.push(rel);
        byRoot.set(r, job);
      }
      for (const [r, job] of byRoot) jobs.push({ root: r, name, ...job });
    }
    // One after another: each move takes its working copy's lock. A move that fails leaves its
    // files as the working copy has them, to try again; the others still go.
    const failures: string[] = [];
    const moved = new Set<(typeof jobs)[number]>();
    await jobs.reduce(async (done, job) => {
      await done;
      try {
        const id =
          job.name === null
            ? DEFAULT_LIST_ID
            : (ids.get(job.root)?.get(job.name) ??
              (await call(commands.vcsBackendChangelistCreate(job.root, job.name, ""))));
        await call(commands.vcsBackendChangelistMove(job.paths, id));
        moved.add(job);
        for (const rel of job.rels) {
          if (job.name === null) next.delete(rel);
          else next.set(rel, job.name);
        }
      } catch (error) {
        failures.push(errorMessage(error));
      }
    }, Promise.resolve());
    // What the moves into lists left out of them.
    const into = new Set(jobs.filter((j) => j.name !== null && next.get(j.rels[0]!) === j.name).map((j) => j.root));
    if (into.size) {
      const after = new Map<string, string>();
      const read = await Promise.all(
        [...into].map(async (r) => {
          for (const list of (await call(commands.vcsBackendChangelists(r))) ?? [])
            for (const file of list.files) after.set(relTo(root, stripSlash(file)), list.name);
        }),
      ).then(
        () => true,
        () => false,
      );
      for (const job of jobs) {
        // Not read again: nothing is known to be refused. A move that failed is tried again,
        // not taken as refused because another move in its working copy went through.
        if (!read || !into.has(job.root) || job.name === null || !moved.has(job)) continue;
        for (const rel of job.rels) {
          if (after.get(rel) === job.name) continue;
          refused.add(rel);
          next.delete(rel);
        }
      }
    }
    // Another project opened meanwhile: its own look starts afresh.
    if (disposed || useVcs.getState().root !== root) return;
    previous = next;
    seen = new Set(candidates);
    report(failures);
  };

  /** Says once why the working copy's lists could not follow the IDE's (not on every retry). */
  let reported = "";
  const report = (failures: string[]) => {
    const text = failures.join("\n");
    if (text && text !== reported)
      notifications().notify({
        group: "vcs",
        level: "warning",
        title: tx("Changelists could not be written to the working copy"),
        body: text,
      });
    reported = text;
  };

  const schedule = () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    void run()
      .catch(() => undefined)
      .finally(() => {
        running = false;
        if (again && !disposed) {
          again = false;
          schedule();
        }
      });
  };

  const offVcs = useVcs.subscribe((s, p) => {
    if (s.root !== p.root) {
      previous = null;
      seen = new Set();
      refused = new Set();
    }
    if (s.status !== p.status || s.kinds !== p.kinds || s.root !== p.root) schedule();
  });
  const offLists = useChangelists.subscribe((s, p) => {
    if (s.state !== p.state || s.loaded !== p.loaded) schedule();
  });
  schedule();
  return () => {
    disposed = true;
    offVcs();
    offLists();
  };
}
