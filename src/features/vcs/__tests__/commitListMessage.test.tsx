/** Each changelist's commit message is its own in the Commit tool window: Undo and an edited Amend text. */
import { act, render } from "@testing-library/react";
import { isolateHistory, redo, redoDepth, undo, undoDepth } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    call: (p: Promise<unknown>) => p,
    commands: {
      ...real.commands,
      vcsLog: async () => [{ id: "head", message: "Last commit\n" }],
      vcsCommitFiles: async () => [],
      vcsConfigGet: async () => null,
    },
  };
});

vi.mock("../dialogs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dialogs")>()),
  confirmDialog: async () => true,
}));

import type { FileStatus } from "@/bindings";
import { useProject } from "@/platform/project";
import { checksForList, DEFAULT_LIST_ID, initialChangelists, useChangelists } from "../changelists";
import {
  flushDraft,
  installCommitMessages,
  messageHistory,
  rememberMessage,
  savedDraft,
  setAmend,
  setChangelistDraft,
  useCommit,
} from "../commitStore";
import { deleteChangelist } from "../changelistsUi";
import { CommitMessageField, type CommitRunner } from "../CommitView";
import { useVcs } from "../store";

const ROOT = "/p";
const lists = initialChangelists();
lists.lists.push({ id: "feature", name: "Feature", comment: "" });
lists.files = { "a.ts": DEFAULT_LIST_ID, "b.ts": "feature" };
const status: FileStatus[] = Object.keys(lists.files).map((relPath) => ({
  relPath,
  path: `${ROOT}/${relPath}`,
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
}));

/** Checks the files of one list, as its checkbox in the changes tree. */
const check = (list: string) => act(() => useCommit.setState({ checks: checksForList(status, ROOT, lists, list) }));
const openProject = (root: string) =>
  act(() => useVcs.setState({ root, repo: root, roots: [root], kinds: { [root]: "git" } }));
const message = () => useCommit.getState().message;
const field = () => {
  const view = EditorView.findFromDOM(document.querySelector<HTMLElement>('[aria-label="Commit message"]')!);
  if (!view) throw new Error("no message field");
  return view;
};
const type = (text: string) =>
  act(() => {
    const view = field();
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      userEvent: "input.type",
      annotations: isolateHistory.of("full"),
    });
  });
const run = (command: typeof undo) => act(() => void command(field()));
/** How many edits Undo and Redo can reach. */
const depths = () => [undoDepth(field().state), redoDepth(field().state)];

const runner: CommitRunner = { emptyError: false, canCommit: true, canPush: true, run: async () => undefined };
let dispose: () => void;

beforeEach(() => {
  localStorage.clear();
  useProject.setState({ settings: null });
  useVcs.setState({
    available: true,
    root: ROOT,
    repo: ROOT,
    roots: [ROOT],
    kinds: { [ROOT]: "git" },
    status,
    branch: null,
    operations: {},
    heads: {},
  });
  useChangelists.setState({ root: ROOT, loaded: true, state: lists });
  useCommit.setState({
    message: "",
    messageChangelist: DEFAULT_LIST_ID,
    checks: new Map(),
    amend: false,
    amendPreview: null,
    author: "",
    authorDate: null,
    fixupTarget: null,
  });
  dispose = installCommitMessages();
  render(<CommitMessageField runner={runner} />);
});

afterEach(() => {
  dispose();
  useVcs.setState({ root: null, repo: null, roots: [], kinds: {}, status: [] });
});

it("Undo and Redo stay in the list whose message is shown", () => {
  type("Fix a");
  type("Fix a, more");
  run(undo);
  check("feature");
  run(undo);
  expect(message()).toBe("Feature");
  run(redo);
  expect(message()).toBe("Feature");
  expect(depths()).toEqual([0, 0]);
  type("Fix b");
  check(DEFAULT_LIST_ID);
  expect([message(), ...depths()]).toEqual(["Fix a", 0, 0]);
  check("feature");
  expect(message()).toBe("Fix b");
});

it("Undo does not bring back the previous project's message", () => {
  type("Fix a");
  openProject("/q");
  run(undo);
  flushDraft();
  expect([message(), savedDraft("/q")]).toEqual(["", ""]);
});

it("Undo still takes back what replaced the message in the same list", () => {
  type("Fix a");
  act(() => useCommit.setState({ message: "Picked from the history" }));
  // A status refresh or another check in the same list is not a switch.
  act(() => useVcs.setState({ status: [...status] }));
  check(DEFAULT_LIST_ID);
  run(undo);
  expect(message()).toBe("Fix a");
  run(redo);
  expect(message()).toBe("Picked from the history");
});

it("the message of a list that is deleted goes to the history", async () => {
  check("feature");
  type("Fix b");
  await act(() => deleteChangelist("feature"));
  expect(useChangelists.getState().state.lists.map((l) => l.id)).toEqual([DEFAULT_LIST_ID]);
  expect([message(), ...depths()]).toEqual(["", 0, 0]);
  expect(messageHistory()).toEqual(["Fix b"]);
});

it("so does the message of a list that ends with its cherry-pick", () => {
  check("feature");
  type("Fix b");
  act(() => useChangelists.setState({ state: { ...lists, lists: lists.lists.slice(0, 1) } }));
  expect(messageHistory()).toEqual(["Fix b"]);
  // Lists that are loading again are not deleted ones.
  rememberMessage("Later");
  act(() => useChangelists.setState({ loaded: false, state: initialChangelists() }));
  act(() => useChangelists.setState({ loaded: true, state: lists }));
  act(() => useChangelists.setState({ loaded: false, state: initialChangelists() }));
  expect(messageHistory()).toEqual(["Later", "Fix b"]);
});

it("the field keeps the focus when the list changes", () => {
  act(() => field().focus());
  const { contentDOM } = field();
  check("feature");
  expect(document.activeElement).toBe(contentDOM);
  type("Fix b");
  expect(message()).toBe("Fix b");
});

it("an edited Amend message goes to the history when checking another list's files ends Amend", async () => {
  type("Fix a");
  await act(() => setAmend(true));
  expect(message()).toBe("Last commit");
  type("Last commit, reworded");
  check("feature");
  expect(useCommit.getState()).toMatchObject({ amend: false, message: "Feature" });
  expect(messageHistory()).toEqual(["Last commit, reworded", "Fix a"]);
  check(DEFAULT_LIST_ID);
  expect(message()).toBe("Fix a");
});

it("an edited Amend message goes to its own project's history when another project opens", async () => {
  await act(() => setAmend(true));
  type("Last commit, reworded");
  openProject("/q");
  expect(messageHistory(ROOT)).toEqual(["Last commit, reworded"]);
  expect(messageHistory("/q")).toEqual([]);
});

it("an edited Amend message goes to the history when Undo Commit replaces it", async () => {
  await act(() => setAmend(true));
  type("Last commit, reworded");
  act(() => setChangelistDraft(DEFAULT_LIST_ID, "Undone commit"));
  expect(message()).toBe("Undone commit");
  expect(messageHistory()).toEqual(["Last commit, reworded"]);
});

it("an Amend message left as it was loaded stays out of the history", async () => {
  type("Fix a");
  await act(() => setAmend(true));
  check("feature");
  expect(messageHistory()).toEqual(["Fix a"]);
});
