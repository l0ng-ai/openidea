import { afterEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { viewShown, type EditorDocContext } from "@/editor/api";
import type { PluginEvent } from "@/bindings";
import { iconAreaExtension } from "@/editor/core/cm/iconArea";
import { pluginLineMarkerGutter } from "./lineMarkerGutter";
import { pluginIconName } from "./pluginIcon";
import { projectMarkerIcon } from "./markerIcons";
const mock = vi.hoisted(() => ({
  markers: vi.fn(),
  assets: vi.fn(),
  event: undefined as ((event: PluginEvent) => void) | undefined,
  off: vi.fn(),
}));
vi.mock(import("@/platform/ipc"), async (original) => {
  const actual = await original();
  return { ...actual, commands: { ...actual.commands, pluginLineMarkers: mock.markers } };
});
vi.mock("./backend", () => ({
  pluginsBackend: () => ({
    assets: mock.assets,
    onEvent: (fn: (event: PluginEvent) => void) => {
      mock.event = fn;
      return mock.off;
    },
  }),
}));
vi.mock("./navigationButton", () => ({ navigationButton: () => document.createElement("button") }));
let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  vi.useRealTimers();
  // Unconsumed `…Once` answers must not leak into the next test.
  vi.resetAllMocks();
});
it("withdraws old interactive markers on reload and does not refresh on idle status changes", async () => {
  vi.useFakeTimers();
  mock.markers.mockResolvedValue({
    status: "ok",
    data: [{ pluginId: "test", line: 0, icon: "navigate", tooltip: "old", target: null }],
  });
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: "select",
      extensions: [iconAreaExtension, pluginLineMarkerGutter({ doc: 1 } as EditorDocContext)],
    }),
  });
  await vi.advanceTimersByTimeAsync(450);
  expect(view.dom.querySelector(".cm-openidea-iconArea .cm-plugin-mapping-button")).not.toBeNull();
  const calls = mock.markers.mock.calls.length;
  mock.event!({ type: "commandsChanged" });
  await vi.advanceTimersByTimeAsync(450);
  expect(mock.markers).toHaveBeenCalledTimes(calls);
  mock.markers.mockResolvedValue({ status: "ok", data: [] });
  mock.event!({ type: "documentIndexesChanged" });
  // Shown until the new markers arrive: an empty area would collapse and shift the code (#7422).
  expect(view.dom.querySelector(".cm-openidea-iconArea .cm-plugin-mapping-button")).not.toBeNull();
  await vi.advanceTimersByTimeAsync(450);
  expect(view.dom.querySelector(".cm-openidea-iconArea .cm-plugin-mapping-button")).toBeNull();
  view.destroy();
  view = undefined;
  expect(mock.off).toHaveBeenCalledOnce();
});

it("renders ordinary and custom registered icons alongside legacy marker aliases", async () => {
  vi.useFakeTimers();
  const icon = pluginIconName("markers", {
    light: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
    dark: null,
  });
  mock.markers.mockResolvedValue({
    status: "ok",
    data: ["run", "database", icon].map((icon, line) => ({
      pluginId: "markers",
      line,
      icon,
      tooltip: `marker ${line}`,
      target: null,
    })),
  });
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: "legacy\nordinary\ncustom",
      extensions: [iconAreaExtension, pluginLineMarkerGutter({ doc: 1 } as EditorDocContext)],
    }),
  });
  await vi.advanceTimersByTimeAsync(450);
  const markers = view.dom.querySelectorAll(".cm-plugin-mapping-button");
  expect(markers).toHaveLength(3);
  expect([...markers].map((el) => el.getAttribute("aria-label"))).toEqual(["marker 0", "marker 1", "marker 2"]);
  expect(markers[0]!.innerHTML).not.toBe(markers[1]!.innerHTML);
  expect(markers[2]!.querySelector("circle")).not.toBeNull();
});

