import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlameLine, Commit } from "@/bindings";
import { useI18n } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import {
  annotationsShown,
  blameSlot,
  commitBackgrounds,
  readAnnotateColors,
  readAnnotateColumns,
  readAnnotateNames,
  shortAuthorName,
  toggleAnnotations,
  useAnnotateColors,
  useAnnotateColumns,
  useAnnotateNames,
} from "../blame";
import { closeBlamePopup } from "../BlamePopup";
import { useVcs } from "../store";

const mocks = vi.hoisted(() => ({
  blame: vi.fn(),
  log: vi.fn(),
  action: vi.fn(),
  notify: vi.fn(),
  commitFileChange: vi.fn(),
  openDiff: vi.fn(),
  menu: vi.fn(),
  settingsSet: vi.fn(),
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify, expire: vi.fn() }),
}));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: mocks.action,
}));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      vcsBlame: mocks.blame,
      vcsLog: mocks.log,
      vcsCommitFileChange: mocks.commitFileChange,
      settingsSet: mocks.settingsSet,
    },
  };
});
vi.mock("../diffInput", async (original) => ({
  ...(await original<typeof import("../diffInput")>()),
  openDiff: mocks.openDiff,
}));
vi.mock("@/ui", async (original) => ({
  ...(await original<typeof import("@/ui")>()),
  showContextMenu: mocks.menu,
}));

const sha = "f122f5afd61fa24a16a5e1c76c7ed6cbad833c93";
const otherSha = "12852f79a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
const lines: BlameLine[] = [
  { commit: sha, author: "Aleks Zlateski", timeMs: Date.UTC(2026, 7, 3, 22, 20), summary: "mai_blob_cpp: opt-in" },
  { commit: sha, author: "Aleks Zlateski", timeMs: Date.UTC(2026, 7, 3, 22, 20), summary: "mai_blob_cpp: opt-in" },
  { commit: otherSha, author: "Dan Crankshaw", timeMs: Date.UTC(2025, 9, 31, 18, 20), summary: "Support DCP" },
];
const fullCommit: Commit = {
  id: sha,
  shortId: sha.slice(0, 8),
  parents: [],
  author: "Aleks Zlateski",
  email: "azlateski@microsoft.com",
  timeMs: Date.UTC(2026, 7, 3, 22, 20),
  summary: "mai_blob_cpp: opt-in",
  message:
    "mai_blob_cpp: opt-in\n\n## Summary\n\nMakes the native extension opt-in (see 12852f79, build 20261110, deadbeef).",
  refs: [],
};

let view: EditorView | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  useI18n.setState({ locale: "en", texts: {} });
  useProject.setState({ settings: {} });
  useVcs.setState({ available: true, root: "/repo", repo: "/repo", roots: ["/repo"], kinds: {} });
  mocks.blame.mockResolvedValue({ status: "ok", data: lines });
  mocks.log.mockResolvedValue({ status: "ok", data: [fullCommit] });
});

afterEach(() => {
  // Inside act: the popup's root renders the close now, not after the test environment is gone.
  act(() => closeBlamePopup());
  view?.destroy();
  view = undefined;
  vi.useRealTimers();
});

