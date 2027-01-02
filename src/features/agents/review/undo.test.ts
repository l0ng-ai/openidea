import { history, undo as undoHistory } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentReviewFile, AgentReviewHunks, LineHunk, ProjectInfo } from "@/bindings";
import { remoteChange } from "@/editor/api";
import { useDocMeta } from "@/editor/core/model/document";
import { useProject } from "@/platform/project";
import { reviewExtension } from "./editor";
import { reviewHunks } from "./hunks";
import { queuedFile, receiveReview, resetReview } from "./store";
import { undoFiles, undoInEditor } from "./undo";

const backend = vi.hoisted(() => ({
  agentReviewFiles: vi.fn<() => Promise<AgentReviewFile[]>>(),
  agentReviewHunks: vi.fn<(path: string) => Promise<AgentReviewHunks>>(),
  agentReviewUndoFiles: vi.fn<(targets: unknown) => Promise<number | null>>(),
  docAutosave: vi.fn<(doc: number) => Promise<boolean>>(),
  fsCanonicalize: vi.fn<(path: string) => Promise<string>>(),
}));
const confirm = vi.hoisted(() => vi.fn<(opts: { message: unknown }) => Promise<boolean>>());
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  call: (result: Promise<unknown>) => result,
  commands: backend,
}));
vi.mock("@/workbench/messages", () => ({ confirm }));

const PATH = "/p/a.ts";
const AGENT = "one\nagent two\nthree\nagent four\nfive\n";
const BASE = "one\ntwo\nthree\nfour\nfive\n";
const HUNKS: LineHunk[] = [1, 3].map((start) => ({
  kind: "modified",
  start,
  lines: 1,
  oldStart: start,
  oldLines: 1,
  oldText: `${BASE.split("\n")[start]}\n`,
}));

const file = (over: Partial<AgentReviewFile> = {}): AgentReviewFile => ({
  path: PATH,
  revision: 7,
  hunks: 2,
  newFile: false,
  pending: false,
  unconfirmed: false,
  ...over,
});

let view: EditorView;
const ctx = { doc: 3, path: PATH, language: "typescript", uiMode: null, readOnly: false };

/** The backend's answer for the text the buffer holds when asked. */
function answers(revision: number, hunks = HUNKS, over: Partial<AgentReviewHunks> = {}) {
  backend.agentReviewHunks.mockImplementation(async () => ({
    revision,
    pending: false,
    path: PATH,
    text: view.state.doc.toString(),
    exact: true,
    hunks,
    ...over,
  }));
}

async function open(dirty = false) {
  answers(7);
  useDocMeta.setState({ [PATH]: { dirty } as never });
  view = new EditorView({ doc: AGENT, extensions: [history(), reviewExtension(ctx)], parent: document.body });
  receiveReview([file()]);
  await vi.advanceTimersByTimeAsync(400);
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const mock of Object.values(backend)) mock.mockReset();
  backend.docAutosave.mockResolvedValue(true);
  backend.fsCanonicalize.mockImplementation(async (path) => path);
  backend.agentReviewUndoFiles.mockResolvedValue(1);
  confirm.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  view?.destroy();
  resetReview();
  vi.useRealTimers();
});

const text = () => view.state.doc.toString();