it("refreshes a fallback when the package icon declaration arrives after its markers", async () => {
  vi.useFakeTimers();
  mock.markers.mockResolvedValue({
    status: "ok",
    data: [{ pluginId: "late", line: 0, icon: "icons/late.svg", tooltip: "late icon", target: null }],
  });
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: "late",
      extensions: [iconAreaExtension, pluginLineMarkerGutter({ doc: 1 } as EditorDocContext)],
    }),
  });
  await vi.advanceTimersByTimeAsync(450);
  expect(view.dom.querySelector(".cm-plugin-mapping-button circle")).toBeNull();
  mock.assets.mockResolvedValue([
    ["markerIcon/late/light", '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>'],
  ]);
  const remove = projectMarkerIcon("late", { id: "late", icon: "icons/late.svg" });
  try {
    await vi.advanceTimersByTimeAsync(450);
    expect(view.dom.querySelector(".cm-plugin-mapping-button circle")).not.toBeNull();
  } finally {
    remove();
  }
});

// A recently used tab keeps its view, detached from the document, while hidden.
const marker = (tooltip: string) => ({ pluginId: "test", line: 0, icon: "navigate", tooltip, target: null });
const labels = (view: EditorView) =>
  [...view.dom.querySelectorAll(".cm-plugin-mapping-button")].map((el) => el.getAttribute("aria-label"));
async function shownEditor() {
  mock.markers.mockResolvedValue({ status: "ok", data: [marker("old")] });
  const created = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: "select",
      extensions: [iconAreaExtension, pluginLineMarkerGutter({ doc: 1 } as EditorDocContext)],
    }),
  });
  await vi.advanceTimersByTimeAsync(450);
  expect(labels(created)).toEqual(["old"]);
  return created;
}
async function showAgain(view: EditorView) {
  document.body.append(view.dom);
  view.dispatch({ effects: viewShown.of(null) });
  await vi.advanceTimersByTimeAsync(450);
}

it("drops markers withdrawn while the tab was hidden when it is shown again", async () => {
  vi.useFakeTimers();
  view = await shownEditor();
  view.dom.remove();
  mock.markers.mockResolvedValue({ status: "ok", data: [] });
  mock.event!({ type: "documentIndexesChanged" });
  await vi.advanceTimersByTimeAsync(450);
  await showAgain(view);
  expect(labels(view)).toEqual([]);
});

it("asks again when shown after its document changed while hidden", async () => {
  vi.useFakeTimers();
  view = await shownEditor();
  view.dom.remove();
  mock.markers.mockResolvedValue({ status: "ok", data: [marker("new")] });
  view.dispatch({ changes: { from: 0, insert: "x" } });
  await vi.advanceTimersByTimeAsync(450);
  await showAgain(view);
  expect(labels(view)).toEqual(["new"]);
});

it("asks again when shown if the tab was hidden while an answer was in flight", async () => {
  vi.useFakeTimers();
  view = await shownEditor();
  let answer!: (value: unknown) => void;
  mock.markers.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  mock.event!({ type: "documentIndexesChanged" });
  await vi.advanceTimersByTimeAsync(450);
  view.dom.remove();
  answer({ status: "ok", data: [marker("dropped")] });
  await vi.advanceTimersByTimeAsync(0);
  mock.markers.mockResolvedValue({ status: "ok", data: [marker("new")] });
  await showAgain(view);
  expect(labels(view)).toEqual(["new"]);
});

it("keeps asking on show until a request made on showing succeeds", async () => {
  vi.useFakeTimers();
  view = await shownEditor();
  view.dom.remove();
  mock.event!({ type: "documentIndexesChanged" });
  await vi.advanceTimersByTimeAsync(450);
  mock.markers.mockResolvedValueOnce({ status: "error", error: { kind: "Internal", message: "busy" } });
  await showAgain(view);
  expect(labels(view)).toEqual(["old"]);
  view.dom.remove();
  mock.markers.mockResolvedValue({ status: "ok", data: [marker("new")] });
  await showAgain(view);
  expect(labels(view)).toEqual(["new"]);
});

it("does not show an older answer over a newer one asked while the tab was hidden", async () => {
  vi.useFakeTimers();
  view = await shownEditor();
  let older!: (value: unknown) => void;
  mock.markers.mockReturnValueOnce(new Promise((resolve) => (older = resolve)));
  mock.event!({ type: "documentIndexesChanged" });
  await vi.advanceTimersByTimeAsync(450);
  view.dom.remove();
  mock.markers.mockResolvedValue({ status: "ok", data: [] });
  mock.event!({ type: "documentIndexesChanged" });
  await vi.advanceTimersByTimeAsync(450);
  await showAgain(view);
  older({ status: "ok", data: [marker("stale")] });
  await vi.advanceTimersByTimeAsync(0);
  expect(labels(view)).toEqual([]);
});
