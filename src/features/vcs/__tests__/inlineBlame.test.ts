import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  WidgetType,
  activateHover,
  closeHoverTooltips,
  hasHoverTooltips,
} from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import type { BlameLine, FileStatus, Settings } from "@/bindings";
import { HEAVY_LIMIT, _emitEditorEvent, viewShown } from "@/editor/api";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useI18n } from "@/platform/i18n";
import {
  formatInlineBlame,
  inlineBlame,
  inlineBlameSegments,
  inlineBlameTheme,
  relativeBlameDate,
} from "../inlineBlame";
import { schedulePathsRefresh, useVcs, type RepoHead } from "../store";

const mocks = vi.hoisted(() => ({ blame: vi.fn(), file: vi.fn(), log: vi.fn(), action: vi.fn() }));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: mocks.action,
}));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: { ...actual.commands, vcsBlame: mocks.blame, vcsFileAt: mocks.file, vcsLog: mocks.log },
  };
});

const now = Date.UTC(2026, 10, 2, 12);
const alice: BlameLine = {
  commit: "a".repeat(40),
  author: "Alice Smith",
  timeMs: now - 86400_000,
  summary: "First line",
};
const bob: BlameLine = { commit: "b".repeat(40), author: "Bob Jones", timeMs: now - 3600_000, summary: "Second line" };
const uncommitted: BlameLine = { commit: "0".repeat(40), author: "Not Committed Yet", timeMs: now, summary: "" };
const ctx = { doc: 1, path: "/repo/file.ts", language: "typescript", uiMode: null, readOnly: false };
let view: EditorView | undefined;

function settings(enabled: boolean, clickable = true) {
  useProject.setState({
    settings: { vcs: { git: { inlineBlame: enabled, inlineBlameClickable: clickable } } } as Settings,
  });
}

/** Presses the primary button on the label; jsdom has no layout, so the click resolves to `pos`
    the way a browser resolves a point past the line end. */
function pressLabel(v: EditorView, pos: number) {
  vi.spyOn(v, "posAndSideAtCoords").mockReturnValue({ pos, assoc: -1 });
  label()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
  document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
}

function editor(doc = "one\ntwo\nthree", context = ctx) {
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc, extensions: [inlineBlame(context)] }),
  });
  return view;
}

const hint = () => view?.dom.querySelector<HTMLElement>(".cm-vcs-inline-blame");
/** The out-of-flow, absolutely positioned label; the anchor itself is zero-width. */
const label = () => hint()?.firstElementChild as HTMLElement | null;
const tick = () => vi.advanceTimersByTimeAsync(300);
/** The hover belongs to the label: put the pointer on the inner box (the anchor is zero-width). */
const hoverLabel = (v: EditorView, pos: number) => {
  label()!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
  activateHover(v, pos, 1);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.clearAllMocks();
  useI18n.setState({ locale: "en", texts: {} });
  settings(true);
  useVcs.setState({ available: true, roots: ["/repo"], statusLoaded: true, byPath: new Map(), version: 0 });
  mocks.file.mockResolvedValue({ status: "ok", data: "one\ntwo\nthree" });
  // Reset, not cleared: a failed test must not leave its held answer to the next one.
  mocks.blame.mockReset().mockResolvedValue({ status: "ok", data: [alice, bob, uncommitted] });
});

