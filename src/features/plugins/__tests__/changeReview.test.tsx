import { afterEach, beforeEach, expect, it, vi, onTestFinished as cleanupAfterTest } from "vitest";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import type { ReviewReply, FileDiff } from "@/bindings";
import * as actions from "@/platform/actions";
import { installFocusScopeTracking } from "@/ui/focusScope";
import { registerEditorKind } from "@/workbench/contributions";
import { clearDiffReviews } from "@/workbench/review/diffSession";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { usePluginCatalogs } from "../pluginText";
import { bumpView } from "../views/viewStore";
import { reviewActions } from "../views/reviewActions";
import { focusedViewItem } from "../views/focusedItem";
import { ChangeReview } from "../views/ChangeReview";

const editor = vi.hoisted(() => ({ path: "", openInput: vi.fn() }));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({
    openInput: editor.openInput,
    openTabs: () => [{ input: { kind: "diff", path: editor.path } }],
    activeInput: () => ({ kind: "diff", path: editor.path }),
  }),
}));

beforeEach(() => {
  editor.path = "";
  editor.openInput.mockClear();
  vi.spyOn(actions, "executeAction").mockResolvedValue(true);
  return registerEditorKind({
    kind: "diff",
    title: () => "Diff",
    component: ({ input }) => <pre>{JSON.stringify(input.data)}</pre>,
  });
});
afterEach(() => {
  clearDiffReviews();
  setPluginsBackend(null);
  usePluginCatalogs.setState({ catalogs: {} });
  vi.restoreAllMocks();
});

