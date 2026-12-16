import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _emitEditorEvent, viewShown, type EditorDocContext } from "@/editor/api";
import { useProject } from "@/platform/project";
import type { LineMarkerInfo, PluginEvent } from "@/bindings";
import { iconAreaExtension } from "@/editor/core/cm/iconArea";
import { pluginLineMarkerGutter } from "./lineMarkerGutter";
import { pluginIconName } from "./pluginIcon";
import { projectMarkerIcon } from "./markerIcons";
const mock = vi.hoisted(() => ({
  markers: vi.fn(),
  languages: vi.fn(),
  assets: vi.fn(),
  event: undefined as ((event: PluginEvent) => void) | undefined,
  off: vi.fn(),
}));
vi.mock(import("@/platform/ipc"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    commands: { ...actual.commands, pluginLineMarkers: mock.markers, pluginLineMarkerLanguages: mock.languages },
  };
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

// A recently used tab keeps its view, detached from the document, while hidden.
async function shownEditor() {
  mock.markers.mockResolvedValue(answer([marker("test", "old")]));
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
  mock.markers.mockResolvedValue(answer([]));
  mock.event!({ type: "documentIndexesChanged" });
  await vi.advanceTimersByTimeAsync(450);
  await showAgain(view);
  expect(labels(view)).toEqual([]);
});

it("asks again when shown after its document changed while hidden", async () => {
  vi.useFakeTimers();
  view = await shownEditor();
  view.dom.remove();
  mock.markers.mockResolvedValue(answer([marker("test", "new")]));
  view.dispatch({ changes: { from: 0, insert: "x" } });
  await vi.advanceTimersByTimeAsync(450);
  await showAgain(view);
  expect(labels(view)).toEqual(["new"]);
});

it("asks again when shown if the tab was hidden while an answer was in flight", async () => {
  vi.useFakeTimers();
  view = await shownEditor();
  let reply!: (value: unknown) => void;
  mock.markers.mockReturnValueOnce(new Promise((resolve) => (reply = resolve)));
  mock.event!({ type: "documentIndexesChanged" });
  await vi.advanceTimersByTimeAsync(450);
  view.dom.remove();
  reply(answer([marker("test", "dropped")]));
  await vi.advanceTimersByTimeAsync(0);
  mock.markers.mockResolvedValue(answer([marker("test", "new")]));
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
  mock.markers.mockResolvedValue(answer([marker("test", "new")]));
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
  mock.markers.mockResolvedValue(answer([]));
  mock.event!({ type: "documentIndexesChanged" });
  await vi.advanceTimersByTimeAsync(450);
  await showAgain(view);
  older(answer([marker("test", "stale")]));
  await vi.advanceTimersByTimeAsync(0);
  expect(labels(view)).toEqual([]);
});

// MyBatis: a statement's markers in the XML come from the Java mapper's methods.
const covered = (languages: string[]) => mock.languages.mockResolvedValue({ status: "ok", data: languages });
const save = async (path = "/w/a/Mapper.java") => {
  _emitEditorEvent({ type: "docSaved", doc: 1, path });
  await vi.advanceTimersByTimeAsync(450);
};
function xmlEditor(path = "/w/a/Mapper.xml", doc = 2) {
  return new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: "<select/>",
      extensions: [iconAreaExtension, pluginLineMarkerGutter({ doc, path, language: "xml" } as EditorDocContext)],
    }),
  });
}
async function xmlShowing(path?: string, doc?: number) {
  covered(["java", "xml"]);
  mock.markers.mockResolvedValue(answer([marker("mybatis", "old")]));
  const created = xmlEditor(path, doc);
  await vi.advanceTimersByTimeAsync(450);
  expect(labels(created)).toEqual(["old"]);
  return created;
}
function inProject(project: object) {
  const before = useProject.getState().project;
  useProject.setState({ project: project as never });
  onTestFinished(() => useProject.setState({ project: before }));
}