afterEach(() => {
  view?.destroy();
  view = undefined;
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

describe("inline blame formatting", () => {
  it("formats authors, relative dates, summaries and missing dates", () => {
    expect(formatInlineBlame(alice, now)).toBe("Alice Smith, 1 day ago · First line");
    expect(formatInlineBlame({ ...bob, timeMs: null, summary: "Long\nmessage" }, now)).toBe("Bob Jones · Long message");
    expect(formatInlineBlame(uncommitted, now)).toBe("You, now · Uncommitted changes");
    expect(relativeBlameDate(now + 1000, now)).toBe("now");
    expect(relativeBlameDate(now - 120_000, now)).toBe("2 minutes ago");
    expect(relativeBlameDate(now - 400 * 86400_000, now)).toBe("1 year ago");
  });

  it("splits into colourable segments that join back into the original text", () => {
    const joined = (line: Parameters<typeof inlineBlameSegments>[0]) =>
      inlineBlameSegments(line, now)
        .map((s) => s.text)
        .join("");
    expect(joined(alice)).toBe(formatInlineBlame(alice, now));
    expect(joined({ ...bob, timeMs: null, summary: "Long\nmessage" })).toBe("Bob Jones · Long message");
    expect(joined(uncommitted)).toBe("You, now · Uncommitted changes");
    expect(inlineBlameSegments(alice, now)).toEqual([
      { text: "Alice Smith, ", key: "author" },
      { text: "1 day ago · ", key: "date" },
      { text: "First line", key: "subject" },
    ]);
    expect(inlineBlameSegments({ ...bob, summary: "Change subject (#feature-12)" }, now)).toEqual([
      { text: "Bob Jones, ", key: "author" },
      { text: "1 hour ago · ", key: "date" },
      { text: "Change subject", key: "subject" },
      { text: " (#feature-12)", key: "issue" },
    ]);
  });
});

describe("current line decoration", () => {
  it("debounces caret moves and reuses blame for the same document version", async () => {
    const v = editor();
    await vi.advanceTimersByTimeAsync(299);
    expect(mocks.blame).not.toHaveBeenCalled();
    v.dispatch({ selection: { anchor: 4 } });
    await vi.advanceTimersByTimeAsync(299);
    expect(mocks.blame).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(hint()?.textContent).toContain("Bob Jones");
    v.dispatch({ selection: { anchor: 0 } });
    expect(hint()).toBeNull();
    // The document's blame is already loaded, so the new line shows without the
    // 300 ms debounce that protects a git call (#3396).
    await vi.advanceTimersByTimeAsync(0);
    expect(hint()?.textContent).toContain("Alice Smith");
    expect(mocks.blame).toHaveBeenCalledTimes(1);
    expect(mocks.file).toHaveBeenCalledTimes(1);
    expect(hint()?.contentEditable).toBe("false");
    expect(label()?.className).toBe("cm-vcs-inline-blame-inner");
    expect([...label()!.querySelectorAll("span")].map((s) => s.className)).toEqual([
      "cm-vcs-inline-blame-author",
      "cm-vcs-inline-blame-date",
      "cm-vcs-inline-blame-subject",
    ]);
    // The inner box is the pointer-hit region; the zero-width anchor is not interactive.
    expect(label()?.getAttribute("role")).toBe("button");
    label()!.click();
    expect(mocks.action).toHaveBeenCalledWith("vcs.showCommit", {
      id: alice.commit,
      path: "/repo/file.ts",
      file: "/repo/file.ts",
    });
  });

  it("still debounces the git call after an edit (#3396)", async () => {
    const v = editor();
    await tick();
    mocks.blame.mockClear();
    // The new line is one HEAD has, so only git can tell whether it is committed.
    v.dispatch({ changes: { from: 0, insert: "two\n" } });
    await vi.advanceTimersByTimeAsync(299);
    expect(mocks.blame).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.blame).toHaveBeenCalledTimes(1);
  });

  it("uses only the primary selection and hides multiline selections", async () => {
    const v = editor();
    v.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(4)], 1) });
    await tick();
    expect(hint()?.textContent).toContain("Bob Jones");
    v.dispatch({ selection: { anchor: 0, head: 5 } });
    await tick();
    expect(hint()).toBeNull();
    v.dispatch({ selection: { anchor: 4, head: 6 } });
    await tick();
    expect(hint()?.textContent).toContain("Bob Jones");
  });

  it("loads and caches the full commit message on hover and closes it on caret movement", async () => {
    const message = "First line\n\nThe complete commit body.";
    mocks.log.mockResolvedValue({ status: "ok", data: [{ message }] });
    const v = editor();
    await tick();
    hoverLabel(v, 3);
    await vi.advanceTimersByTimeAsync(0);
    expect(hasHoverTooltips(v.state)).toBe(true);
    const tooltip = v.dom.querySelector(".cm-vcs-inline-blame-tooltip");
    expect(tooltip?.textContent).toContain(message);
    expect(tooltip?.textContent).toContain(alice.author);
    expect(tooltip?.textContent).toContain(alice.commit);
    expect(tooltip?.textContent).toContain(new Date(alice.timeMs!).toLocaleString());
    v.dispatch({ effects: closeHoverTooltips });
    hoverLabel(v, 3);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.log).toHaveBeenCalledTimes(1);
    expect(mocks.log).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ limit: 1, listOnly: true }));
    v.dispatch({ selection: { anchor: 4 } });
    expect(hasHoverTooltips(v.state)).toBe(false);
  });

  it("closes an open tooltip when the setting is disabled", async () => {
    mocks.log.mockResolvedValue({ status: "ok", data: [{ message: "Full message" }] });
    const v = editor();
    await tick();
    hoverLabel(v, 3);
    await vi.advanceTimersByTimeAsync(0);
    expect(hasHoverTooltips(v.state)).toBe(true);
    settings(false);
    expect(hasHoverTooltips(v.state)).toBe(false);
  });

  it("keeps the commit tooltip closed when the pointer is on a line-end lens, not the label", async () => {
    mocks.log.mockResolvedValue({ status: "ok", data: [{ message: "Full message" }] });
    const v = editor();
    await tick();
    // A plugin lens shares the blame's line-end offset; hovering it must not open the blame.
    const lens = document.createElement("span");
    lens.className = "cm-plugin-lens";
    v.dom.querySelector(".cm-line")!.appendChild(lens);
    lens.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    activateHover(v, 3, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(hasHoverTooltips(v.state)).toBe(false);
    expect(mocks.log).not.toHaveBeenCalled();
    // Moving onto the label itself still opens it.
    hoverLabel(v, 3);
    await vi.advanceTimersByTimeAsync(0);
    expect(hasHoverTooltips(v.state)).toBe(true);
  });

  it("refetches edits, saves and VCS refreshes", async () => {
    const v = editor();
    await tick();
    mocks.blame.mockResolvedValue({ status: "ok", data: [uncommitted, bob, uncommitted] });
    v.dispatch({ changes: { from: 0, insert: "two\n" } });
    expect(hint()).toBeNull();
    await tick();
    expect(mocks.blame).toHaveBeenLastCalledWith(ctx.path, "two\none\ntwo\nthree", null);
    expect(hint()?.textContent).toBe("You, now · Uncommitted changes");
    _emitEditorEvent({ type: "docSaved", doc: 1, path: ctx.path });
    await tick();
    useVcs.setState({ version: 1 });
    await tick();
    expect(mocks.blame).toHaveBeenCalledTimes(4);
  });

  describe("repository refreshes", () => {
    const refreshed = () => useVcs.setState((s) => ({ version: s.version + 1 }));
    const head = (headCommit: string) =>
      useVcs.setState({ heads: { "/repo": { head: "main", headCommit, shallow: false } as RepoHead } });
    /** Holds the next blame back, so a test sees what is shown while it runs. */
    function holdBlame() {
      let resolve!: (result: unknown) => void;
      mocks.blame.mockReturnValueOnce(new Promise((done) => (resolve = done)));
      return resolve;
    }

    beforeEach(() => {
      useVcs.setState({ roots: ["/repo", "/other"] });
      head("1".repeat(40));
    });

    it("keeps the label until the new blame arrives", async () => {
      editor();
      await tick();
      const resolve = holdBlame();
      refreshed();
      expect(hint()?.textContent).toContain("Alice Smith");
      await tick();
      expect(hint()?.textContent).toContain("Alice Smith");
      resolve({ status: "ok", data: [bob] });
      await vi.advanceTimersByTimeAsync(0);
      expect(hint()?.textContent).toContain("Bob Jones");
    });

    it("follows a change in another repository, whose file blame.ignoreRevsFile may name", async () => {
      const statusPaths = vi.spyOn(commands, "vcsStatusPaths").mockResolvedValue({ status: "ok", data: [] });
      onTestFinished(() => statusPaths.mockRestore());
      useVcs.setState({ unavailableRoots: [], status: [] });
      editor();
      await tick();
      mocks.blame.mockResolvedValue({ status: "ok", data: [bob] });
      schedulePathsRefresh(["/other/ignored-revs"], 0);
      await vi.advanceTimersByTimeAsync(299);
      expect(hint()?.textContent).toContain("Alice Smith");
      await vi.advanceTimersByTimeAsync(1);
      expect(hint()?.textContent).toContain("Bob Jones");
    });

    it("replaces the label while refreshes keep coming faster than the delay", async () => {
      editor();
      await tick();
      mocks.blame.mockResolvedValue({ status: "ok", data: [bob] });
      const timer = setInterval(refreshed, 100);
      await vi.advanceTimersByTimeAsync(1350);
      clearInterval(timer);
      expect(hint()?.textContent).toContain("Bob Jones");
    });

    it("keeps the label when the file is saved, and blames again", async () => {
      editor();
      await tick();
      _emitEditorEvent({ type: "docSaved", path: ctx.path } as never);
      expect(hint()?.textContent).toContain("Alice Smith");
      await tick();
      expect(mocks.blame).toHaveBeenCalledTimes(2);
    });

    it("drops the label at once when HEAD moved", async () => {
      editor();
      await tick();
      holdBlame();
      head("2".repeat(40));
      refreshed();
      expect(hint()).toBeNull();
      await tick();
      expect(mocks.blame).toHaveBeenCalledTimes(2);
    });

    it("drops the label at once when the file leaves the repository", async () => {
      editor();
      await tick();
      useVcs.setState({ roots: ["/other"] });
      refreshed();
      expect(hint()).toBeNull();
    });

    it("drops the label when the new blame fails or has no entry for the line", async () => {
      editor();
      await tick();
      mocks.blame.mockRejectedValueOnce(new Error("gone"));
      refreshed();
      await tick();
      expect(hint()).toBeNull();
      refreshed();
      await tick();
      expect(hint()?.textContent).toContain("Alice Smith");
      mocks.blame.mockResolvedValueOnce({ status: "ok", data: [] });
      refreshed();
      await tick();
      expect(hint()).toBeNull();
    });

    it("drops the label when the file is no longer tracked", async () => {
      editor();
      await tick();
      const untracked = { path: ctx.path, relPath: "file.ts", staged: null, unstaged: "untracked", renamedFrom: null };
      useVcs.setState({ byPath: new Map([[ctx.path, untracked as FileStatus]]) });
      expect(hint()).toBeNull();
      refreshed();
      await tick();
      expect(hint()).toBeNull();
    });

    it.each<[string, (v: EditorView) => void]>([
      ["the caret moves", (v) => v.dispatch({ selection: { anchor: 4 } })],
      ["the line changes", (v) => v.dispatch({ changes: { from: 0, insert: "x" } })],
      ["the setting goes off", () => settings(false)],
      ["HEAD moves", () => head("2".repeat(40))],
    ])("drops the label and the running blame when %s", async (_, change) => {
      const v = editor();
      await tick();
      const resolve = holdBlame();
      refreshed();
      await tick();
      expect(mocks.blame).toHaveBeenCalledTimes(2);
      expect(hint()?.textContent).toContain("Alice Smith");
      change(v);
      expect(hint()).toBeNull();
      resolve({ status: "ok", data: [alice, alice, alice] });
      await vi.advanceTimersByTimeAsync(0);
      expect(hint()).toBeNull();
    });

    it("drops the label when HEAD moves with a request scheduled, before the refresh ends", async () => {
      editor();
      await tick();
      refreshed();
      await vi.advanceTimersByTimeAsync(290);
      holdBlame();
      head("2".repeat(40));
      expect(hint()).toBeNull();
      await vi.advanceTimersByTimeAsync(20);
      refreshed();
      await tick();
      expect(hint()).toBeNull();
    });

    it("shows a newer blame at once and keeps it when the slow one before it arrives", async () => {
      editor();
      await tick();
      const resolve = holdBlame();
      refreshed();
      await tick();
      mocks.blame.mockResolvedValue({ status: "ok", data: [bob] });
      refreshed();
      refreshed();
      await tick();
      expect(hint()?.textContent).toContain("Bob Jones");
      resolve({ status: "ok", data: [{ ...alice, author: "Alice Old" }] });
      await vi.advanceTimersByTimeAsync(5000);
      expect(hint()?.textContent).toContain("Bob Jones");
      expect(mocks.blame).toHaveBeenCalledTimes(3);
    });

    it("does not blame for a file read in HEAD that a refresh overtook", async () => {
      editor();
      await tick();
      let resolve!: (result: unknown) => void;
      mocks.file.mockReturnValueOnce(new Promise((done) => (resolve = done)));
      refreshed();
      await tick();
      mocks.blame.mockResolvedValue({ status: "ok", data: [bob] });
      refreshed();
      await tick();
      expect(hint()?.textContent).toContain("Bob Jones");
      resolve({ status: "ok", data: "one" });
      await vi.advanceTimersByTimeAsync(0);
      expect(hint()?.textContent).toContain("Bob Jones");
      expect(mocks.blame).toHaveBeenCalledTimes(2);
    });

    it("drops the label when a Subversion change is committed, which moves no HEAD", async () => {
      const modified = { path: ctx.path, relPath: "a.ts", staged: null, unstaged: "modified", renamedFrom: null };
      useVcs.setState({
        kinds: { "/repo": "subversion" },
        byPath: new Map([[ctx.path, modified as unknown as FileStatus]]),
      });
      onTestFinished(() => useVcs.setState({ kinds: {} }));
      editor();
      await tick();
      expect(hint()).not.toBeNull();
      useVcs.setState({ byPath: new Map() });
      expect(hint()).toBeNull();
    });

    it("blames a Subversion copy that keeps its history", async () => {
      const added = { path: ctx.path, relPath: "a.ts", staged: null, unstaged: "added", renamedFrom: null };
      useVcs.setState({
        kinds: { "/repo": "subversion" },
        byPath: new Map([[ctx.path, added as unknown as FileStatus]]),
      });
      onTestFinished(() => useVcs.setState({ kinds: {} }));
      editor();
      await tick();
      expect(hint()?.textContent).toContain("Alice Smith");
    });

    describe("beside a code-vision hint", () => {
      let width = 120;
      const folds = new Compartment();
      class Hint extends WidgetType {
        toDOM() {
          const el = document.createElement("span");
          el.className = "cm-openidea-lensInlineInner";
          el.getBoundingClientRect = () => ({ width }) as DOMRect;
          return el;
        }
      }
      const beside = async () => {
        width = 120;
        const hints = Decoration.set([Decoration.widget({ widget: new Hint(), side: 1 }).range(3)]);
        view = new EditorView({
          parent: document.body,
          state: EditorState.create({
            doc: "one\ntwo\nthree",
            extensions: [inlineBlame(ctx), EditorView.decorations.of(hints), folds.of([])],
          }),
        });
        await tick();
        await vi.advanceTimersByTimeAsync(10);
        expect(label()!.style.left).toBe("calc(3ch + 120px)");
        return view;
      };
      const show = (v: EditorView) => {
        document.body.append(v.dom);
        v.dispatch({ effects: viewShown.of(null) });
      };

      it("asks nothing in a hidden tab and stands clear of the hint once shown", async () => {
        const v = await beside();
        v.dom.remove();
        mocks.blame.mockResolvedValue({ status: "ok", data: [bob] });
        refreshed();
        await vi.advanceTimersByTimeAsync(2000);
        expect(mocks.blame).toHaveBeenCalledTimes(1);
        show(v);
        await vi.advanceTimersByTimeAsync(10);
        expect(hint()?.textContent).toContain("Bob Jones");
        expect(label()!.style.left).toBe("calc(3ch + 120px)");
      });

      it("stands clear of the hint when its tab is hidden while the blame runs", async () => {
        const v = await beside();
        const resolve = holdBlame();
        refreshed();
        await tick();
        v.dom.remove();
        resolve({ status: "ok", data: [bob] });
        await vi.advanceTimersByTimeAsync(10);
        show(v);
        await vi.advanceTimersByTimeAsync(10);
        expect(hint()?.textContent).toContain("Bob Jones");
        expect(label()!.style.left).toBe("calc(3ch + 120px)");
      });

      it("blames without the delay when HEAD moved while its tab was hidden", async () => {
        const v = await beside();
        v.dom.remove();
        mocks.blame.mockResolvedValue({ status: "ok", data: [bob] });
        head("2".repeat(40));
        refreshed();
        await vi.advanceTimersByTimeAsync(2000);
        show(v);
        await vi.advanceTimersByTimeAsync(0);
        expect(hint()?.textContent).toContain("Bob Jones");
      });

      it("measures again on a refresh, as the hint grows with the font", async () => {
        await beside();
        width = 150;
        refreshed();
        await vi.advanceTimersByTimeAsync(310);
        expect(label()!.style.left).toBe("calc(3ch + 150px)");
      });

      it("steps past the hint again when the line is drawn anew", async () => {
        const v = await beside();
        const folded = Decoration.set([Decoration.replace({}).range(0, 7)]);
        v.dispatch({ effects: folds.reconfigure(EditorView.decorations.of(folded)) });
        expect(hint()).toBeNull();
        v.dispatch({ effects: folds.reconfigure([]) });
        await vi.advanceTimersByTimeAsync(10);
        expect(label()!.style.left).toBe("calc(3ch + 120px)");
      });
    });

    it("leaves the same label alone, so its tooltip stays open", async () => {
      const v = editor();
      await tick();
      const drawn = vi.spyOn(v, "dispatch");
      refreshed();
      await tick();
      expect(mocks.blame).toHaveBeenCalledTimes(2);
      expect(drawn).not.toHaveBeenCalled();
    });

    it("blames the new HEAD without waiting for the refresh to end", async () => {
      editor();
      await tick();
      mocks.blame.mockResolvedValue({ status: "ok", data: [bob] });
      head("2".repeat(40));
      await tick();
      expect(hint()?.textContent).toContain("Bob Jones");
    });

    it("shows each slow blame while refreshes keep coming", async () => {
      editor();
      await tick();
      mocks.blame.mockImplementation(async () => {
        await new Promise((done) => setTimeout(done, 650));
        return { status: "ok", data: [bob] };
      });
      const timer = setInterval(refreshed, 250);
      await vi.advanceTimersByTimeAsync(2200);
      expect(hint()?.textContent).toContain("Bob Jones");
      clearInterval(timer);
      await vi.advanceTimersByTimeAsync(5000);
      const asked = mocks.blame.mock.calls.length;
      mocks.blame.mockResolvedValue({ status: "ok", data: [alice] });
      await vi.advanceTimersByTimeAsync(5000);
      expect(mocks.blame).toHaveBeenCalledTimes(asked);
    });

    it("asks again for the new line when the caret moves after a refresh during a request", async () => {
      const v = editor();
      await tick();
      const resolve = holdBlame();
      refreshed();
      await tick();
      refreshed();
      v.dispatch({ selection: { anchor: 4 } });
      mocks.blame.mockResolvedValue({ status: "ok", data: [alice, { ...bob, author: "Bob New" }] });
      await tick();
      expect(hint()?.textContent).toContain("Bob New");
      resolve({ status: "ok", data: [alice, bob] });
      await vi.advanceTimersByTimeAsync(0);
      expect(hint()?.textContent).toContain("Bob New");
    });

    it("opens the commit with the file the new blame names", async () => {
      mocks.blame.mockResolvedValue({ status: "ok", data: [{ ...alice, originPath: "/repo/one.ts" }] });
      editor();
      await tick();
      mocks.blame.mockResolvedValue({ status: "ok", data: [{ ...alice, originPath: "/repo/two.ts" }] });
      refreshed();
      await tick();
      label()!.click();
      label()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      expect(mocks.action.mock.calls.map(([, arg]) => arg.file)).toEqual(["/repo/two.ts", "/repo/two.ts"]);
    });

    it("still follows refreshes after the clickable setting changed with a request scheduled", async () => {
      editor();
      await tick();
      refreshed();
      settings(true, false);
      await tick();
      mocks.blame.mockResolvedValue({ status: "ok", data: [bob] });
      refreshed();
      await tick();
      expect(hint()?.textContent).toContain("Bob Jones");
    });

    it("updates the age of a label it kept", async () => {
      mocks.blame.mockResolvedValue({ status: "ok", data: [{ ...alice, timeMs: now - 60_000 }] });
      editor();
      await tick();
      expect(hint()?.textContent).toContain("1 minute ago");
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      refreshed();
      await tick();
      expect(hint()?.textContent).toContain("6 minutes ago");
    });
  });

  it("discards a response from an older document version", async () => {
    let resolve!: (result: { status: "ok"; data: BlameLine[] }) => void;
    mocks.blame.mockReturnValueOnce(new Promise((done) => (resolve = done)));
    const v = editor();
    await tick();
    v.dispatch({ changes: { from: 0, insert: "x" } });
    resolve({ status: "ok", data: [alice] });
    await vi.advanceTimersByTimeAsync(0);
    expect(hint()).toBeNull();
    mocks.blame.mockResolvedValue({ status: "ok", data: [uncommitted] });
    await tick();
    expect(hint()?.textContent).toBe("You, now · Uncommitted changes");
  });

  it("coalesces an in-flight blame when the caret moves", async () => {
    let resolve!: (result: { status: "ok"; data: BlameLine[] }) => void;
    mocks.blame.mockReturnValueOnce(new Promise((done) => (resolve = done)));
    const v = editor();
    await tick();
    v.dispatch({ selection: { anchor: 4 } });
    await tick();
    resolve({ status: "ok", data: [alice, bob] });
    await vi.advanceTimersByTimeAsync(0);
    expect(hint()?.textContent).toContain("Bob Jones");
    expect(mocks.blame).toHaveBeenCalledTimes(1);
  });

  describe("typing", () => {
    const head = "fn a() {\n  one();\n}\n\nfn b() {\n  two();\n}\n";
    const headBlame = [alice, alice, alice, bob, bob, bob, bob];
    /** The backend's blame of `text`: HEAD's blame mapped through a line diff (an LCS here). */
    function fullBlame(text: string): BlameLine[] {
      const old = head.split("\n").slice(0, -1);
      const lines = text.split("\n");
      if (lines.at(-1) === "") lines.pop();
      const lcs = old.map(() => Array<number>(lines.length + 1).fill(0));
      lcs.push(Array<number>(lines.length + 1).fill(0));
      for (let i = old.length - 1; i >= 0; i--)
        for (let j = lines.length - 1; j >= 0; j--)
          lcs[i]![j] = old[i] === lines[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
      const out: BlameLine[] = [];
      let i = 0;
      for (const line of lines) {
        while (i < old.length && old[i] !== line && lcs[i + 1]![out.length]! >= lcs[i]![out.length + 1]!) i++;
        out.push(i < old.length && old[i] === line ? headBlame[i++]! : uncommitted);
      }
      return out;
    }
    /** What today's full blame of the whole text shows on the caret line. */
    function expected(v: EditorView): string | null {
      const { doc, selection } = v.state;
      const line = fullBlame(doc.toString())[doc.lineAt(selection.main.head).number - 1];
      return line ? formatInlineBlame(line) : null;
    }
    function type(v: EditorView, insert: string, from = v.state.selection.main.head, to = from) {
      v.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length } });
    }

    beforeEach(() => {
      mocks.file.mockResolvedValue({ status: "ok", data: head });
      mocks.blame.mockImplementation(async (_path: string, text: string) => ({ status: "ok", data: fullBlame(text) }));
    });

    it("shows what the full blame shows while blaming the file once for new text", async () => {
      const v = editor(head);
      const shown: (string | null)[] = [];
      const want: (string | null)[] = [];
      const pause = async () => {
        await tick();
        shown.push(hint()?.textContent ?? null);
        want.push(expected(v));
      };
      await pause();
      // Typing new code, with a pause after each part: every caret line is one HEAD lacks.
      v.dispatch({ selection: { anchor: v.state.doc.line(2).to } });
      for (const part of [" //", " note", "\n  three();", "\n  four"]) {
        type(v, part);
        // oxlint-disable-next-line no-await-in-loop -- each part is typed after the previous pause
        await pause();
      }
      expect(mocks.blame).toHaveBeenCalledTimes(1);
      // Lines HEAD has (an empty line, a brace, a line typed back to its committed text)
      // can be committed after all: git decides, as before.
      type(v, "\n");
      await pause();
      type(v, "}");
      await pause();
      const two = v.state.doc.line(2);
      type(v, "", two.from + "  one();".length, two.to);
      await pause();
      expect(shown).toEqual(want);
      expect(shown).toContain("You, now · Uncommitted changes");
      expect(shown).toContain(formatInlineBlame(alice));
      expect(mocks.blame).toHaveBeenCalledTimes(4);
      expect(mocks.file).toHaveBeenCalledTimes(1);
    });

    it("blames every version when git matched a line HEAD has otherwise (a clean filter)", async () => {
      // `ident` expands `$Id$` in the editor; git blames the expanded line on HEAD's.
      mocks.file.mockResolvedValue({ status: "ok", data: "one\n$Id$\nthree" });
      mocks.blame.mockResolvedValue({ status: "ok", data: [alice, alice, alice] });
      const v = editor("one\n$Id: 1234 $\nthree");
      await tick();
      type(v, "x", 3);
      await tick();
      expect(mocks.blame).toHaveBeenCalledTimes(2);
    });

    it("shows nothing on the empty line after a final line break, which the full blame leaves out", async () => {
      mocks.file.mockResolvedValue({ status: "ok", data: "one\ntwo\nthree" });
      mocks.blame.mockResolvedValue({ status: "ok", data: [alice, bob, uncommitted] });
      const v = editor();
      await tick();
      type(v, "\n", v.state.doc.length);
      await tick();
      expect(hint()).toBeNull();
      type(v, "four");
      await tick();
      expect(hint()?.textContent).toBe("You, now · Uncommitted changes");
      expect(mocks.blame).toHaveBeenCalledTimes(1);
    });
  });

  it("leaves a click on a non-clickable label to the editor, which puts the caret at the line end (#3802)", async () => {
    settings(true, false);
    const v = editor();
    v.dispatch({ selection: { anchor: 1 } });
    await tick();
    expect(hint()?.textContent).toContain("Alice Smith");
    expect(label()?.hasAttribute("role")).toBe(false);
    expect(label()?.hasAttribute("tabindex")).toBe(false);
    label()!.click();
    label()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    pressLabel(v, 3);
    expect(v.state.selection.main.head).toBe(3);
    expect(mocks.action).not.toHaveBeenCalled();
  });

  it("leaves a click on the uncommitted-changes label, which opens nothing, to the editor", async () => {
    const v = editor();
    v.dispatch({ selection: { anchor: 9 } });
    await tick();
    expect(hint()?.textContent).toBe("You, now · Uncommitted changes");
    expect(label()?.hasAttribute("role")).toBe(false);
    pressLabel(v, 13);
    expect(v.state.selection.main.head).toBe(13);
  });

  it("applies the clickable setting to an open editor without another git call", async () => {
    editor();
    await tick();
    expect(label()?.getAttribute("role")).toBe("button");
    settings(true, false);
    await vi.advanceTimersByTimeAsync(0);
    expect(label()?.hasAttribute("role")).toBe(false);
    settings(true, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(label()?.getAttribute("role")).toBe("button");
    label()!.click();
    expect(mocks.action).toHaveBeenCalledWith("vcs.showCommit", {
      id: alice.commit,
      path: "/repo/file.ts",
      file: "/repo/file.ts",
    });
    expect(mocks.blame).toHaveBeenCalledTimes(1);
  });

  it("responds to the setting immediately", async () => {
    settings(false);
    editor();
    await tick();
    expect(mocks.blame).not.toHaveBeenCalled();
    settings(true);
    await tick();
    expect(hint()).not.toBeNull();
    settings(false);
    expect(hint()).toBeNull();
    await tick();
    expect(mocks.blame).toHaveBeenCalledTimes(1);
  });

  it("ignores a pending response after disabling", async () => {
    let resolve!: (result: { status: "ok"; data: BlameLine[] }) => void;
    mocks.blame.mockReturnValueOnce(new Promise((done) => (resolve = done)));
    editor();
    await tick();
    settings(false);
    resolve({ status: "ok", data: [alice] });
    await vi.advanceTimersByTimeAsync(0);
    expect(hint()).toBeNull();
    await tick();
    expect(hint()).toBeNull();
  });

  it.each(["untracked", "ignored"] as const)("skips %s paths", async (unstaged) => {
    useVcs.setState({
      byPath: new Map([[ctx.path, { path: ctx.path, relPath: "file.ts", unstaged, staged: null, renamedFrom: null }]]),
    });
    editor();
    await tick();
    expect(mocks.file).not.toHaveBeenCalled();
    expect(hint()).toBeNull();
  });

  it("skips ignored paths missing from status and HEAD", async () => {
    mocks.file.mockResolvedValue({ status: "ok", data: null });
    editor();
    await tick();
    expect(mocks.blame).not.toHaveBeenCalled();
    expect(hint()).toBeNull();
  });

  it("blames a staged rename, which HEAD has under its old name", async () => {
    const moved = {
      path: ctx.path,
      relPath: "file.ts",
      staged: "renamed",
      unstaged: null,
      renamedFrom: "old.ts",
    } as const;
    useVcs.setState({ byPath: new Map([[ctx.path, moved]]) });
    mocks.file.mockImplementation(async (path: string) => ({
      status: "ok",
      data: path === "/repo/old.ts" ? "x" : null,
    }));
    editor();
    await tick();
    expect(mocks.file).toHaveBeenCalledWith("/repo/old.ts", "HEAD");
    expect(hint()?.textContent).toContain("Alice Smith");
  });

  it("skips paths outside repositories", async () => {
    editor("one", { ...ctx, path: "/elsewhere/file.ts" });
    await tick();
    expect(mocks.file).not.toHaveBeenCalled();
  });

  it("skips large, virtual and read-only documents", async () => {
    editor("x".repeat(HEAVY_LIMIT + 1));
    await tick();
    expect(mocks.file).not.toHaveBeenCalled();
    expect(inlineBlame({ ...ctx, virtual: true })).toEqual([]);
    expect(inlineBlame({ ...ctx, readOnly: true })).toEqual([]);
  });

  it("cancels pending work when the view is destroyed", async () => {
    editor().destroy();
    view = undefined;
    await tick();
    expect(mocks.file).not.toHaveBeenCalled();
  });

  it("steps past a code-vision hint, including one that appears after the blame", async () => {
    // jsdom has no layout: the fake hint's inner box is a fixed 120px wide.
    class FakeHint extends WidgetType {
      toDOM() {
        const el = document.createElement("span");
        el.className = "cm-openidea-lensInlineInner";
        el.getBoundingClientRect = () => ({ width: 120 }) as DOMRect;
        return el;
      }
    }
    // A plugin's line-end message is a zero-width anchor with its text in an inner box.
    class FakeMessage extends WidgetType {
      toDOM() {
        const anchor = document.createElement("span");
        anchor.className = "cm-plugin-after";
        const inner = document.createElement("span");
        inner.getBoundingClientRect = () => ({ width: 70 }) as DOMRect;
        anchor.append(inner);
        return anchor;
      }
    }
    const lens = new Compartment();
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "one\ntwo\nthree", extensions: [inlineBlame(ctx), lens.of([])] }),
    });
    await tick();
    // the widget measures, and starts observing, in the task after its insertion
    await vi.advanceTimersByTimeAsync(10);
    expect(label()!.style.left).toBe("");

    // the hint shows up only after the blame mounted — the blame must still step past it
    view.dispatch({
      effects: lens.reconfigure(
        EditorView.decorations.of(
          Decoration.set([
            Decoration.widget({ widget: new FakeHint(), side: 1 }).range(3),
            Decoration.widget({ widget: new FakeMessage(), side: 1 }).range(3),
          ]),
        ),
      ),
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(view.dom.querySelector(".cm-openidea-lensInlineInner")).not.toBeNull();
    // hint 120px, then the message's 70px: the label steps past the whole chain
    expect(label()!.style.left).toBe("calc(3ch + 190px)");

    // and it gives the space back when the hint and the message go away
    view.dispatch({ effects: lens.reconfigure([]) });
    await vi.advanceTimersByTimeAsync(10);
    expect(label()!.style.left).toBe("");
  });

  it("steps past a folded chip drawn after its anchor, including one that appears later", async () => {
    // jsdom has no layout: the chip's width is faked like the hint boxes above.
    class FakeChip extends WidgetType {
      toDOM() {
        const el = document.createElement("span");
        el.className = "cm-foldPlaceholder";
        el.getBoundingClientRect = () => ({ width: 18 }) as DOMRect;
        return el;
      }
    }
    const lens = new Compartment();
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "one\ntwo\nthree", extensions: [inlineBlame(ctx), lens.of([])] }),
    });
    await tick();
    await vi.advanceTimersByTimeAsync(10);
    expect(label()!.style.left).toBe("");

    // The chip lands after the blame's anchor only in a later update (the fold happens after
    // the blame mounted): the blame must still step past it. Side 3 mirrors the production DOM
    // order, where CodeMirror draws the fold's replace widget after the side-1/2 anchors.
    view.dispatch({
      effects: lens.reconfigure(
        EditorView.decorations.of(Decoration.set([Decoration.widget({ widget: new FakeChip(), side: 3 }).range(3)])),
      ),
    });
    await vi.advanceTimersByTimeAsync(10);
    // chip 18px: 3ch gap + chip
    expect(label()!.style.left).toBe("calc(3ch + 18px)");

    // and it gives the space back when the fold expands again
    view.dispatch({ effects: lens.reconfigure([]) });
    await vi.advanceTimersByTimeAsync(10);
    expect(label()!.style.left).toBe("");
  });

  it("is an out-of-flow, zero-width anchor so soft wrap cannot fold it onto a new row", () => {
    const anchor = inlineBlameTheme[".cm-vcs-inline-blame"];
    const inner = inlineBlameTheme[".cm-vcs-inline-blame-inner"];
    // The label no longer takes part in the line's flow: no soft-wrapped continuation row and
    // no line-height stretch, unlike the old in-flow `inline-block; nowrap` label.
    expect(anchor).toMatchObject({ width: "0", position: "relative", display: "inline-block" });
    expect(inner).toMatchObject({ position: "absolute", whiteSpace: "nowrap" });
    // The visible label is the pointer/click region; the anchor stays zero-width.
    expect(inlineBlameTheme['.cm-vcs-inline-blame-inner[role="button"]']).toEqual({ cursor: "pointer" });
  });

  it("sets each part's scheme effect through the prefixed property too, which WebKit needs for a style or colour", () => {
    for (const part of ["author", "date", "subject", "issue"] as const) {
      const style = inlineBlameTheme[`.cm-vcs-inline-blame-${part}`];
      expect(style.WebkitTextDecoration).toBe(style.textDecoration);
    }
  });

  it("caps the commit tooltip's height and scrolls inside it, so a long message stays on screen", () => {
    expect(inlineBlameTheme[".cm-vcs-inline-blame-tooltip"]).toMatchObject({
      maxHeight: expect.any(String),
      overflow: "auto",
    });
  });
});
