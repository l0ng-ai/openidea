import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { commands, Location, Pos } from "@/platform/ipc";

// Vue's server answers a component tag with the `components: { X }` entry, the entry with the
// import binding, and only the binding with the component's file.
const { lspGoto } = vi.hoisted(() => ({ lspGoto: vi.fn<typeof commands.lspGoto>() }));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, lspGoto } };
});
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = () => {};
  },
}));

const { gotoTargets } = await import("./navigation");
const { lspDoc } = await import("./lsp");
const { closePopup } = await import("./popupStore");
const { provideEditorService } = await import("@/workbench/contributions");
const openFile = vi.fn(async () => {});
provideEditorService({ openFile } as never);

const PARENT = "/p/src/Parent.vue";
const CHILD = "/p/src/components/ChildComp/index.vue";
const TEXT = [
  "<template>",
  "  <div>",
  "    <ChildComp />",
  "  </div>",
  "</template>",
  "",
  "<script>",
  "import ChildComp from '@/components/ChildComp/index.vue'",
  "",
  "export default {",
  "  components: {",
  "    ChildComp,",
  "  },",
  "}",
  "</script>",
  "",
].join("\n");
const loc = (path: string, line: number, col: number): Location => ({
  path,
  range: { start: { line, col }, end: { line, col: col + 9 } },
});
const TAG = { line: 2, col: 5 };
const ENTRY = loc(PARENT, 11, 4);
const BINDING = loc(PARENT, 7, 7);
const same = (p: Pos, q: { line: number; col: number }) => p.line === q.line && Math.abs(p.col - q.col) <= 8;

let view: EditorView;
const open = () => {
  view = new EditorView({
    state: EditorState.create({
      doc: TEXT,
      extensions: [lspDoc.of({ doc: 1, path: PARENT, language: "vue", uiMode: "Vue", readOnly: false })],
    }),
    parent: document.body,
  });
  view.dispatch({ selection: { anchor: view.state.doc.line(TAG.line + 1).from + TAG.col + 1 } });
};

beforeEach(() => {
  vi.clearAllMocks();
  lspGoto.mockImplementation(async (_doc, pos) => {
    if (same(pos, TAG)) return { status: "ok", data: [ENTRY] };
    if (same(pos, ENTRY.range.start)) return { status: "ok", data: [ENTRY, BINDING] };
    if (same(pos, BINDING.range.start)) return { status: "ok", data: [loc(CHILD, 0, 0)] };
    return { status: "ok", data: [] };
  });
});
afterEach(() => {
  closePopup();
  view?.destroy();
  document.body.replaceChildren();
});

describe("go to declaration on a Vue component tag", () => {
  it("opens the component's file, not its registration or import", async () => {
    open();
    await gotoTargets(view, "definition");
    expect(openFile).toHaveBeenCalledWith(CHILD, { selection: { line: 0, col: 0 }, focus: true });
  });

  it("starts from the components option when the server finds nothing for the tag (#9037)", async () => {
    // Vue 2's Options API: Volar maps the tag through a type, and the server answers nothing.
    lspGoto.mockImplementation(async (_doc, pos) => {
      if (same(pos, ENTRY.range.start)) return { status: "ok", data: [BINDING] };
      if (same(pos, BINDING.range.start)) return { status: "ok", data: [loc(CHILD, 0, 0)] };
      return { status: "ok", data: [] };
    });
    open();
    await gotoTargets(view, "definition");
    expect(openFile).toHaveBeenCalledWith(CHILD, { selection: { line: 0, col: 0 }, focus: true });
  });

  it("keeps the server's answer when no hop leaves the file", async () => {
    lspGoto.mockResolvedValue({ status: "ok", data: [ENTRY] });
    open();
    await gotoTargets(view, "definition");
    expect(openFile).toHaveBeenCalledWith(PARENT, { selection: { line: 11, col: 4 }, focus: true });
    expect(openFile).not.toHaveBeenCalledWith(CHILD, expect.anything());
  });
});