it("asks again in the editor beside the one saved, keeping its markers until the answer", async () => {
  vi.useFakeTimers();
  inProject({ root: "/w/a" });
  view = await xmlShowing();
  const java = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: "interface Mapper {}",
      extensions: [
        iconAreaExtension,
        pluginLineMarkerGutter({ doc: 1, path: "/w/a/Mapper.java", language: "java" } as EditorDocContext),
      ],
    }),
  });
  await vi.advanceTimersByTimeAsync(450);
  onTestFinished(() => java.destroy());
  mock.markers.mockClear();
  let reply!: (value: unknown) => void;
  mock.markers.mockReturnValueOnce(new Promise((resolve) => (reply = resolve)));
  // The icon area is as wide as its spacer's icons.
  const width = () => view!.dom.querySelectorAll(".cm-openidea-iconSpacer").length;
  expect(width()).toBe(1);
  await save();
  // The languages are those of the saved file's plugins; both editors ask.
  expect(mock.languages).toHaveBeenCalledWith("/w/a/Mapper.java");
  expect(mock.markers.mock.calls).toEqual([[2], [1]]);
  // Pending: the old markers hold the icon area open.
  expect(labels(view)).toEqual(["old"]);
  expect(width()).toBe(1);
  reply(answer([marker("mybatis", "new")]));
  await vi.advanceTimersByTimeAsync(0);
  expect(labels(view)).toEqual(["new"]);
});

it("asks a kept tab hidden during the save once it is shown again", async () => {
  vi.useFakeTimers();
  inProject({ root: "/w/a" });
  view = await xmlShowing();
  view.dom.remove();
  mock.markers.mockResolvedValue(answer([marker("mybatis", "new")]));
  await save();
  await save();
  expect(mock.markers).toHaveBeenCalledTimes(1);
  await showAgain(view);
  expect(mock.markers).toHaveBeenCalledTimes(2);
  expect(labels(view)).toEqual(["new"]);
});

it("does not ask again for a save no plugin of the editor's language covers", async () => {
  vi.useFakeTimers();
  inProject({ root: "/w/a" });
  view = await xmlShowing();
  covered(["markdown"]);
  await save("/w/a/README.md");
  covered([]);
  await save("/w/a/notes.txt");
  expect(mock.markers).toHaveBeenCalledTimes(1);
});

it("asks again for a save a plugin of every language covers", async () => {
  vi.useFakeTimers();
  inProject({ root: "/w/a" });
  view = await xmlShowing();
  covered(["*"]);
  await save("/w/a/README.md");
  expect(mock.markers).toHaveBeenCalledTimes(2);
});

it("does not ask again for a save in another project root of the workspace", async () => {
  vi.useFakeTimers();
  inProject({ root: "/w", workspace: { projects: ["/w/a", "/w/b"] } });
  view = await xmlShowing();
  await save("/w/b/Mapper.java");
  // Outside every member: no root to share.
  await save("/w/other/Mapper.java");
  expect(mock.markers).toHaveBeenCalledTimes(1);
  await save("/w/a/Mapper.java");
  expect(mock.markers).toHaveBeenCalledTimes(2);
});

it("does not ask again for a save outside a single-folder project", async () => {
  vi.useFakeTimers();
  inProject({ root: "/repo/app" });
  view = await xmlShowing("/repo/app/Mapper.xml");
  await save("/repo/shared/Other.java");
  expect(mock.markers).toHaveBeenCalledTimes(1);
});

it("does not reject when the languages can't be asked", async () => {
  vi.useFakeTimers();
  inProject({ root: "/w/a" });
  view = await xmlShowing();
  mock.languages.mockRejectedValue(new Error("no backend"));
  await save();
  expect(mock.markers).toHaveBeenCalledTimes(1);
});

it("asks again in the editor of the saved document", async () => {
  vi.useFakeTimers();
  inProject({ root: "/w/a" });
  view = await xmlShowing("/w/a/Mapper.xml", 1);
  await save("/w/a/Mapper.xml");
  expect(mock.markers).toHaveBeenCalledTimes(2);
});

it("does not ask a tab hidden before the save's request goes out until it is shown again", async () => {
  vi.useFakeTimers();
  inProject({ root: "/w/a" });
  view = await xmlShowing();
  _emitEditorEvent({ type: "docSaved", doc: 1, path: "/w/a/Mapper.java" });
  await vi.advanceTimersByTimeAsync(100);
  view.dom.remove();
  await vi.advanceTimersByTimeAsync(450);
  expect(mock.markers).toHaveBeenCalledTimes(1);
  await showAgain(view);
  expect(mock.markers).toHaveBeenCalledTimes(2);
});