describe("Undo of a hunk in the editor", () => {
  it("returns the base text, leaves the other hunk, and saves a clean buffer as it is", async () => {
    await open();
    await undoInEditor(view, ctx, reviewHunks(view.state)[0]);
    expect(text()).toBe("one\ntwo\nthree\nagent four\nfive\n");
    expect(backend.docAutosave).toHaveBeenCalledWith(3);
  });

  it("removes the user's edit inside the hunk and keeps the one beside it", async () => {
    await open(true);
    answers(8);
    view.dispatch({ changes: { from: view.state.doc.line(2).to, insert: " mine" } });
    view.dispatch({ changes: { from: view.state.doc.line(5).to, insert: " also mine" } });
    await vi.advanceTimersByTimeAsync(400);
    await undoInEditor(view, ctx, reviewHunks(view.state)[0]);
    expect(text()).toBe("one\ntwo\nthree\nagent four\nfive also mine\n");
    // The buffer had unsaved changes: saving it is the user's to do.
    expect(backend.docAutosave).not.toHaveBeenCalled();
  });

  it("writes nothing over a hunk whose new text it has not shown", async () => {
    await open();
    const [first] = reviewHunks(view.state);
    // Reloaded with another version; the hunks are not asked for again yet.
    view.dispatch({ changes: { from: 4, to: 13, insert: "AGENT TWO" } });
    await undoInEditor(view, ctx, first);
    expect(text()).toContain("AGENT TWO");
    expect(backend.docAutosave).not.toHaveBeenCalled();
  });

  it.each([
    ["was computed for another text", { text: `typed\n${AGENT}` }],
    ["cannot put the file back exactly", { exact: false }],
  ])("writes nothing when the answer %s", async (_, over) => {
    await open();
    answers(7, HUNKS, over);
    await undoInEditor(view, ctx, reviewHunks(view.state)[0]);
    await undoInEditor(view, ctx);
    expect(text()).toBe(AGENT);
    expect(backend.docAutosave).not.toHaveBeenCalled();
  });

  it("writes nothing through a path that leads to another file by now", async () => {
    await open();
    // A folder above was replaced by a link: the path leads to another queued file now.
    answers(7, HUNKS, { path: "/elsewhere/a.ts" });
    await undoInEditor(view, ctx);
    expect(text()).toBe(AGENT);
    expect(backend.docAutosave).not.toHaveBeenCalled();
  });

  it("undoes a file of a folder above the project, where paths cannot be resolved", async () => {
    // As the backend answers in a project that is a folder of its repository.
    backend.fsCanonicalize.mockRejectedValue({ kind: "invalidInput", message: "outside the project" });
    await open();
    await undoInEditor(view, ctx);
    expect(text()).toBe(BASE);
    expect(backend.docAutosave).toHaveBeenCalledWith(3);
  });

  it("undoes the whole file in one step that Cmd/Ctrl+Z takes back", async () => {
    await open();
    await undoInEditor(view, ctx);
    expect(text()).toBe(BASE);
    undoHistory(view);
    expect(text()).toBe(AGENT);
  });

  it.each(["hunk", "file"])("rejects a newer revision even with identical text for a %s", async (scope) => {
    await open();
    answers(8);
    await undoInEditor(view, ctx, scope === "hunk" ? reviewHunks(view.state)[0] : undefined);
    expect(text()).toBe(AGENT);
    expect(backend.docAutosave).not.toHaveBeenCalled();
  });

  it("rejects a reload beside the hunk even when its own text still matches", async () => {
    await open();
    view.dispatch({ changes: { from: 0, to: 3, insert: "ONE" }, annotations: remoteChange.of(true) });
    answers(8);
    await undoInEditor(view, ctx, reviewHunks(view.state)[0]);
    expect(text()).toBe(AGENT.replace("one", "ONE"));
    expect(backend.docAutosave).not.toHaveBeenCalled();
  });

  it("does not undo a second change that was not shown", async () => {
    await open();
    answers(8, [HUNKS[0]!]);
    receiveReview([file({ revision: 8, hunks: 1 })]);
    await vi.advanceTimersByTimeAsync(400);
    expect(reviewHunks(view.state)).toHaveLength(1);
    answers(9);
    await undoInEditor(view, ctx);
    expect(text()).toBe(AGENT);
    expect(reviewHunks(view.state)).toHaveLength(2);
  });

  it("ignores a stale answer when the queue has already moved on", async () => {
    await open();
    receiveReview([file({ revision: 8 })]);
    await undoInEditor(view, ctx);
    expect(text()).toBe(AGENT);
    expect(backend.docAutosave).not.toHaveBeenCalled();
  });

  it("ignores an answer overtaken by a queue update", async () => {
    await open();
    backend.agentReviewHunks.mockImplementationOnce(async () => {
      receiveReview([file({ revision: 8 })]);
      return { path: PATH, revision: 7, text: AGENT, hunks: HUNKS, pending: false, exact: true };
    });
    await undoInEditor(view, ctx);
    expect(text()).toBe(AGENT);
    expect(backend.docAutosave).not.toHaveBeenCalled();
  });

  it("writes nothing when the file waits for its author", async () => {
    await open();
    answers(7, HUNKS, { pending: true });
    await undoInEditor(view, ctx);
    expect(text()).toBe(AGENT);
    expect(backend.docAutosave).not.toHaveBeenCalled();
  });

  it("does not ask to delete a new file that has changed since it was shown", async () => {
    await open();
    receiveReview([file({ newFile: true, revision: 8 })]);
    await undoInEditor(view, ctx);
    expect(confirm).not.toHaveBeenCalled();
    expect(backend.agentReviewUndoFiles).not.toHaveBeenCalled();
  });

  it("sends a new file to the backend, which deletes it, after a confirmation", async () => {
    await open();
    receiveReview([file({ newFile: true })]);
    confirm.mockResolvedValueOnce(false);
    await undoInEditor(view, ctx);
    expect(backend.agentReviewUndoFiles).not.toHaveBeenCalled();
    await undoInEditor(view, ctx);
    expect(backend.agentReviewUndoFiles).toHaveBeenCalledWith([{ path: PATH, revision: 7 }]);
    expect(text()).toBe(AGENT);
  });
});

