import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlameLine } from "@/bindings";
import { useEditorRegistry, type TextEditorHandle } from "@/editor/api";
import { EditorBanners } from "@/editor/core/view/Banner";
import { onBlameInvalidated } from "@/editor/lsp/authorLens";
import { blameSlot, toggleAnnotations } from "../blame";
import { activate } from "../index";
import { useVcs, type RepoHead } from "../store";

const mocks = vi.hoisted(() => ({ blame: vi.fn(), action: vi.fn() }));
vi.mock("@/platform/actions", async (original) => {
  const actual = await original<typeof import("@/platform/actions")>();
  mocks.action.mockImplementation(
    (id: string, arg?: unknown) => id !== "vcs.unshallow" && actual.executeAction(id, arg),
  );
  return { ...actual, executeAction: mocks.action };
});
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      vcsBlame: mocks.blame,
      vcsLog: vi.fn().mockResolvedValue({ status: "ok", data: [] }),
    },
  };
});

const path = "/repo/src/main.py";
const text = "These annotations come from a shallow clone and may show the wrong commit and author.";
const boundary: BlameLine = { commit: "b".repeat(40), author: "Boundary Author", timeMs: 2, summary: "Latest" };
const real: BlameLine = { commit: "a".repeat(40), author: "Real Author", timeMs: 1, summary: "First" };

const head = (shallow: boolean) =>
  useVcs.setState({
    heads: { "/repo": { head: "main", headCommit: boundary.commit, shallow } as RepoHead },
  });
const views: EditorView[] = [];
function editor(tabId?: string) {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc: "line", extensions: [blameSlot()] }),
  });
  views.push(view);
  if (tabId)
    useEditorRegistry.setState((s) => ({
      editors: new Set(s.editors).add({ view, tabId, ctx: { path } } as TextEditorHandle),
    }));
  return view;
}
let dispose = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  dispose = activate();
  useVcs.setState({ available: true, root: "/repo", repo: "/repo", roots: ["/repo"], kinds: {} });
  head(true);
  mocks.blame.mockResolvedValue({ status: "ok", data: [boundary] });
});
afterEach(() => {
  cleanup();
  for (const view of views.splice(0)) view.destroy();
  useEditorRegistry.setState({ editors: new Set() });
  dispose();
  useVcs.setState(useVcs.getInitialState(), true);
  vi.restoreAllMocks();
  localStorage.clear();
  vi.useRealTimers();
});

it("warns above an annotated file of a shallow clone and offers its full history", async () => {
  const view = editor("tab");
  render(<EditorBanners path={path} tabId="tab" />);
  expect(screen.queryByText(text)).toBeNull();
  await act(() => toggleAnnotations(view, path));
  expect(screen.getByText(text)).toBeInTheDocument();
  screen.getByRole("button", { name: "Fetch Full History" }).click();
  expect(mocks.action).toHaveBeenCalledWith("vcs.unshallow", { repo: "/repo" });
  await act(() => toggleAnnotations(view, path));
  expect(screen.queryByText(text)).toBeNull();
});

it("warns only in the split that shows the annotations", async () => {
  const left = editor("left");
  editor("right");
  const banners = render(<EditorBanners path={path} tabId="right" />);
  await act(() => toggleAnnotations(left, path));
  expect(screen.queryByText(text)).toBeNull();
  banners.rerender(<EditorBanners path={path} tabId="left" />);
  expect(screen.getByText(text)).toBeInTheDocument();
});

it("shows nothing for a complete repository", async () => {
  head(false);
  const view = editor("tab");
  render(<EditorBanners path={path} tabId="tab" />);
  await act(() => toggleAnnotations(view, path));
  expect(screen.queryByText(text)).toBeNull();
});

