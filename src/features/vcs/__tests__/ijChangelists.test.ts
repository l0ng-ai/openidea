/**
 * Follows IntelliJ's svn4idea `SvnConcurrentChangeListManagerTest`: the Commit window's lists
 * edited while a status refresh runs. Here that refresh is one whose svn memberships are older
 * than the IDE's edit (`actual` and `previous` both from before it): the IDE's latest edit must
 * survive, be written to svn, and stay once svn has it. The edits go through the Commit
 * window's own functions (`changelists.ts`); svn's side of the writes is tested in
 * crates/ide-svn/tests/ij_changelists.rs and working_copy.rs.
 */
import { describe, expect, it } from "vitest";
import type { ChangelistState } from "@/bindings";
import { type Membership, type Reconciled, reconcile } from "../backendChangelists";
import {
  addList,
  DEFAULT_LIST_ID,
  editList,
  initialChangelists,
  listOf,
  moveFiles,
  removeList,
  setActiveList,
  syncAssignments,
} from "../changelists";

/** What svn has after the moves of a reconciliation are written. */
function written(actual: Membership, moves: Reconciled["moves"]): Membership {
  const next = new Map(actual);
  for (const { name, rels } of moves) {
    for (const rel of rels) {
      if (name === null) next.delete(rel);
      else next.set(rel, name);
    }
  }
  return next;
}

/** Lists by name with their files, as the Commit window shows them. */
function shown(state: ChangelistState, files: readonly string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const list of state.lists) out[list.name] = [];
  for (const rel of files) out[state.lists.find((l) => l.id === listOf(state, rel))!.name]!.push(rel);
  return out;
}

/**
 * IDE and svn in step: `files` changed, the IDE's lists (by name) holding the given ones and
 * the rest in the default list, svn the same (the default list is in no svn list).
 */
function inStep(files: readonly string[], lists: Record<string, readonly string[]>) {
  let state = syncAssignments(initialChangelists(), files)!;
  const ids: Record<string, string> = {};
  for (const [name, rels] of Object.entries(lists)) {
    const added = addList(state, name);
    ids[name] = added.id;
    state = moveFiles(added.state, rels, added.id);
  }
  const svn = new Map(Object.entries(lists).flatMap(([name, rels]) => rels.map((rel) => [rel, name] as const)));
  // The last look saw the same: nothing to do.
  const look = reconcile(state, files, svn, svn, new Set(files));
  expect(look.moves).toEqual([]);
  expect(look.state).toBe(state);
  return { state, ids, svn, seen: new Set(files) };
}

/**
 * The refresh older than the edit, then the next one after the writes: returns the first
 * reconciliation, and checks the second leaves the IDE's state as it is and writes nothing.
 */
function refreshAfter(edited: ChangelistState, files: readonly string[], stale: Membership, seen: ReadonlySet<string>) {
  const first = reconcile(edited, files, stale, stale, seen);
  const svn = written(stale, first.moves);
  const second = reconcile(first.state, files, svn, svn, seen);
  expect(second.moves).toEqual([]);
  expect(second.state).toBe(first.state);
  return { first, svn };
}