describe("Undo All", () => {
  beforeEach(() => useProject.setState({ project: { root: "/p" } as ProjectInfo }));
  afterEach(() => useProject.setState({ project: null }));

  it.each([
    ["Delete File", [file({ path: "/p/made", newFile: true })]],
    ["Delete Files", [file({ path: "/p/made", newFile: true }), file({ path: "/p/too", newFile: true })]],
    ["Undo Changes", [file({ path: "/p/edited" }), file({ path: "/p/made", newFile: true })]],
    ["Undo Changes", [file({ path: "/p/edited" })]],
  ])("names the button of the confirmation %s by what it does", async (ok, files) => {
    confirm.mockResolvedValueOnce(false);
    await undoFiles(files, true);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ ok }));
  });

  it("says nothing of files going back when every one is only deleted", async () => {
    confirm.mockResolvedValueOnce(false);
    await undoFiles([file({ path: "/p/dir/made", newFile: true })], true);
    const { container } = (await import("@testing-library/react")).render(confirm.mock.calls[0]![0].message as never);
    expect(container.textContent).not.toContain("go back to what they held");
    expect([...container.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["dir/made"]);
  });

  it("keeps the confirmed revisions and refreshes the queue on refusal", async () => {
    const changed = file({ revision: 8 });
    confirm.mockImplementationOnce(async () => {
      receiveReview([changed]);
      return true;
    });
    backend.agentReviewUndoFiles.mockRejectedValueOnce(new Error("a.ts has changed"));
    backend.agentReviewFiles.mockResolvedValueOnce([file({ revision: 9 })]);
    expect(await undoFiles([file()], true)).toBe(false);
    expect(backend.agentReviewUndoFiles).toHaveBeenCalledWith([{ path: PATH, revision: 7 }]);
    expect(queuedFile(PATH)?.revision).toBe(9);
  });

  it("asks first and names the files of unconfirmed authorship apart", async () => {
    const files = [
      file({ path: "/p/edited" }),
      file({ path: "/p/maybe", unconfirmed: true }),
      file({ path: "/p/made", newFile: true }),
      file({ path: "/p/unsure", newFile: true, unconfirmed: true }),
    ];
    confirm.mockResolvedValueOnce(false);
    await undoFiles(files, true);
    expect(backend.agentReviewUndoFiles).not.toHaveBeenCalled();
    const { container } = (await import("@testing-library/react")).render(confirm.mock.calls[0]![0].message as never);
    const lists = [...container.querySelectorAll("ul")].map((list) => list.textContent);
    expect(lists).toEqual(["maybe", "made", "unsure"]);
    expect(container.textContent).toContain("go back to what they held");
    expect(container.textContent).toContain("does not know whether the agent changed");
    expect(container.textContent).toContain("does not know whether the agent made");
    await undoFiles(files, true);
    expect(backend.agentReviewUndoFiles).toHaveBeenCalledWith(files.map((f) => ({ path: f.path, revision: 7 })));
  });
});