function pending() {
  let resolve!: (reply: ReviewReply) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<ReviewReply>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function diff(pair: string): FileDiff {
  return {
    left: "base\n",
    right: pair === "1/2" ? "ours\n" : "theirs\n",
    leftLabel: "Stage 1",
    rightLabel: pair === "1/2" ? "Stage 2" : "Stage 3",
    title: "config.toml",
  };
}

function setup() {
  const activations: Promise<ReviewReply>[] = [];
  const locate = vi.fn();
  const closeDiffReview = vi.fn(async (_session: string) => {});
  const renderReplies: (ReviewReply | Promise<ReviewReply>)[] = [];
  const pendingReads: ReturnType<typeof pending>[] = [];
  const pairs = new Map<string, string>();
  const closed: string[] = [];
  let next = 0;
  setPluginsBackend({
    ...createMemoryPluginsBackend([]),
    closeDiffReview,
    async review(_, _view, id, request): Promise<ReviewReply> {
      const pair = pairs.get(id) ?? "1/2";
      switch (request.kind) {
        case "open":
          return { kind: "mounted", value: String(++next) };
        case "render":
          if (renderReplies.length) return renderReplies.shift()!;
          return {
            kind: "model",
            value: {
              directory: true,
              status: "Ready",
              toolbar: [
                { id: "switch", label: "Switch pair", icon: null, enabled: true },
                { id: "sync", label: "Sync", icon: "refresh", enabled: false },
              ],
              rows: [
                {
                  item: {
                    key: "config",
                    label: "config.toml",
                    icon: null,
                    detail: null,
                    parent: null,
                    expandable: false,
                    expanded: false,
                  },
                  file: { name: "config.toml", status: "conflicted", comparisonKey: pair },
                },
                {
                  item: {
                    key: "notes",
                    label: "notes.md",
                    icon: null,
                    detail: null,
                    parent: null,
                    expandable: false,
                    expanded: false,
                  },
                  file: { name: "notes.md", status: "added", comparisonKey: "notes" },
                },
              ],
            },
          };
        case "preview": {
          const read = pending();
          pendingReads.push(read);
          return read.promise;
        }
        case "activate":
          if (activations.length) return activations.shift()!;
          return { kind: "opened", value: { diff: diff(request.value.comparisonKey), name: null } };
        case "locate":
          locate(id, request.value);
          break;
        case "tree":
          if (request.value.kind === "button") pairs.set(id, pair === "1/2" ? "1/3" : "1/2");
          break;
        case "close":
          closed.push(id);
          break;
      }
      return { kind: "done" };
    },
  });
  return { renderReplies, pendingReads, closed, activations, locate, closeDiffReview };
}

async function mount(reviewInEditor = false) {
  const { container, unmount } = render(
    <ChangeReview pluginId="test" view="changes" reviewInEditor={reviewInEditor} />,
  );
  const pane = within(container);
  const row = await pane.findByText("config.toml");
  const select = () => {
    fireEvent.mouseDown(row, { button: 0 });
    fireEvent.click(row);
  };
  return {
    container,
    unmount,
    select,
    switchPair: () => fireEvent.click(pane.getByText("Switch pair")),
    activate: () => fireEvent.keyDown(row, { key: "Enter" }),
  };
}

it("lets the user retry an unexpected render reply without reopening the review", async () => {
  const { renderReplies, closed } = setup();
  renderReplies.push({ kind: "done" });
  const { container } = render(<ChangeReview pluginId="test" view="changes" />);
  const pane = within(container);
  const error = "The plugin returned an unexpected response.";
  expect(await pane.findByText(error)).toBeVisible();
  expect(pane.queryByText("Loading")).toBeNull();
  fireEvent.click(pane.getByRole("button", { name: "Retry" }));
  expect(await pane.findByText("config.toml")).toBeVisible();
  expect(pane.queryByText(error)).toBeNull();
  expect(closed).toEqual([]);

  renderReplies.push({ kind: "fallback" });
  act(() => bumpView("test", "changes"));
  expect(await pane.findByRole("alert")).toHaveTextContent(error);
  expect(pane.getByText("config.toml")).toBeVisible();
});

it("ignores an unexpected reply from a superseded render", async () => {
  const { renderReplies } = setup();
  const previous = pending();
  renderReplies.push(previous.promise);
  const { container } = render(<ChangeReview pluginId="test" view="changes" />);
  await waitFor(() => expect(renderReplies).toHaveLength(0));
  act(() => bumpView("test", "changes"));
  await act(async () => previous.resolve({ kind: "done" }));
  const pane = within(container);
  expect(await pane.findByText("config.toml")).toBeVisible();
  expect(pane.queryByRole("alert")).toBeNull();
});

it.each(["success", "error"])("drops a late preview %s after switching pairs on the same row", async (outcome) => {
  const { pendingReads: reads } = setup();
  const pane = await mount();
  pane.select();
  await waitFor(() => expect(reads).toHaveLength(1));
  pane.switchPair();
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => reads[1]!.resolve({ kind: "diff", value: diff("1/3") }));
  expect(pane.container.textContent).toContain("Stage 3");
  const current = pane.container.textContent;
  await act(async () => {
    if (outcome === "error") reads[0]!.reject(new Error("obsolete"));
    else reads[0]!.resolve({ kind: "diff", value: diff("1/2") });
  });
  expect(pane.container.textContent).toBe(current);
  pane.activate();
  await waitFor(() =>
    expect(actions.executeAction).toHaveBeenCalledWith(
      "vcs.openDiff",
      expect.objectContaining({
        path: "plugin-diff:/review/1/1%2F3/config.toml",
        left: { type: "text", text: "base\n", label: "Stage 1" },
        right: { type: "text", text: "theirs\n", label: "Stage 3" },
      }),
    ),
  );
});

function discussion(at?: { line: number; side: "left" | "right" }): ReviewReply {
  return {
    kind: "discussion",
    value: {
      session: "thread-session",
      path: "dir/config.toml",
      diff: diff("1/2"),
      review: { canComment: true, threads: [] },
      ...(at ? { at } : {}),
    },
  };
}

