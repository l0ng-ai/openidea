// Scenarios of IntelliJ's SvnAnnotationIsClosedTest in the editor. IntelliJ closes a file's
// annotations when the file changes in Subversion, so stale revisions are never shown;
// OpenIDEA keeps them open and annotates again. These check that the gutter never keeps
// revisions the file no longer has. The svn side (what annotating again returns after each
// change) is crates/ide-svn/tests/ij_history.rs.
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlameLine } from "@/bindings";
import { useI18n } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { annotationsShown, blameSlot, toggleAnnotations } from "../blame";
import { closeBlamePopup } from "../BlamePopup";
import { useVcs } from "../store";

const mocks = vi.hoisted(() => ({ blame: vi.fn(), log: vi.fn(), notify: vi.fn() }));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify, expire: vi.fn() }),
}));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return { ...actual, commands: { ...actual.commands, vcsBlame: mocks.blame, vcsLog: mocks.log } };
});

const pending = "0".repeat(40);
const line = (commit: string): BlameLine =>
  commit === "-"
    ? { commit: pending, author: "Not Committed Yet", timeMs: 0, summary: "" }
    : { commit, author: "ann", timeMs: Date.UTC(2026, 0, Number(commit)), summary: `r${commit}` };
const answer = (...commits: string[]) => ({ status: "ok", data: commits.map(line) });

/** The revisions the gutter shows, `-` for a line not committed yet (the hidden spacer left out). */
const gutter = (view: EditorView) =>
  [...view.dom.querySelectorAll<HTMLElement>(".cm-vcs-blame .cm-vcs-blame-line")]
    .filter((el) => el.closest<HTMLElement>(".cm-gutterElement")?.style.visibility !== "hidden")
    .map((el) => (el.dataset.commit === undefined || el.dataset.commit === pending ? "-" : el.dataset.commit));

const svnRoot = { head: "trunk", headCommit: null, upstream: null, ahead: 0, behind: 0, operation: null };
const gitRoot = (headCommit: string) => ({ ...svnRoot, head: "main", headCommit });

let view: EditorView | undefined;

/** An editor of `path` with `doc`, annotated live (the file on disk, as Annotate does). */
async function annotate(path: string, doc: string) {
  view = new EditorView({ parent: document.body, state: EditorState.create({ doc, extensions: [blameSlot()] }) });
  await toggleAnnotations(view, path);
  await vi.advanceTimersByTimeAsync(0);
  return view;
}

/** What the store does after a Subversion commit or update: new status, same branch label. */
async function vcsRefreshed(branch: object) {
  useVcs.setState((s) => ({ branch: { ...branch } as never, version: s.version + 1 }));
  await vi.advanceTimersByTimeAsync(1000);
}

/** The editor follows the file on disk (after an update or rollback). */
async function reloaded(text: string) {
  view!.dispatch({ changes: { from: 0, to: view!.state.doc.length, insert: text } });
  await vi.advanceTimersByTimeAsync(1000);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  useI18n.setState({ locale: "en", texts: {} });
  useProject.setState({ settings: {} });
  useVcs.setState({
    available: true,
    root: "/wc",
    repo: "/wc",
    roots: ["/wc"],
    kinds: { "/wc": "subversion" },
    branch: svnRoot as never,
  });
  mocks.log.mockResolvedValue({ status: "ok", data: [] });
});

afterEach(() => {
  // Inside act: the popup's root renders the close now, not after the test environment is gone.
  act(() => closeBlamePopup());
  view?.destroy();
  view = undefined;
  vi.useRealTimers();
});