const refreshMarkers = (path: string | null, languages = ["xml"], root = "/w/a"): PluginEvent => ({
  type: "lineMarkersChanged",
  pluginId: "mybatis",
  root,
  path,
  languages,
});

it("shows a background result without an edit and coalesces a burst of file refreshes", async () => {
  vi.useFakeTimers();
  inProject({ trusted: true, root: "/w/a" });
  mock.markers.mockResolvedValue(answer([]));
  view = xmlEditor();
  await vi.advanceTimersByTimeAsync(450);
  expect(labels(view)).toEqual([]);
  mock.markers.mockResolvedValue(answer([marker("mybatis", "ready")]));
  for (let i = 0; i < 100; i++) {
    mock.event!(refreshMarkers("/w/a/Mapper.xml"));
    vi.advanceTimersByTime(5);
  }
  await vi.advanceTimersByTimeAsync(500);
  expect(mock.markers).toHaveBeenCalledTimes(2);
  expect(labels(view)).toEqual(["ready"]);
});

it("limits a plugin refresh to its file or declared languages in the requested project", async () => {
  vi.useFakeTimers();
  inProject({ trusted: true, root: "/w", workspace: { projects: ["/w/a", "/w/b"] } });
  view = await xmlShowing();
  const first = mock.event!;
  const second = await xmlShowing("/w/a/Other.xml", 3);
  onTestFinished(() => second.destroy());
  const both = async (event: PluginEvent) => {
    mock.markers.mockClear();
    first(event);
    mock.event!(event);
    await vi.advanceTimersByTimeAsync(450);
    return mock.markers.mock.calls;
  };
  expect(await both(refreshMarkers(null, ["*"], "/w/b"))).toEqual([]);
  expect(await both(refreshMarkers(null, ["java"]))).toEqual([]);
  expect(await both(refreshMarkers("/w/a/Other.xml"))).toEqual([[3]]);
  expect(await both(refreshMarkers(null, ["java", "xml"]))).toEqual([[2], [3]]);
  expect(await both(refreshMarkers(null, ["*"]))).toEqual([[2], [3]]);
  expect(await both(refreshMarkers(null, ["xml"], "/w"))).toEqual([[2], [3]]);
  expect(mock.languages).not.toHaveBeenCalled();
  inProject({ trusted: true, root: "/w/b", workspace: { projects: ["/w/b", "/w/a"] } });
  expect(await both(refreshMarkers(null, ["*"], "/w/b"))).toEqual([]);
  inProject({ root: "/w/a", trusted: false });
  expect(await both(refreshMarkers(null))).toEqual([]);
});

it("defers a hidden tab's refresh until shown and keeps its late markers until the next answer", async () => {
  vi.useFakeTimers();
  inProject({ trusted: true, root: "/w/a" });
  view = await xmlShowing();
  view.dom.remove();
  mock.markers.mockResolvedValueOnce(answer([], ["mybatis"]));
  mock.event!(refreshMarkers(null));
  await vi.advanceTimersByTimeAsync(450);
  mock.event!(refreshMarkers("/w/a/Mapper.xml"));
  await vi.advanceTimersByTimeAsync(450);
  expect(mock.markers).toHaveBeenCalledTimes(1);
  await showAgain(view);
  await vi.advanceTimersByTimeAsync(1000);
  expect(mock.markers).toHaveBeenCalledTimes(2);
  expect(labels(view)).toEqual(["old"]);
  let reply!: (value: unknown) => void;
  mock.markers.mockReturnValueOnce(new Promise((resolve) => (reply = resolve)));
  mock.event!(refreshMarkers(null));
  await vi.advanceTimersByTimeAsync(450);
  expect(mock.markers).toHaveBeenCalledTimes(3);
  expect(labels(view)).toEqual(["old"]);
  expect(view.dom.querySelectorAll(".cm-openidea-iconSpacer")).toHaveLength(1);
  reply(answer([]));
  await vi.advanceTimersByTimeAsync(0);
  expect(labels(view)).toEqual([]);
});
