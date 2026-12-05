import { afterEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import type { LineMarkerInfo, PluginEvent } from "@/bindings";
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
  vi.clearAllMocks();
});
it("withdraws old interactive markers on reload and does not refresh on idle status changes", async () => {
  vi.useFakeTimers();
  mock.markers.mockResolvedValue({
    status: "ok",
    data: { markers: [{ pluginId: "test", line: 0, icon: "navigate", tooltip: "old", target: null }], late: [] },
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
  mock.markers.mockResolvedValue({ status: "ok", data: { markers: [], late: [] } });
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
    data: {
      markers: ["run", "database", icon].map((icon, line) => ({
        pluginId: "markers",
        line,
        icon,
        tooltip: `marker ${line}`,
        target: null,
      })),
      late: [],
    },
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
    data: {
      markers: [{ pluginId: "late", line: 0, icon: "icons/late.svg", tooltip: "late icon", target: null }],
      late: [],
    },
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

const marker = (pluginId: string, tooltip: string, line = 0): LineMarkerInfo => ({
  pluginId,
  line,
  icon: "navigate",
  tooltip,
  target: null,
});
const answer = (markers: LineMarkerInfo[], late: string[] = []) => ({
  status: "ok",
  data: { markers, late },
});
const labels = (view: EditorView) =>
  [...view.dom.querySelectorAll(".cm-plugin-mapping-button")].map((el) => el.getAttribute("aria-label")).sort();
async function editorShowing(markers: LineMarkerInfo[]) {
  mock.markers.mockResolvedValue(answer(markers));
  const created = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: "select\nfrom",
      extensions: [iconAreaExtension, pluginLineMarkerGutter({ doc: 1 } as EditorDocContext)],
    }),
  });
  await vi.advanceTimersByTimeAsync(450);
  return created;
}
const edit = (view: EditorView) => view.dispatch({ changes: { from: 6, insert: " x" } });

it("keeps the markers of a plugin too late to answer until the next trigger asks it", async () => {
  vi.useFakeTimers();
  view = await editorShowing([marker("a", "old")]);
  mock.markers.mockResolvedValueOnce(answer([], ["a"]));
  edit(view);
  await vi.advanceTimersByTimeAsync(450);
  expect(labels(view)).toEqual(["old"]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(mock.markers).toHaveBeenCalledTimes(2);
  mock.markers.mockResolvedValueOnce(answer([marker("a", "new")]));
  edit(view);
  await vi.advanceTimersByTimeAsync(450);
  expect(labels(view)).toEqual(["new"]);
});

it("keeps only the late plugins' markers: the others are replaced, or removed when not asked", async () => {
  vi.useFakeTimers();
  view = await editorShowing([marker("late", "kept"), marker("on-time", "old", 1), marker("disabled", "gone", 1)]);
  mock.markers.mockResolvedValueOnce(answer([marker("on-time", "new", 1)], ["late"]));
  edit(view);
  await vi.advanceTimersByTimeAsync(450);
  expect(labels(view)).toEqual(["kept", "new"]);
});

it("keeps a late plugin's marker on the line it moved to", async () => {
  vi.useFakeTimers();
  view = await editorShowing([marker("a", "moved", 1)]);
  mock.markers.mockResolvedValueOnce(answer([], ["a"]));
  // Its old line 1 is past the end now.
  view.dispatch({ changes: { from: 0, to: 7 } });
  await vi.advanceTimersByTimeAsync(450);
  expect(labels(view)).toEqual(["moved"]);
});

it("keeps a late plugin's marker that another plugin's answer for the same target hid", async () => {
  vi.useFakeTimers();
  const target = {
    path: "/p/Mapper.java",
    range: { start: { line: 3, col: 0 }, end: { line: 3, col: 4 } },
    uri: null,
  };
  const to = (pluginId: string) => ({ ...marker(pluginId, pluginId), target });
  view = await editorShowing([to("a")]);
  mock.markers.mockResolvedValueOnce(answer([to("b")], ["a"]));
  edit(view);
  await vi.advanceTimersByTimeAsync(450);
  // One button for the shared target.
  expect(labels(view)).toHaveLength(1);
  mock.markers.mockResolvedValueOnce(answer([], ["a"]));
  edit(view);
  await vi.advanceTimersByTimeAsync(450);
  expect(labels(view)).toEqual(["a"]);
});
