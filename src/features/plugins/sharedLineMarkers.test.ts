import { afterEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { iconAreaExtension } from "@/editor/core/cm/iconArea";
import { offsetsToRange, type EditorDocContext } from "@/editor/api";
import type { FileMarkers, LineMarkerInfo, Location } from "@/platform/ipc";
import { indexedMarkers } from "./indexedMarkers";
import { pluginLineMarkerGutter } from "./lineMarkerGutter";
import { usePluginMarkers } from "./markerStore";

const mock = vi.hoisted(() => ({ markers: vi.fn(), navigate: vi.fn(), popup: vi.fn() }));
vi.mock(import("@/platform/ipc"), async (original) => {
  const actual = await original();
  return { ...actual, commands: { ...actual.commands, pluginLineMarkers: mock.markers } };
});
vi.mock("@/editor/lsp/navigation", () => ({
  navigateTo: mock.navigate,
  locationItems: async (targets: Location[]) => targets,
}));
vi.mock("@/editor/lsp/popupStore", () => ({ openPopup: mock.popup }));
vi.mock("./backend", () => ({ pluginsBackend: () => ({ onEvent: () => () => {} }) }));

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  usePluginMarkers.setState({ entries: new Map() });
  vi.useRealTimers();
  vi.resetAllMocks();
});

const SOURCE = "interface UserMapper {\n  User findById(int id);\n}\n";
const buttons = () => [...view!.dom.querySelectorAll<HTMLButtonElement>("button.cm-plugin-mapping-button")];
const at = (path: string, from: number, to: number): Location => ({
  path,
  range: { start: { line: from, col: 0 }, end: { line: to, col: 4 } },
});
/** The whole `<select>` of the line marker, and the id the index points at inside it. */
const STATEMENT = at("/p/UserMapper.xml", 3, 6);
const STATEMENT_ID = at("/p/UserMapper.xml", 3, 3);

/** An editor whose document index has `indexed` for the method, and whose line markers `provided` come after it. */
async function open(indexed: { pluginId: string; targets: Location[] }[], provided: Partial<LineMarkerInfo>[]) {
  vi.useFakeTimers();
  mock.markers.mockResolvedValue({
    status: "ok",
    data: {
      markers: provided.map((m) => ({
        pluginId: "mybatis",
        line: 1,
        icon: "implemented",
        tooltip: "Go to findById",
        target: STATEMENT,
        ...m,
      })),
      late: [],
    },
  });
  const path = "/p/UserMapper.java";
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: SOURCE,
      extensions: [
        iconAreaExtension,
        pluginLineMarkerGutter({ doc: 1, path } as EditorDocContext),
        indexedMarkers(path),
      ],
    }),
  });
  const from = SOURCE.indexOf("findById");
  const range = offsetsToRange(view.state.doc, from, from + 8);
  const entry: FileMarkers = { path, version: 1, markers: indexed.map((m) => ({ ...m, range, icon: null })) };
  usePluginMarkers.setState({ entries: new Map([[path, entry]]) });
  await vi.advanceTimersByTimeAsync(0);
}

it("shows one icon for a plugin that has a line marker and an indexed marker on a line", async () => {
  await open([{ pluginId: "mybatis", targets: [STATEMENT_ID] }], [{}]);
  // The index answers first and fills in until the plugin does.
  expect(buttons().map((b) => b.title)).toEqual(["UserMapper.xml:4"]);
  await vi.advanceTimersByTimeAsync(450);
  expect(buttons().map((b) => b.title)).toEqual(["Go to findById"]);
  buttons()[0]!.click();
  expect(mock.navigate).toHaveBeenCalledWith(STATEMENT);
});

it("adds the targets only the index knows to the line marker", async () => {
  const other = at("/p/oracle/UserMapper.xml", 8, 8);
  await open([{ pluginId: "mybatis", targets: [STATEMENT_ID, other] }], [{}]);
  await vi.advanceTimersByTimeAsync(450);
  expect(buttons()).toHaveLength(1);
  expect(buttons()[0]!.title).toContain("(2)");
  buttons()[0]!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(mock.popup).toHaveBeenCalledWith(expect.objectContaining({ items: [STATEMENT, other] }));
});

it("keeps the icons of different plugins, and of a line marker without a target", async () => {
  await open([{ pluginId: "mybatis", targets: [STATEMENT_ID] }], [{ pluginId: "other" }]);
  await vi.advanceTimersByTimeAsync(450);
  expect(buttons().map((b) => b.title)).toEqual(["Go to findById", "UserMapper.xml:4"]);
  view!.destroy();
  await open([{ pluginId: "mybatis", targets: [STATEMENT_ID] }], [{ target: null }]);
  await vi.advanceTimersByTimeAsync(450);
  expect(buttons().map((b) => b.title)).toEqual(["UserMapper.xml:4"]);
});