describe("git blame gutter and commit popup", () => {
  it("opens the SVN log for the annotated file in a mixed workspace", async () => {
    const path = "/workspace/projA/MainA.java";
    useVcs.setState({
      repo: "/workspace/git",
      roots: ["/workspace/git", "/workspace/projA", "/workspace/projB"],
      kinds: { "/workspace/projA": "subversion", "/workspace/projB": "subversion" },
    });
    mocks.blame.mockResolvedValue({ status: "ok", data: [{ ...lines[0], commit: "28" }] });
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "line", extensions: [blameSlot()] }),
    });
    await toggleAnnotations(view, path);
    fireEvent.contextMenu(view.dom.querySelector("[data-commit='28']")!);
    const items = mocks.menu.mock.calls[0]![1] as { label?: string; run?: () => void }[];
    const reveal = items.find((item) => item.label === "Show Revision in SVN Log");
    expect(reveal).toBeDefined();
    reveal!.run!();
    expect(mocks.action).toHaveBeenCalledWith("vcs.showCommit", { id: "28", path, file: path });
  });

  it("keeps the older SVN line's metadata if the log returns a different revision", async () => {
    const path = "/workspace/projB/MainB.java";
    useVcs.setState({
      repo: "/workspace/projB",
      roots: ["/workspace/projB"],
      kinds: { "/workspace/projB": "subversion" },
    });
    const older = { commit: "28", author: "Alice", timeMs: Date.UTC(2025, 10, 2), summary: "Initial version" };
    mocks.blame.mockResolvedValue({ status: "ok", data: [older] });
    mocks.log.mockResolvedValue({ status: "ok", data: [{ ...fullCommit, id: "35", author: "Bob" }] });
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "line", extensions: [blameSlot()] }),
    });
    await toggleAnnotations(view, path);
    fireEvent.mouseOver(view.dom.querySelector("[data-commit='28']")!);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(mocks.log).toHaveBeenCalledWith("/workspace/projB", expect.objectContaining({ branch: "28" }));
    expect(screen.getByText("Initial version")).toBeInTheDocument();
    expect(screen.getByText("Author: Alice")).toBeInTheDocument();
    expect(screen.queryByText(/Author: Bob/)).not.toBeInTheDocument();
  });

  it("opens no empty column for a file Git has no commit of", async () => {
    const zero = "0".repeat(40);
    mocks.blame.mockResolvedValue({
      status: "ok",
      data: [1, 2].map(() => ({ commit: zero, author: "Not Committed Yet", timeMs: 0, summary: "" })),
    });
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "a\nb", extensions: [blameSlot()] }),
    });
    await toggleAnnotations(view, "/repo/ignored_test.py");
    expect(annotationsShown(view)).toBe(false);
    expect(view.dom.querySelector(".cm-vcs-blame .cm-gutterElement [data-commit]")).toBeNull();
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Nothing to annotate" }));
  });

  it("highlights matching commit lines on hover, shows the commit popup, and jumps to Git Log on click", async () => {
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "first\nsecond\nthird", extensions: [blameSlot()] }),
    });
    await toggleAnnotations(view, "/repo/src/main.py");
    const gutterElements = [...view.dom.querySelectorAll<HTMLElement>(".cm-vcs-blame .cm-gutterElement")];
    const firstLine = gutterElements.find((el) => el.querySelector(`[data-commit="${sha}"]`))!;
    const thirdLine = gutterElements.find((el) => el.querySelector(`[data-commit="${otherSha}"]`))!;
    expect(firstLine).toBeDefined();
    expect(thirdLine).toBeDefined();

    const firstBg = firstLine.querySelector<HTMLElement>(".cm-vcs-blame-line")?.style.backgroundColor;
    const secondBg = gutterElements
      .filter((el) => el.querySelector(`[data-commit="${sha}"]`))[1]
      ?.querySelector<HTMLElement>(".cm-vcs-blame-line")?.style.backgroundColor;
    const thirdBg = thirdLine.querySelector<HTMLElement>(".cm-vcs-blame-line")?.style.backgroundColor;
    expect(firstBg).toBeTruthy();
    expect(firstBg).toBe(secondBg);
    expect(firstBg).not.toBe(thirdBg);

    fireEvent.mouseOver(firstLine);
    const highlighted = view.dom.querySelectorAll(".cm-vcs-blame .cm-gutterElement.cm-vcs-blame-same-commit");
    expect(highlighted.length).toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: sha })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "12852f79" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "20261110" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "deadbeef" })).not.toBeInTheDocument();
    expect(screen.getByText(/Aleks Zlateski <azlateski@microsoft\.com>/)).toBeInTheDocument();
    expect(screen.getByText(/Makes the native extension opt-in/)).toBeInTheDocument();
    expect(mocks.log).toHaveBeenCalledWith("/repo", expect.objectContaining({ branch: sha, limit: 1, listOnly: true }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: sha }));
    });
    expect(mocks.action).toHaveBeenCalledWith("vcs.showCommit", {
      id: sha,
      path: "/repo/src/main.py",
      file: "/repo/src/main.py",
    });
  });

  async function leaveBlameGutter() {
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "first\nsecond\nthird", extensions: [blameSlot()] }),
    });
    await toggleAnnotations(view, "/repo/src/main.py");
    const firstLine = [...view.dom.querySelectorAll<HTMLElement>(".cm-vcs-blame .cm-gutterElement")].find((el) =>
      el.querySelector(`[data-commit="${sha}"]`),
    )!;
    fireEvent.mouseOver(firstLine);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    const popup = screen.getByRole("dialog");
    vi.spyOn(popup, "getBoundingClientRect").mockReturnValue(new DOMRect(106, 20, 280, 160));

    fireEvent.mouseMove(firstLine, { clientX: 99, clientY: 30 });
    fireEvent.mouseOut(firstLine, { relatedTarget: document.body });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    return { popup, editor: view.contentDOM };
  }

  it("keeps the commit popup open while the pointer crosses the gap from the blame gutter", async () => {
    const { popup, editor } = await leaveBlameGutter();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // Keep moving toward the popup for longer than the initial close delay.
    fireEvent.mouseMove(document.body, { clientX: 103, clientY: 32 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(screen.getByRole("dialog")).toBe(popup);

    fireEvent.mouseEnter(popup);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.mouseLeave(popup);
    fireEvent.mouseOut(editor, { relatedTarget: document.body });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("dismisses the popup if the pointer turns away in the gap", async () => {
    await leaveBlameGutter();
    fireEvent.mouseMove(document.body, { clientX: 101, clientY: 5 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each([undefined, "/repo/src/original.py"])("shows the line's change from its origin %s", async (originPath) => {
    const origin = originPath ?? "/repo/src/main.py";
    mocks.blame.mockResolvedValue({
      status: "ok",
      data: lines.map((line) => ({ ...line, originPath })),
    });
    mocks.commitFileChange.mockResolvedValue({
      status: "ok",
      data: { path: origin.slice("/repo/".length), kind: "added", oldPath: null },
    });
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "first\nsecond\nthird", extensions: [blameSlot()] }),
    });
    await toggleAnnotations(view, "/repo/src/main.py");
    const firstLine = [...view.dom.querySelectorAll<HTMLElement>(".cm-vcs-blame .cm-gutterElement")].find((el) =>
      el.querySelector(`[data-commit="${sha}"]`),
    )!;
    fireEvent.contextMenu(firstLine);
    const items = mocks.menu.mock.calls[0]![1] as { label?: string; run?: () => void }[];
    expect(items.map((i) => i.label)).toEqual([
      "Close Annotations",
      "Show Diff",
      "Copy Revision Number",
      undefined,
      "Annotate at Revision…",
      "Annotate Revision",
      "Annotate Previous Revision",
      "Show Commit in Git Log",
      "Ignore This Commit",
      "Options",
    ]);

    items[1]!.run!();
    await vi.waitFor(() => expect(mocks.openDiff).toHaveBeenCalled());
    expect(mocks.log).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ follow: true }));
    expect(mocks.commitFileChange).toHaveBeenCalledWith("/repo", sha, origin.slice("/repo/".length));
    expect(mocks.openDiff).toHaveBeenCalledWith(
      expect.objectContaining({
        path: origin,
        left: expect.objectContaining({ label: "(does not exist)" }),
        right: expect.objectContaining({ type: "rev", rev: sha }),
      }),
      { preview: false },
    );
  });

  it.each([
    [undefined, "/repo/src/main.py"],
    ["/repo/src/original.py", "/repo/src/original.py"],
  ])("annotates the file as of the line's commit (origin %s)", async (originPath, revisionPath) => {
    mocks.blame.mockResolvedValue({ status: "ok", data: lines.map((line) => ({ ...line, originPath })) });
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "first\nsecond\nthird", extensions: [blameSlot()] }),
    });
    await toggleAnnotations(view, "/repo/src/main.py");
    const firstLine = [...view.dom.querySelectorAll<HTMLElement>(".cm-vcs-blame .cm-gutterElement")].find((el) =>
      el.querySelector(`[data-commit="${sha}"]`),
    )!;
    fireEvent.contextMenu(firstLine);
    const items = mocks.menu.mock.calls[0]![1] as { label?: string; run?: () => void }[];
    mocks.log.mockClear();
    items.find((i) => i.label === "Annotate Revision")!.run!();
    await vi.waitFor(() => expect(mocks.openDiff).toHaveBeenCalled());
    expect(mocks.log).not.toHaveBeenCalled();
    expect(mocks.openDiff).toHaveBeenCalledWith(
      {
        path: "/repo/src/main.py",
        left: { type: "rev", rev: sha, label: sha.slice(0, 8), path: revisionPath },
        right: { type: "worktree" },
        annotateLeft: true,
      },
      { preview: false },
    );
  });

  it("draws the lines of the file's current revision bold, as IDEA does", async () => {
    let resolveLog!: (r: unknown) => void;
    const log = new Promise((r) => (resolveLog = r));
    mocks.log.mockReturnValueOnce(log);
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "first\nsecond\nthird", extensions: [blameSlot()] }),
    });
    const current = (v: EditorView) =>
      [...v.dom.querySelectorAll<HTMLElement>(".cm-vcs-blame [data-commit].cm-vcs-blame-current")].map(
        (el) => el.dataset.commit,
      );
    await toggleAnnotations(view, "/repo/src/main.py");
    // The gutter shows before the file's last commit is known.
    expect(view.dom.querySelectorAll(`.cm-vcs-blame [data-commit="${sha}"]`).length).toBe(2);
    expect(current(view)).toEqual([]);
    await act(async () => resolveLog({ status: "ok", data: [fullCommit] }));
    expect(current(view)).toEqual([sha, sha]);
    expect(mocks.log).toHaveBeenCalledWith(
      "/repo",
      expect.objectContaining({ branch: "HEAD", path: "/repo/src/main.py", limit: 1 }),
    );

    // A new HEAD commit to the file moves the bold lines.
    mocks.log.mockResolvedValue({ status: "ok", data: [{ ...fullCommit, id: otherSha }] });
    await act(async () => {
      useVcs.setState({ branch: { head: "main", headCommit: "next" } as never });
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(current(view)).toEqual([otherSha]);

    // A historical annotation marks the last commit to the file at that revision, not at HEAD.
    const historical = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "one\ntwo\nthree", extensions: [blameSlot()] }),
    });
    try {
      mocks.log.mockClear();
      await toggleAnnotations(historical, "/repo/src/old.py", "one\ntwo\nthree", sha);
      await act(async () => {});
      expect(mocks.log).toHaveBeenCalledWith(
        "/repo",
        expect.objectContaining({ branch: sha, path: "/repo/src/old.py", limit: 1 }),
      );
      expect(current(historical)).toEqual([otherSha]);
    } finally {
      historical.destroy();
    }
  });

  it("offers no Ignore This Commit in a Subversion working copy, which has no list of revisions to skip (Review #2)", async () => {
    useVcs.setState({ kinds: { "/repo": "subversion" } });
    try {
      view = new EditorView({
        parent: document.body,
        state: EditorState.create({ doc: "first\nsecond\nthird", extensions: [blameSlot()] }),
      });
      await toggleAnnotations(view, "/repo/src/main.py");
      const firstLine = [...view.dom.querySelectorAll<HTMLElement>(".cm-vcs-blame .cm-gutterElement")].find((el) =>
        el.querySelector(`[data-commit="${sha}"]`),
      )!;
      fireEvent.contextMenu(firstLine);
      const labels = (mocks.menu.mock.calls[0]![1] as { label?: string }[]).map((i) => i.label);
      expect(labels).toContain("Annotate Revision");
      expect(labels).not.toContain("Ignore This Commit");
    } finally {
      useVcs.setState({ kinds: {} });
    }
  });

  it("offers no Show Diff on a line that is not committed yet", async () => {
    const zero = "0".repeat(40);
    mocks.blame.mockResolvedValue({
      status: "ok",
      data: [{ commit: zero, author: "Not Committed Yet", timeMs: 0, summary: "" }, lines[0]],
    });
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "edited\nsecond", extensions: [blameSlot()] }),
    });
    await toggleAnnotations(view, "/repo/src/main.py");
    const edited = [...view.dom.querySelectorAll<HTMLElement>(".cm-vcs-blame .cm-gutterElement")].find((el) =>
      el.querySelector('[title="Not committed yet"]'),
    )!;
    fireEvent.contextMenu(edited);
    const items = mocks.menu.mock.calls[0]![1] as { label?: string }[];
    expect(items.map((i) => i.label)).toEqual(["Close Annotations", "Options"]);
  });
});