describe("annotations after the file changes in Subversion (SvnAnnotationIsClosedTest)", () => {
  it("annotates again when an update changes the file (testClosedByUpdateInIdea, testClosedByExternalUpdate)", async () => {
    mocks.blame.mockResolvedValue(answer("2", "2", "2", "2"));
    const v = await annotate("/wc/notes.txt", "alpha\nbeta\ngamma\ndelta");
    expect(gutter(v)).toEqual(["2", "2", "2", "2"]);
    mocks.blame.mockResolvedValue(answer("2", "2", "3", "2"));
    await reloaded("alpha\nbeta\nGAMMA\ndelta");
    expect(mocks.blame).toHaveBeenLastCalledWith("/wc/notes.txt", null, null);
    expect(annotationsShown(v)).toBe(true);
    expect(gutter(v)).toEqual(["2", "2", "3", "2"]);
  });

  it("annotates again when an update merges into a changed file (testClosedChangedByUpdateInIdea)", async () => {
    mocks.blame.mockResolvedValue(answer("2", "2", "2", "2"));
    const v = await annotate("/wc/notes.txt", "alpha\nbeta\ngamma\ndelta");
    mocks.blame.mockResolvedValue(answer("-", "2", "2", "2"));
    await reloaded("ALPHA\nbeta\ngamma\ndelta");
    expect(gutter(v)).toEqual(["-", "2", "2", "2"]);
    mocks.blame.mockResolvedValue(answer("-", "2", "3", "2"));
    await reloaded("ALPHA\nbeta\nGAMMA\ndelta");
    expect(gutter(v)).toEqual(["-", "2", "3", "2"]);
  });

  it("annotates again after Rollback brings the committed text back", async () => {
    mocks.blame.mockResolvedValue(answer("2", "-", "3", "2"));
    const v = await annotate("/wc/notes.txt", "alpha\nBETA\nGAMMA\ndelta");
    mocks.blame.mockResolvedValue(answer("2", "2", "3", "2"));
    await reloaded("alpha\nbeta\nGAMMA\ndelta");
    expect(gutter(v)).toEqual(["2", "2", "3", "2"]);
  });

  it("keeps annotations open while the file is edited (testNotClosedByRenaming, testAnnotateRenamed)", async () => {
    mocks.blame.mockResolvedValue(answer("2", "2", "3", "2"));
    const v = await annotate("/wc/notes.txt", "alpha\nbeta\nGAMMA\ndelta");
    mocks.blame.mockResolvedValue(answer("2", "2", "3", "-"));
    await reloaded("alpha\nbeta\nGAMMA\nDELTA");
    expect(annotationsShown(v)).toBe(true);
    expect(gutter(v)).toEqual(["2", "2", "3", "-"]);
  });

  it("leaves a file's annotations alone when only other files changed (testClosedByUpdateWithExternals)", async () => {
    mocks.blame.mockResolvedValue(answer("3"));
    const v = await annotate("/wc/main.txt", "main");
    const calls = mocks.blame.mock.calls.length;
    await vcsRefreshed(svnRoot);
    expect(mocks.blame.mock.calls.length).toBe(calls);
    expect(annotationsShown(v)).toBe(true);
    expect(gutter(v)).toEqual(["3"]);
  });

  it("annotates again after a Git commit (the same scenario in a Git repository)", async () => {
    useVcs.setState({ kinds: { "/wc": "git" }, branch: gitRoot("before") as never });
    mocks.blame.mockResolvedValue(answer("2", "-"));
    const v = await annotate("/wc/notes.txt", "alpha\nBETA");
    mocks.blame.mockResolvedValue(answer("2", "4"));
    await vcsRefreshed(gitRoot("after"));
    expect(gutter(v)).toEqual(["2", "4"]);
  });

  // A commit leaves the text as it is. BlameRefresher (blame.ts) re-annotates on a new Git
  // `headCommit`; a Subversion root has none (`vcs_branch_info` gives only its line), so the
  // refresh that drops the committed file from the status annotates it again.
  it("annotates again after a commit from the IDE or a terminal (testClosedByCommitFromIdea, testClosedByExternalCommit)", async () => {
    const modified = {
      path: "/wc/notes.txt",
      relPath: "notes.txt",
      staged: null,
      unstaged: "modified",
      renamedFrom: null,
    };
    useVcs.setState({ byPath: new Map([["/wc/notes.txt", modified]]) as never });
    mocks.blame.mockResolvedValue(answer("2", "2", "3", "-"));
    const v = await annotate("/wc/notes.txt", "alpha\nbeta\nGAMMA\nDELTA");
    expect(gutter(v)).toEqual(["2", "2", "3", "-"]);
    mocks.blame.mockResolvedValue(answer("2", "2", "3", "4"));
    // The commit: the file's change is gone from the status.
    useVcs.setState({ byPath: new Map() });
    await vcsRefreshed(svnRoot);
    expect(gutter(v)).toEqual(["2", "2", "3", "4"]);
  });
});
