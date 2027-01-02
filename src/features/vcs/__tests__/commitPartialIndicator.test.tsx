import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const DISK = "ONE\ntwo\nthree\nfour\nfive\nSIX\n";
const hunks = vi.hoisted(() => [
  { kind: "modified", start: 0, lines: 1, oldStart: 0, oldLines: 1, oldText: "one\n" },
  { kind: "modified", start: 5, lines: 1, oldStart: 5, oldLines: 1, oldText: "six\n" },
]);

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    call: async (p: Promise<{ data: unknown }>) => (await p)?.data,
    commands: {
      ...real.commands,
      vcsFileAt: () => ok("one\ntwo\nthree\nfour\nfive\nsix\n"),
      fsReadText: () => ok(DISK),
      vcsDiffHunks: () => Promise.resolve(hunks),
    },
  };
});

vi.mock("../DiffEditor", () => ({ DiffEditor: () => <div /> }));

import type { FileStatus, LineHunk } from "@/bindings";
import { useProject } from "@/platform/project";
import { ChangesTree } from "../CommitView";
import { DEFAULT_LIST_ID, initialChangelists, useChangelists } from "../changelists";
import { commitFiles } from "../changelistsUi";
import { currentPlan, selectionOf } from "../commitSelection";
import { useCommit } from "../commitStore";
import { includeOnly } from "../commitUi";
import { toggleBlock } from "../hunkInclusion";
import { hunkKeys } from "../hunks";
import { useVcs } from "../store";

/** `app.ts` with one of two distant changes staged. */
const mixed: FileStatus = {
  path: "/p/app.ts",
  relPath: "app.ts",
  staged: "modified",
  unstaged: "modified",
  renamedFrom: null,
};
const plain: FileStatus = { ...mixed, path: "/p/plain.ts", relPath: "plain.ts", staged: null };

const setStatus = (status: FileStatus[]) =>
  useVcs.setState({ status, byPath: new Map(status.map((file) => [file.path, file])), statusLoaded: true });

const checkbox = (name = "app.ts") => screen.getByRole("checkbox", { name: `Include ${name} in commit` });
const click = (name?: string) => fireEvent.mouseDown(checkbox(name), { button: 0 });
const row = () => screen.getAllByRole("treeitem").find((item) => within(item).queryByText("app.ts"))!;
const select = () => fireEvent.mouseDown(row(), { button: 0 });
const space = () => fireEvent.keyDown(row(), { key: " ", code: "Space" });
const excludeSecondBlock = () => {
  const keys = hunkKeys(DISK, hunks as LineHunk[]);
  toggleBlock(mixed.path, keys, keys[1]!);
};

/** What `vcs_commit` would get for `app.ts` now. */
async function sent() {
  const options = (await selectionOf(currentPlan())).repositories[0]?.options;
  const mine = (paths: readonly string[] = []) => paths.filter((path) => path === mixed.path);
  return {
    stage: mine(options?.stage),
    exclude: mine(options?.exclude),
    partial: (options?.partial ?? []).filter((file) => file.path === mixed.path).map((file) => file.hunks),
  };
}
/** No entry: the index version is committed. */
const INDEX = { stage: [], exclude: [], partial: [] };
const WHOLE = { ...INDEX, stage: [mixed.path] };
const NOTHING = { ...INDEX, exclude: [mixed.path] };
const FIRST_BLOCK = { ...INDEX, partial: [[{ start: 0, lines: 1, oldStart: 0, oldLines: 1 }]] };

const claimsStagedOnly = () => within(row()).queryByTitle("Partially staged: only staged hunks are committed") !== null;

const claim = () => ({ box: checkbox().getAttribute("aria-checked"), stagedOnly: claimsStagedOnly() });