describe("commit tints", () => {
  const at = (daysAgo: number) => Date.now() - daysAgo * 86_400_000;
  // The outer blend is the tint strength; a hue between two palette colours has a `color-mix` of
  // its own inside, so match the argument before `--bg-editor-gutter`, not the first percentage.
  const strengthOf = (css: string) => Number(/(\d+)%, var\(--bg-editor-gutter\)/.exec(css)![1]);
  const lines = (days: number[]) => days.map((d, i) => ({ commit: `${i + 1}`.padEnd(40, "a"), timeMs: at(d) }));

  it("tints every commit at one strength, so the hue alone tells them apart", () => {
    // Eleven commits put the old parity rule into its alternate branch (24%), which made
    // neighbouring commits differ in weight as well as hue.
    const bgs = commitBackgrounds(lines(Array.from({ length: 11 }, (_, i) => 400 - i * 30)));
    expect(new Set([...bgs.values()].map(strengthOf)).size).toBe(1);
    // The hues still differ, which is what makes a commit identifiable.
    expect(new Set(bgs.values()).size).toBe(11);
  });

  it("gives a file with a single commit the same strength", () => {
    const bgs = commitBackgrounds(lines([30]));
    expect(bgs.size).toBe(1);
    expect(strengthOf([...bgs.values()][0]!)).toBe(40);
  });

  it("leaves uncommitted lines out", () => {
    const bgs = commitBackgrounds([
      { commit: "0".repeat(40), timeMs: 0 },
      { commit: "a".repeat(40), timeMs: at(10) },
    ]);
    expect(bgs.has("0".repeat(40))).toBe(false);
    expect(bgs.size).toBe(1);
  });
});