describe("lists edited while a refresh of an svn working copy runs", () => {
  it("renames a list: its files move to the new name in svn (testRenameList)", () => {
    const files = ["a.txt"];
    const { state, ids, svn, seen } = inStep(files, { test: ["a.txt"] });
    const edited = editList(state, ids.test!, "renamed", "");
    const { first, svn: after } = refreshAfter(edited, files, svn, seen);
    expect(first.moves).toEqual([{ name: "renamed", rels: ["a.txt"] }]);
    // The stale refresh brings back no list under the old name.
    expect(first.state).toBe(edited);
    expect(shown(first.state, files)).toEqual({ Changes: [], renamed: ["a.txt"] });
    expect(after).toEqual(new Map([["a.txt", "renamed"]]));
  });

  it("edits a list's comment: the comment stays, svn has nothing to write (testEditComment)", () => {
    const files = ["a.txt"];
    const { state, ids, svn, seen } = inStep(files, { test: ["a.txt"] });
    const intermediate = editList(state, ids.test!, "test", "first words");
    const edited = editList(intermediate, ids.test!, "test", "final words");
    const { first } = refreshAfter(edited, files, svn, seen);
    expect(first.moves).toEqual([]);
    expect(first.state.lists.find((l) => l.id === ids.test)?.comment).toBe("final words");
  });

  it("moves a file to another list (testMove)", () => {
    const files = ["a.txt"];
    const { state, svn, seen } = inStep(files, { test: ["a.txt"] });
    const target = addList(state, "target");
    const edited = moveFiles(target.state, ["a.txt"], target.id);
    const { first, svn: after } = refreshAfter(edited, files, svn, seen);
    expect(first.moves).toEqual([{ name: "target", rels: ["a.txt"] }]);
    expect(shown(first.state, files)).toEqual({ Changes: [], test: [], target: ["a.txt"] });
    expect(after.get("a.txt")).toBe("target");
  });

  it("makes another list active: no file moves, new changes go to it (testSetActive)", () => {
    const files = ["a.txt", "b.txt"];
    const { state, svn, seen } = inStep(files, { test: ["a.txt"] });
    const target = addList(state, "target");
    const edited = setActiveList(target.state, target.id);
    const { first } = refreshAfter(edited, files, svn, seen);
    expect(first.moves).toEqual([]);
    expect(first.state.active).toBe(target.id);
    expect(shown(first.state, files)).toEqual({ Changes: ["b.txt"], test: ["a.txt"], target: [] });
    // A file that becomes changed afterwards goes to the new active list, in svn too.
    const later = [...files, "c.txt"];
    const pinned = syncAssignments(first.state, later)!;
    expect(reconcile(pinned, later, svn, svn, seen).moves).toEqual([{ name: "target", rels: ["c.txt"] }]);
  });

  it("deletes a list: its files leave the svn list, which does not come back (testRemove)", () => {
    const files = ["a.txt", "b.txt"];
    const { state, ids, svn, seen } = inStep(files, { test: ["a.txt"] });
    const edited = removeList(state, ids.test!);
    const { first, svn: after } = refreshAfter(edited, files, svn, seen);
    expect(first.moves).toEqual([{ name: null, rels: ["a.txt"] }]);
    expect(first.state).toBe(edited);
    expect(first.state.lists.map((l) => l.name)).toEqual(["Changes"]);
    expect(shown(first.state, files)).toEqual({ Changes: ["a.txt", "b.txt"] });
    expect(after.size).toBe(0);
  });

  it("moves a file twice: only the last list is written (testDoubleMove)", () => {
    const files = ["a.txt"];
    const { state, svn, seen } = inStep(files, { test: ["a.txt"] });
    const target = addList(state, "target");
    const target2 = addList(target.state, "target2");
    const once = moveFiles(target2.state, ["a.txt"], target.id);
    const twice = moveFiles(once, ["a.txt"], target2.id);
    const { first } = refreshAfter(twice, files, svn, seen);
    expect(first.moves).toEqual([{ name: "target2", rels: ["a.txt"] }]);
    expect(shown(first.state, files)).toEqual({ Changes: [], test: [], target: [], target2: ["a.txt"] });

    // The second move made while the first is being written: the next refresh has the first.
    const written1 = written(svn, reconcile(once, files, svn, svn, seen).moves);
    expect(written1.get("a.txt")).toBe("target");
    const next = reconcile(twice, files, written1, written1, seen);
    expect(next.moves).toEqual([{ name: "target2", rels: ["a.txt"] }]);
    expect(next.state).toBe(twice);
  });

  it("moves a file away and back: nothing to write (testDoubleMoveBack)", () => {
    const files = ["a.txt"];
    const { state, ids, svn, seen } = inStep(files, { test: ["a.txt"] });
    const target = addList(state, "target");
    const away = moveFiles(target.state, ["a.txt"], target.id);
    const back = moveFiles(away, ["a.txt"], ids.test!);
    const { first } = refreshAfter(back, files, svn, seen);
    expect(first.moves).toEqual([]);
    expect(first.state).toBe(back);
    expect(shown(first.state, files)).toEqual({ Changes: [], test: ["a.txt"], target: [] });
  });

  it("adds a list and moves a file to it: svn gets the new list (testAddPlusMove)", () => {
    const files = ["a.txt"];
    const { state, svn, seen } = inStep(files, { test: ["a.txt"] });
    const target = addList(state, "target");
    const edited = moveFiles(target.state, ["a.txt"], target.id);
    const { first, svn: after } = refreshAfter(edited, files, svn, seen);
    expect(first.moves).toEqual([{ name: "target", rels: ["a.txt"] }]);
    expect(after).toEqual(new Map([["a.txt", "target"]]));
  });

  it("adds, moves, renames, deletes and moves again in one go (testComplex)", () => {
    const files = ["a.txt", "b.txt", "c.txt", "d.txt"];
    const { state, ids, svn, seen } = inStep(files, { test: ["a.txt", "b.txt"], doomed: ["c.txt", "d.txt"] });
    const target = addList(state, "target");
    let edited = moveFiles(target.state, ["a.txt", "b.txt"], target.id);
    edited = editList(edited, target.id, "final list name", "");
    edited = removeList(edited, ids.doomed!);
    expect(shown(edited, files)).toEqual({
      Changes: ["c.txt", "d.txt"],
      test: [],
      "final list name": ["a.txt", "b.txt"],
    });
    edited = moveFiles(edited, ["c.txt"], target.id);
    const { first, svn: after } = refreshAfter(edited, files, svn, seen);
    expect(first.moves).toEqual([
      { name: "final list name", rels: ["a.txt", "b.txt", "c.txt"] },
      { name: null, rels: ["d.txt"] },
    ]);
    expect(first.state).toBe(edited);
    expect(shown(first.state, files)).toEqual({
      Changes: ["d.txt"],
      test: [],
      "final list name": ["a.txt", "b.txt", "c.txt"],
    });
    expect(after).toEqual(
      new Map([
        ["a.txt", "final list name"],
        ["b.txt", "final list name"],
        ["c.txt", "final list name"],
      ]),
    );
    expect(listOf(first.state, "d.txt")).toBe(DEFAULT_LIST_ID);
  });
});