it("can be closed in one editor until its annotations are shown again", async () => {
  const [view, other] = [editor("tab"), editor("other")];
  const banners = render(<EditorBanners path={path} tabId="tab" />);
  await act(async () => {
    await toggleAnnotations(view, path);
    await toggleAnnotations(other, path);
  });
  act(() => screen.getByRole("button", { name: "Dismiss" }).click());
  expect(screen.queryByText(text)).toBeNull();
  banners.rerender(<EditorBanners path={path} tabId="other" />);
  expect(screen.getByText(text)).toBeInTheDocument();
  banners.rerender(<EditorBanners path={path} tabId="tab" />);
  await act(async () => {
    view.dispatch({ changes: { from: 0, insert: "x" } });
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(mocks.blame).toHaveBeenCalledTimes(3);
  expect(screen.queryByText(text)).toBeNull();
  await act(() => toggleAnnotations(view, path));
  await act(() => toggleAnnotations(view, path));
  expect(screen.getByText(text)).toBeInTheDocument();
});

it("stays away from the project once turned off", async () => {
  const view = editor("tab");
  render(<EditorBanners path={path} tabId="tab" />);
  await act(() => toggleAnnotations(view, path));
  await act(async () => screen.getByRole("button", { name: "Don't Show Again" }).click());
  expect(screen.queryByText(text)).toBeNull();
});

it("can be turned off, and editors render, without localStorage", async () => {
  const denied = () => {
    throw new DOMException("denied", "SecurityError");
  };
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(denied);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(denied);
  const view = editor("tab");
  render(<EditorBanners path={path} tabId="tab" />);
  await act(() => toggleAnnotations(view, path));
  await act(async () => screen.getByRole("button", { name: "Don't Show Again" }).click());
  expect(screen.queryByText(text)).toBeNull();
});

describe("once the full history is there, with HEAD unchanged", () => {
  const author = (view: EditorView) =>
    view.dom.querySelector<HTMLElement>(".cm-vcs-blame [data-commit]:not([data-commit^=ffff])")?.dataset.commit;
  const fetched = () => {
    mocks.blame.mockResolvedValue({ status: "ok", data: [real] });
    return act(async () => {
      head(false);
      await vi.advanceTimersByTimeAsync(200);
    });
  };

  it("annotates again and drops the notice", async () => {
    const view = editor("tab");
    render(<EditorBanners path={path} tabId="tab" />);
    await act(() => toggleAnnotations(view, path));
    expect(author(view)).toBe(boundary.commit);
    await fetched();
    expect(author(view)).toBe(real.commit);
    expect(screen.queryByText(text)).toBeNull();
  });

  it("asks for the author hints of declarations again", async () => {
    const invalidated = vi.fn();
    const off = onBlameInvalidated(invalidated);
    await fetched();
    off();
    expect(invalidated).toHaveBeenCalledOnce();
  });

  it("annotates again when it came before the first annotations", async () => {
    const view = editor("tab");
    let resolve!: (result: unknown) => void;
    mocks.blame.mockReturnValueOnce(new Promise((done) => (resolve = done)));
    const annotating = toggleAnnotations(view, path);
    await fetched();
    await act(async () => {
      resolve({ status: "ok", data: [boundary] });
      await annotating;
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(author(view)).toBe(real.commit);
  });

  it("annotates a tab again that was hidden meanwhile", async () => {
    const hidden = editor();
    await act(() => toggleAnnotations(hidden, path));
    const { state } = hidden;
    hidden.destroy();
    await fetched();
    const shown = new EditorView({ parent: document.body, state });
    views.push(shown);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(author(shown)).toBe(real.commit);
  });

  it("keeps the notice, without the fetch, while annotating again fails", async () => {
    const view = editor("tab");
    render(<EditorBanners path={path} tabId="tab" />);
    await act(() => toggleAnnotations(view, path));
    mocks.blame.mockResolvedValue({ status: "error", error: { kind: "other", message: "no" } });
    await act(async () => {
      head(false);
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(author(view)).toBe(boundary.commit);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Fetch Full History" })).toBeNull();
  });
});