it.each(["opened", "discussion"])("locates only the originating mount for %s diffs", async (kind) => {
  const { activations, locate } = setup();
  const open = vi.spyOn(actions, "executeActionOrThrow").mockResolvedValue();
  vi.mocked(actions.executeAction).mockRestore();
  cleanupAfterTest(actions.registerActions(reviewActions));
  const first = await mount();
  await mount();
  const regular = vi.spyOn(actions, "executeAction").mockResolvedValue(true);
  if (kind === "discussion") activations.push(Promise.resolve(discussion({ line: 0, side: "left" })));
  first.select();
  first.activate();
  const calls = kind === "discussion" ? open.mock.calls : regular.mock.calls;
  await waitFor(() => expect(calls.length).toBe(1));
  const input = calls[0]![1];
  if (!input || typeof input !== "object" || !("path" in input) || typeof input.path !== "string")
    throw new Error("missing diff path");
  editor.path = input.path;
  if (kind === "discussion") {
    expect(input).toMatchObject({
      line: 0,
      lineSide: "left",
      context: { kind: "review.diff", session: "thread-session" },
    });
  }
  regular.mockRestore();
  await act(async () => {
    await actions.executeAction("plugins.review.locate", "2");
    await actions.executeAction("plugins.review.locate", "1");
  });
  expect(locate.mock.calls).toEqual([["1", "1/2"]]);
});

it("drops a superseded editor preview and releases its discussion", async () => {
  const { activations, closeDiffReview } = setup();
  const slow = pending();
  activations.push(slow.promise);
  const pane = await mount(true);
  pane.select();
  await waitFor(() => expect(activations).toHaveLength(0));
  fireEvent.mouseDown(within(pane.container).getByText("notes.md"), { button: 0 });
  await act(async () => slow.resolve(discussion()));
  expect(closeDiffReview).toHaveBeenCalledWith("thread-session");
  expect(actions.executeAction).toHaveBeenCalledTimes(1);
  expect(actions.executeAction).toHaveBeenCalledWith(
    "vcs.openDiff",
    expect.objectContaining({
      path: "plugin-diff:/review/1/notes/notes.md",
      preview: true,
      focus: false,
    }),
  );
});

it("cancels a pending editor preview when switching back to inline", async () => {
  vi.mocked(actions.executeAction).mockRestore();
  cleanupAfterTest(actions.registerActions(reviewActions));
  const run = vi.spyOn(actions, "executeAction");
  const { activations, pendingReads } = setup();
  const slow = pending();
  activations.push(slow.promise);
  const pane = await mount(true);
  pane.select();
  await waitFor(() => expect(activations).toHaveLength(0));
  const toggle = within(pane.container).getByRole("button", { name: "Preview Diff" });
  fireEvent.click(toggle);
  await waitFor(() => expect(pendingReads).toHaveLength(1));
  await act(async () => slow.resolve({ kind: "opened", value: { name: null, diff: diff("1/2") } }));
  expect(run).not.toHaveBeenCalledWith("vcs.openDiff", expect.anything());
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle).toHaveAttribute("aria-pressed", "false"));
  await act(async () => {
    fireEvent.mouseDown(within(pane.container).getByText("notes.md"), { button: 2 });
  });
  expect(run).not.toHaveBeenCalledWith("vcs.openDiff", expect.anything());
});

it("keeps the same discussion session on Enter after previewing a file", async () => {
  const { activations } = setup();
  activations.push(Promise.resolve(discussion()));
  const open = vi.spyOn(actions, "executeActionOrThrow").mockResolvedValue();
  const pane = await mount(true);
  pane.select();
  const path = "plugin-diff:/review/1/1%2F2/discussion/thread-session/config.toml";
  await waitFor(() =>
    expect(open).toHaveBeenCalledWith("vcs.openDiff", expect.objectContaining({ path, preview: true })),
  );
  editor.path = path;
  pane.activate();
  await waitFor(() =>
    expect(editor.openInput).toHaveBeenCalledWith({ kind: "diff", path }, { preview: false, focus: true }),
  );
  expect(open).toHaveBeenCalledTimes(1);
  expect(actions.executeAction).not.toHaveBeenCalled();
});

it("releases a discussion returned after its review pane closed", async () => {
  const { activations, closeDiffReview } = setup();
  const open = vi.spyOn(actions, "executeActionOrThrow").mockResolvedValue();
  const request = pending();
  activations.push(request.promise);
  const pane = await mount();
  pane.select();
  pane.activate();
  await waitFor(() => expect(activations.length).toBe(0));
  pane.unmount();
  await act(async () => request.resolve(discussion()));
  expect(open).not.toHaveBeenCalled();
  expect(closeDiffReview).toHaveBeenCalledWith("thread-session");
});

