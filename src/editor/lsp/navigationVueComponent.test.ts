import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { vueLanguage } from "@/editor/core/cm/vue";
import type { commands, Location, Pos } from "@/platform/ipc";

// Vue's server answers a component tag with the `components: { X }` entry, the entry with the
// import binding, and only the binding with the component's file.
const { lspGoto, fsProbe } = vi.hoisted(() => ({
  lspGoto: vi.fn<typeof commands.lspGoto>(),
  fsProbe: vi.fn<typeof commands.fsProbe>(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      lspGoto,
      lspGotoDefinition: async (
        doc: Parameters<typeof lspGoto>[0],
        pos: Parameters<typeof lspGoto>[1],
        exact: Parameters<typeof lspGoto>[3],
      ) => {
        const answer = await lspGoto(doc, pos, "definition", exact);
        if (answer.status !== "ok") return answer;
        return { status: "ok" as const, data: { targets: answer.data, origin: null } };
      },
      fsProbe,
    },
  };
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
const { useProject } = await import("@/platform/project");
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
const SPECIFIER = { line: BINDING.range.start.line, col: 25 };
const same = (p: Pos, q: { line: number; col: number }) => p.line === q.line && Math.abs(p.col - q.col) <= 8;

let view: EditorView;
const open = (text = TEXT, at = { line: TAG.line, col: TAG.col + 1 }) => {
  view = new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: [vueLanguage(), lspDoc.of({ doc: 1, path: PARENT, language: "vue", uiMode: "Vue", readOnly: false })],
    }),
    parent: document.body,
  });
  view.dispatch({ selection: { anchor: view.state.doc.line(at.line + 1).from + at.col } });
};

beforeEach(() => {
  vi.clearAllMocks();
  useProject.setState({ project: { root: "/p" } as never });
  fsProbe.mockImplementation(async (path: string) =>
    path === CHILD
      ? { status: "ok", data: { size: 1, binary: false, tooLarge: false } }
      : { status: "error", error: { kind: "notFound" as const, message: `no ${path}` } },
  );
  lspGoto.mockImplementation(async (_doc, pos) => {
    if (same(pos, TAG)) return { status: "ok", data: [ENTRY] };
    if (same(pos, ENTRY.range.start)) return { status: "ok", data: [ENTRY, BINDING] };
    if (same(pos, BINDING.range.start)) return { status: "ok", data: [loc(CHILD, 0, 0)] };
    return { status: "ok", data: [] };
  });
});
afterEach(() => {
  closePopup();
  useProject.setState({ project: null });
  view?.destroy();
  document.body.replaceChildren();
});

describe("go to declaration on a Vue component tag", () => {
  it("opens the component's file, not its registration or import", async () => {
    open();
    await gotoTargets(view, "definition");
    expect(fsProbe).not.toHaveBeenCalled();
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

  it.each<[string, { line: number; col: number }]>([
    ["tag", { line: TAG.line, col: TAG.col + 1 }],
    ["components entry", { line: ENTRY.range.start.line, col: ENTRY.range.start.col + 1 }],
    ["binding first letter", { line: BINDING.range.start.line, col: BINDING.range.start.col }],
    ["import specifier", SPECIFIER],
  ])("opens the .vue import from the %s when the server stops in the file", async (_where, at) => {
    // tsserver without `@/` paths: tag -> entry, entry -> [entry, binding],
    // binding -> [binding], import specifier -> [].
    lspGoto.mockImplementation(async (_doc, pos) => {
      if (same(pos, TAG)) return { status: "ok", data: [ENTRY] };
      if (same(pos, ENTRY.range.start)) return { status: "ok", data: [ENTRY, BINDING] };
      if (same(pos, BINDING.range.start)) return { status: "ok", data: [BINDING] };
      return { status: "ok", data: [] };
    });
    open(TEXT, at);
    await gotoTargets(view, "definition");
    expect(openFile).toHaveBeenCalledWith(CHILD, { selection: { line: 0, col: 0 }, focus: true });
  });

  it("follows a default import split across lines", async () => {
    lspGoto.mockResolvedValue({ status: "ok", data: [BINDING] });
    open(TEXT.replace(" from ", "\n  from "), BINDING.range.start);
    await gotoTargets(view, "definition");
    expect(openFile).toHaveBeenCalledWith(CHILD, expect.anything());
  });

  it.each<[string, string, string | null]>([
    ["extensionless", TEXT.replace("index.vue", "index"), "/p"],
    ["package", TEXT.replace("@/components", "@vendor/components"), "/p"],
    ["commented out", TEXT.replace("<script>", "<script>/*").replace("export default", "*/export default"), "/p"],
    ["@/ without a project root", TEXT, null],
  ])("does not guess a component file: %s", async (_kind, text, root) => {
    useProject.setState({ project: root ? ({ root } as never) : null });
    fsProbe.mockResolvedValue({ status: "ok", data: { size: 1, binary: false, tooLarge: false } });
    lspGoto.mockResolvedValue({ status: "ok", data: [] });
    open(text, SPECIFIER);
    await gotoTargets(view, "definition");
    expect(fsProbe).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });
});