describe("annotate Options", () => {
  type Item = { label?: string; checked?: boolean; disabled?: boolean; run?: () => void; submenu?: Item[] };

  beforeEach(() => {
    localStorage.clear();
    useAnnotateColumns.setState(readAnnotateColumns());
    useAnnotateNames.setState({ names: readAnnotateNames() });
    useAnnotateColors.setState({ colors: readAnnotateColors() });
  });

  async function annotated(doc = "first\nsecond\nthird") {
    const v = new EditorView({ parent: document.body, state: EditorState.create({ doc, extensions: [blameSlot()] }) });
    await toggleAnnotations(v, "/repo/src/main.py");
    return v;
  }

  function options(v: EditorView): Item[] {
    mocks.menu.mockClear();
    fireEvent.contextMenu(v.dom.querySelector(".cm-vcs-blame .cm-gutterElement [data-commit]")!);
    const items = mocks.menu.mock.calls[0]![1] as Item[];
    return items.find((i) => i.label === "Options")!.submenu!;
  }

  const hidden = (v: EditorView) =>
    ["date", "author", "revision"].filter((c) => v.dom.classList.contains(`cm-vcs-blame-hide-${c}`));

  it("prints Today/Yesterday in the date cell when pretty formatting is on", async () => {
    const today = Date.now();
    const yesterday = today - 86_400_000;
    const recentLines: BlameLine[] = [
      { commit: sha, author: "Aleks Zlateski", timeMs: today, summary: "today" },
      { commit: otherSha, author: "Dan Crankshaw", timeMs: yesterday, summary: "yesterday" },
    ];
    mocks.blame.mockResolvedValue({ status: "ok", data: recentLines });
    useProject.setState({ settings: { general: { dateFormat: { pretty: true } } } });
    const created = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "first\nsecond\nthird", extensions: [blameSlot()] }),
    });
    view = created;
    await toggleAnnotations(created, "/repo/src/main.py");
    const cell = (commit: string) =>
      created.dom.querySelector<HTMLElement>(`.cm-vcs-blame [data-commit="${commit}"] .cm-vcs-blame-date`)?.textContent;
    expect(cell(sha)).toBe("Today");
    expect(cell(otherSha)).toBe("Yesterday");
  });

  it("shows date and author by default and adds the revision from Options", async () => {
    view = await annotated();
    expect(
      options(view)
        .slice(0, 3)
        .map((i) => [i.label, i.checked]),
    ).toEqual([
      ["Date", true],
      ["Author", true],
      ["Revision", false],
    ]);
    expect(hidden(view)).toEqual(["revision"]);
    expect(view.dom.querySelector(`[data-commit="${sha}"] .cm-vcs-blame-revision`)?.textContent).toBe("f122f5af");

    act(() => options(view!)[2]!.run!());
    expect(hidden(view)).toEqual([]);
    expect(
      options(view)
        .slice(0, 3)
        .map((i) => i.checked),
    ).toEqual([true, true, true]);

    act(() => options(view!)[1]!.run!());
    expect(hidden(view)).toEqual(["author"]);
  });

  it("keeps the last shown column", async () => {
    view = await annotated();
    act(() => options(view!)[1]!.run!());
    const last = options(view);
    expect(last.slice(0, 3).map((i) => [i.checked, i.disabled])).toEqual([
      [true, true],
      [false, false],
      [false, false],
    ]);
    act(() => last[0]!.run!());
    expect(hidden(view)).toEqual(["author", "revision"]);
  });

  it("updates every annotated editor and remembers the choice", async () => {
    view = await annotated();
    const other = await annotated("a\nb\nc");
    try {
      act(() => options(view!)[0]!.run!());
      expect(hidden(other)).toEqual(["date", "revision"]);
      expect(JSON.parse(localStorage.getItem("openidea.vcs.annotateColumns")!)).toEqual({
        date: false,
        author: true,
        revision: false,
      });
      expect(readAnnotateColumns()).toEqual({ date: false, author: true, revision: false });
    } finally {
      other.destroy();
    }
  });

  it("follows a choice made in another window", async () => {
    view = await annotated();
    localStorage.setItem("openidea.vcs.annotateColumns", '{"date":true,"author":false,"revision":true}');
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "openidea.vcs.annotateColumns" }));
    });
    expect(hidden(view)).toEqual(["author"]);
    expect(
      options(view)
        .slice(0, 3)
        .map((i) => i.checked),
    ).toEqual([true, false, true]);
  });

  it("falls back to the defaults for a stored value it cannot use", () => {
    const defaults = { date: true, author: true, revision: false };
    for (const raw of ["{", "[]", "null", '"x"', '{"date":false,"author":false,"revision":false}']) {
      localStorage.setItem("openidea.vcs.annotateColumns", raw);
      expect(readAnnotateColumns()).toEqual(defaults);
    }
    localStorage.setItem("openidea.vcs.annotateColumns", '{"date":"no","revision":true}');
    expect(readAnnotateColumns()).toEqual({ date: true, author: true, revision: true });
  });

  it("refreshes current and historical editors with the saved Git options", async () => {
    const annotate = { ignoreWhitespace: true, movement: "none" };
    mocks.settingsSet.mockImplementation(async (_scope, key: string, value: string) => {
      if (key.endsWith("ignoreWhitespace")) annotate.ignoreWhitespace = JSON.parse(value);
      else annotate.movement = JSON.parse(value);
      return { status: "ok", data: { vcs: { git: { annotate: { ...annotate } } } } };
    });
    view = await annotated();
    const historical = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "one\ntwo\nthree", extensions: [blameSlot()] }),
    });
    const historyPath = "/repo/src/old.py";
    try {
      await toggleAnnotations(historical, historyPath, "one\ntwo\nthree", sha);
      const labels = () =>
        options(view!)
          .slice(-3)
          .map(({ checked }) => checked);
      const toggle = async (label: string) => {
        await act(async () => {
          await options(view!).find((item) => item.label === label)!.run!();
          await vi.advanceTimersByTimeAsync(20);
        });
      };
      expect(labels()).toEqual([true, false, false]);
      await toggle("Ignore Whitespaces");
      expect(labels()).toEqual([false, false, false]);
      expect(mocks.settingsSet).toHaveBeenLastCalledWith("global", "vcs.git.annotate.ignoreWhitespace", "false");
      await toggle("Detect Movements Across Files");
      expect(labels()).toEqual([false, true, true]);
      expect(mocks.blame.mock.calls.slice(-2)).toEqual([
        ["/repo/src/main.py", null, null],
        [historyPath, "one\ntwo\nthree", sha],
      ]);
      await toggle("Detect Movements Across Files");
      expect(labels()).toEqual([false, true, false]);
      await toggle("Detect Movements Within File");
      expect(labels()).toEqual([false, false, false]);
    } finally {
      historical.destroy();
    }
  });

  const authors = (v: EditorView) =>
    [...v.dom.querySelectorAll(`[data-commit="${sha}"], [data-commit="${otherSha}"]`)].map(
      (el) => el.querySelector(".cm-vcs-blame-author")!.textContent,
    );

  const pick = async (item: Item) => {
    await act(async () => {
      item.run!();
      await vi.advanceTimersByTimeAsync(20);
    });
  };

  it("shows last names by default and switches every annotated editor from Options › Names", async () => {
    view = await annotated();
    const historical = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "one\ntwo\nthree", extensions: [blameSlot()] }),
    });
    try {
      await toggleAnnotations(historical, "/repo/src/old.py", "one\ntwo\nthree", sha);
      const names = options(view).find((i) => i.label === "Names")!.submenu!;
      expect(names.map((i) => [i.label, i.checked])).toEqual([
        ["Initials", false],
        ["Last Name", true],
        ["First Name", false],
        ["Full Name", false],
      ]);
      expect(authors(view)).toEqual(["Zlateski", "Zlateski", "Crankshaw"]);

      await pick(names[0]!);
      expect(authors(view)).toEqual(["AZ", "AZ", "DC"]);
      expect(authors(historical)).toEqual(["AZ", "AZ", "DC"]);
      expect(mocks.blame.mock.calls.slice(-2)).toEqual([
        ["/repo/src/main.py", null, null],
        ["/repo/src/old.py", "one\ntwo\nthree", sha],
      ]);
      expect(localStorage.getItem("openidea.vcs.annotateNames")).toBe("initials");
      expect(readAnnotateNames()).toBe("initials");
      const next = options(view).find((i) => i.label === "Names")!.submenu!;
      expect(next.map((i) => i.checked)).toEqual([true, false, false, false]);

      await pick(next[1]!);
      expect(authors(view)).toEqual(["Zlateski", "Zlateski", "Crankshaw"]);
      await pick(next[2]!);
      expect(authors(view)).toEqual(["Aleks", "Aleks", "Dan"]);
      await pick(next[3]!);
      expect(authors(view)).toEqual(["Aleks Zlateski", "Aleks Zlateski", "Dan Crankshaw"]);
    } finally {
      historical.destroy();
    }
  });

  it("follows a Names choice made in another window and ignores values it cannot use", async () => {
    view = await annotated();
    localStorage.setItem("openidea.vcs.annotateNames", "firstName");
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "openidea.vcs.annotateNames" }));
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(authors(view)).toEqual(["Aleks", "Aleks", "Dan"]);
    const blames = mocks.blame.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "openidea.vcs.annotateNames" }));
      await vi.advanceTimersByTimeAsync(20);
    });
    await pick(options(view).find((i) => i.label === "Names")!.submenu![2]!);
    expect(mocks.blame.mock.calls.length).toBe(blames);
    for (const raw of ["", "LASTNAME", "email", '"initials"']) {
      localStorage.setItem("openidea.vcs.annotateNames", raw);
      expect(readAnnotateNames()).toBe("lastName");
    }
  });

  it("tints by commit order by default and switches every annotated editor from Options › Colors", async () => {
    const thirdSha = "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b";
    mocks.blame.mockResolvedValue({
      status: "ok",
      data: [...lines, { commit: thirdSha, author: "Dan Crankshaw", timeMs: Date.UTC(2024, 1, 1), summary: "Older" }],
    });
    view = await annotated("first\nsecond\nthird\nfourth");
    const historical = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "one\ntwo\nthree\nfour", extensions: [blameSlot()] }),
    });
    const bg = (v: EditorView, commit: string) =>
      v.dom.querySelector<HTMLElement>(`.cm-vcs-blame [data-commit="${commit}"]`)!.style.getPropertyValue("--blame-bg");
    try {
      await toggleAnnotations(historical, "/repo/src/old.py", "one\ntwo\nthree\nfour", sha);
      const colors = options(view).find((i) => i.label === "Colors")!.submenu!;
      expect(colors.map((i) => [i.label, i.checked])).toEqual([
        ["Author", false],
        ["Order", true],
        ["Hide", false],
      ]);
      const order = [sha, otherSha, thirdSha].map((c) => bg(view!, c));
      expect(new Set(order).size).toBe(3);

      await pick(colors[0]!);
      for (const v of [view, historical]) {
        expect(bg(v, otherSha)).toBeTruthy();
        expect(bg(v, otherSha)).toBe(bg(v, thirdSha));
        expect(bg(v, sha)).not.toBe(bg(v, otherSha));
      }
      // IDEA hands sorted authors the palette colours in turn: Aleks the first, Dan the second.
      expect(bg(view, sha)).toContain("--project-color-5");
      expect(bg(view, otherSha)).toContain("--project-color-7");
      expect(localStorage.getItem("openidea.vcs.annotateColors")).toBe("author");
      expect(
        options(view)
          .find((i) => i.label === "Colors")!
          .submenu!.map((i) => i.checked),
      ).toEqual([true, false, false]);

      await pick(colors[2]!);
      for (const v of [view, historical]) expect([sha, otherSha, thirdSha].map((c) => bg(v, c))).toEqual(["", "", ""]);

      localStorage.setItem("openidea.vcs.annotateColors", "order");
      await act(async () => {
        window.dispatchEvent(new StorageEvent("storage", { key: "openidea.vcs.annotateColors" }));
        await vi.advanceTimersByTimeAsync(20);
      });
      expect([sha, otherSha, thirdSha].map((c) => bg(view!, c))).toEqual(order);
      for (const raw of ["", "ORDER", "none", '"author"']) {
        localStorage.setItem("openidea.vcs.annotateColors", raw);
        expect(readAnnotateColors()).toBe("order");
      }
    } finally {
      historical.destroy();
    }
  });

  it("shortens names as IDEA does", () => {
    const all = (author: string) =>
      (["initials", "lastName", "firstName", "fullName"] as const).map((t) => shortAuthorName(author, t));
    expect(all("Aleks Zlateski")).toEqual(["AZ", "Zlateski", "Aleks", "Aleks Zlateski"]);
    expect(all("Vasya S. Pupkin <vasya.pupkin@example.com>")).toEqual(["VSP", "Pupkin", "Vasya", "Vasya S. Pupkin"]);
    expect(all("Vasya <vasya.pupkin@example.com> Pupkin")).toEqual(["VP", "Pupkin", "Vasya", "Vasya Pupkin"]);
    expect(all("<vasya.pupkin@example.com>")).toEqual(["VP", "Pupkin", "Vasya", "vasya.pupkin@example.com"]);
    expect(all("john.smith@example.com")).toEqual(["JS", "Smith", "John", "john.smith@example.com"]);
    // Only names taken from an email split on delimiters and get capitalized.
    expect(all("Jean-Luc picard")).toEqual(["JLP", "picard", "Jean-Luc", "Jean-Luc picard"]);
    expect(all("mary_ann-lee")).toEqual(["MAL", "mary_ann-lee", "mary_ann-lee", "mary_ann-lee"]);
    expect(all("  dependabot[bot] ")).toEqual(["D", "dependabot[bot]", "dependabot[bot]", "dependabot[bot]"]);
    expect(all("   ")).toEqual(["", "", "", ""]);
  });

  it("leaves the editor's classes alone once annotations are closed", async () => {
    view = await annotated();
    await toggleAnnotations(view, "/repo/src/main.py");
    expect(hidden(view)).toEqual([]);
    act(() => useAnnotateColumns.setState({ date: false, author: true, revision: true }));
    expect(hidden(view)).toEqual([]);
  });
});