it("isolates two mounts of the same project through reversed replies and close during a read", async () => {
  const { pendingReads: reads, closed } = setup();
  const a = await mount();
  const b = await mount();
  a.select();
  await waitFor(() => expect(reads).toHaveLength(1));
  b.switchPair();
  await waitFor(() => expect(b.container.querySelector('[aria-busy="false"]')).toBeTruthy());
  b.select();
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => reads[1]!.resolve({ kind: "diff", value: diff("1/3") }));
  await act(async () => reads[0]!.resolve({ kind: "diff", value: diff("1/2") }));
  expect(a.container.textContent).toContain("Stage 2");
  expect(b.container.textContent).toContain("Stage 3");
  a.activate();
  b.activate();
  await waitFor(() => expect(actions.executeAction).toHaveBeenCalledTimes(2));
  for (const path of ["1/1%2F2", "2/1%2F3"]) {
    expect(actions.executeAction).toHaveBeenCalledWith(
      "vcs.openDiff",
      expect.objectContaining({ path: `plugin-diff:/review/${path}/config.toml` }),
    );
  }
  a.switchPair();
  await waitFor(() => expect(reads).toHaveLength(3));
  a.unmount();
  expect(closed).toEqual(["1"]);
  await act(async () => reads[2]!.reject(new Error("closed")));
  expect(b.container.textContent).toContain("Stage 3");
  b.activate();
  await waitFor(() => expect(actions.executeAction).toHaveBeenCalledTimes(3));
});

it("offers the selected row to shortcuts and the clicked row to context menus", async () => {
  setup();
  const itemMenu = vi.fn((key: string) => [{ kind: "action" as const, action: "test.inspect", args: key }]);
  const { container } = render(<ChangeReview pluginId="test" view="changes" itemMenu={itemMenu} />);
  const row = await within(container).findByText("config.toml");
  expect(focusedViewItem("test", "test.inspect", row)).toBeNull();
  fireEvent.mouseDown(row, { button: 0 });
  fireEvent.click(row);
  expect(focusedViewItem("test", "test.inspect", row)).toBe("config");
  expect(focusedViewItem("other", "test.inspect", row)).toBeNull();
  expect(focusedViewItem("test", "test.missing", row)).toBeNull();
  itemMenu.mockClear();
  expect(fireEvent.contextMenu(row)).toBe(false);
  expect(itemMenu).toHaveBeenCalledWith("config");
});

it("translates review controls and status without translating filenames", async () => {
  setup();
  usePluginCatalogs.setState({
    catalogs: { test: { "Switch pair": "切换", Sync: "同步", Ready: "就绪", "config.toml": "配置" } },
  });
  const { container } = await mount();
  const pane = within(container);
  expect(pane.getByText("切换")).toBeVisible();
  expect(pane.getByRole("button", { name: "同步" })).toBeDisabled();
  expect(pane.getByText("就绪")).toBeVisible();
  expect(pane.getByText("config.toml")).toBeVisible();
});

it("routes review actions to the focused pane and releases them on unmount", async ({ onTestFinished }) => {
  setup();
  vi.mocked(actions.executeAction).mockRestore();
  onTestFinished(actions.registerActions(reviewActions));
  onTestFinished(installFocusScopeTracking());
  const first = await mount();
  const second = await mount();
  const preview = (pane: typeof first) => within(pane.container).getByRole("button", { name: "Preview Diff" });
  const id = "plugins.review.togglePreview";
  expect(await actions.executeAction(id)).toBe(false);
  preview(first).focus();
  await act(async () => {
    expect(await actions.executeAction(id)).toBe(true);
  });
  expect(preview(first)).toHaveAttribute("aria-pressed", "false");
  expect(preview(second)).toHaveAttribute("aria-pressed", "true");
  preview(second).focus();
  expect(actions.getAction(id)?.toggled?.()).toBe(true);
  second.unmount();
  expect(await actions.executeAction(id)).toBe(false);
});