describe("the Commit tree's claim about a partially staged file", () => {
  beforeEach(() => {
    localStorage.clear();
    useProject.setState({
      project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
      settings: {} as never,
    });
    useChangelists.setState({ root: "/p", loaded: true, state: initialChangelists() });
    useCommit.setState({
      message: "Update app",
      amend: false,
      checks: new Map(),
      excludedHunks: new Map(),
      excludedHunkLines: new Map(),
      dialogList: null,
      selection: [],
      groupByDir: false,
      groupByRepo: false,
      groupByStaging: false,
    });
    useVcs.setState({ available: false, root: "/p", repo: "/p", roots: ["/p"], kinds: {}, operations: {} });
    setStatus([mixed, plain]);
  });
  afterEach(cleanup);

  it.each([
    { name: "by default", steps: [], takes: INDEX, box: "mixed" },
    { name: "unchecked with the mouse", steps: [() => click()], takes: NOTHING, box: "false" },
    {
      name: "unchecked and checked with the mouse",
      steps: [() => click(), () => click()],
      takes: WHOLE,
      box: "true",
    },
    { name: "unchecked with Space", steps: [select, space], takes: NOTHING, box: "false" },
    { name: "unchecked and checked with Space", steps: [select, space, space], takes: WHOLE, box: "true" },
    { name: "checked through its changelist", steps: [() => click("Changes")], takes: WHOLE, box: "true" },
    { name: "with one of two distant blocks excluded", steps: [excludeSecondBlock], takes: FIRST_BLOCK, box: "mixed" },
    { name: "after Commit File…", steps: [() => commitFiles([mixed.path])], takes: WHOLE, box: "true" },
    {
      name: "after Commit on the file in the Project view",
      steps: [() => useCommit.setState({ checks: includeOnly([mixed, plain], [mixed.path]) })],
      takes: INDEX,
      box: "mixed",
    },
    {
      name: "in a changelist that is not active",
      steps: [
        () =>
          useChangelists.setState({
            state: {
              lists: [...initialChangelists().lists, { id: "later", name: "Later", comment: "" }],
              active: "later",
              files: { "app.ts": DEFAULT_LIST_ID },
            },
          }),
      ],
      takes: NOTHING,
      box: "false",
    },
  ])("matches the commit $name", async ({ steps, takes, box }) => {
    render(<ChangesTree mode="commit" />);
    for (const step of steps) act(() => void step());

    expect(await sent()).toEqual(takes);
    expect(claim()).toEqual({ box, stagedOnly: takes === INDEX });
  });

  describe("for a file edited after Undo Commit", () => {
    const undone: FileStatus = { ...mixed, stagedVersion: "100644:undone" };
    beforeEach(() => {
      useCommit.setState({ undone: new Map([[undone.path, undone.stagedVersion!]]) });
      setStatus([undone, plain]);
      render(<ChangesTree mode="commit" />);
    });
    afterEach(() => useCommit.setState({ undone: new Map() }));

    it("shows the whole file, as the commit takes it", async () => {
      expect(await sent()).toEqual(WHOLE);
      expect(claim()).toEqual({ box: "true", stagedOnly: false });
      click();
      expect(await sent()).toEqual(NOTHING);
      expect(claim()).toEqual({ box: "false", stagedOnly: false });
    });

    it("shows the staged part once other changes are staged in it", async () => {
      act(() => setStatus([{ ...undone, stagedVersion: "100644:picked" }, plain]));
      expect(await sent()).toEqual(INDEX);
      expect(claim()).toEqual({ box: "mixed", stagedOnly: true });
    });

    it("shows the staged part when only that was chosen before", async () => {
      act(() => useCommit.setState({ checks: new Map([[undone.path, "staged" as const]]) }));
      expect(await sent()).toEqual(INDEX);
      expect(claim()).toEqual({ box: "mixed", stagedOnly: true });
    });
  });

  describe.each([
    { name: "unstaged", sides: { staged: null }, included: [], box: "false", clicked: { box: "true", takes: WHOLE } },
    {
      name: "staged completely",
      sides: { unstaged: null },
      included: [mixed.path],
      box: "true",
      clicked: { box: "false", takes: NOTHING },
    },
  ])("once a file included by its staged part is $name", ({ sides, included, box, clicked }) => {
    beforeEach(() => {
      useCommit.setState({ checks: includeOnly([mixed, plain], [mixed.path]) });
      render(<ChangesTree mode="commit" />);
      act(() => setStatus([{ ...mixed, ...sides }, plain]));
    });

    it("matches the commit", async () => {
      expect(await sent()).toEqual(INDEX);
      expect(currentPlan().included.map((file) => file.path)).toEqual(included);
      expect(claim()).toEqual({ box, stagedOnly: false });
    });

    it("commits the staged part again when the file gets both sides back", async () => {
      act(() => setStatus([mixed, plain]));
      expect(await sent()).toEqual(INDEX);
      expect(claim()).toEqual({ box: "mixed", stagedOnly: true });
    });

    it.each([
      { by: "a click", steps: [() => click()] },
      { by: "Space", steps: [select, space] },
    ])("toggles what is shown with $by", async ({ steps }) => {
      for (const step of steps) step();
      expect(claim()).toEqual({ box: clicked.box, stagedOnly: false });
      expect(await sent()).toEqual(clicked.takes);
    });
  });

  // Commit… there starts from the default inclusion, not from a closed Commit dialog's checkboxes.
  it.each(["none", "all", "hunks"] as const)("keeps the claim in Local Changes with a leftover %s", (check) => {
    useCommit.setState({ checks: new Map([[mixed.path, check]]) });
    render(<ChangesTree mode="local" />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(claimsStagedOnly()).toBe(true);
  });
});
