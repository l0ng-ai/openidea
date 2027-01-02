import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { javascript } from "@codemirror/lang-javascript";
import { EditorView } from "@codemirror/view";
import { vueLanguage } from "@/editor/core/cm/vue";
import type { commands, Location } from "@/platform/ipc";
import { parsedState } from "@/test/parsedState";

const { lspGoto } = vi.hoisted(() => ({ lspGoto: vi.fn<typeof commands.lspGoto>() }));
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
const { provideEditorService } = await import("@/workbench/contributions");
const openFile = vi.fn(async () => {});
provideEditorService({ openFile } as never);

let view: EditorView;
/** Goes to the declaration of `reset` at the `|`; the server answers line 2 and the caret's own place. */
async function goFrom(language: "vue" | "typescript", text: string) {
  const path = language === "vue" ? "/p/List.vue" : "/p/list.ts";
  const anchor = text.indexOf("|");
  view = new EditorView({
    state: parsedState({
      doc: text.replace("|", ""),
      selection: { anchor },
      extensions: [
        language === "vue" ? vueLanguage() : javascript({ typescript: true }),
        lspDoc.of({ doc: 1, path, language, uiMode: language, readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  const line = view.state.doc.lineAt(anchor);
  const at = (l: number, col: number): Location => ({
    path,
    range: { start: { line: l, col }, end: { line: l, col: col + 5 } },
  });
  lspGoto.mockResolvedValue({ status: "ok", data: [at(2, 8), at(line.number - 1, line.text.indexOf("reset"))] });
  await gotoTargets(view, "definition");
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  closePopup();
  view.destroy();
});

it.each<["vue" | "typescript", string]>([
  ["vue", "<script>\nexport default { setup() {\nconst   reset = () => {};\nreturn { re|set };\n} };\n</script>\n"],
  ["typescript", "define({\nsetup() {\nconst   reset = () => {};\nreturn { |reset };\n} });\n"],
  ["typescript", "define({\nsetup() {\nconst   reset = () => {};\nreturn { a: 1, reset| };\n} });\n"],
])("goes from a shorthand property to its variable (%s)", async (language, text) => {
  await goFrom(language, text);
  expect(openFile).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
    selection: { line: 2, col: 8 },
    focus: true,
  });
});

it("keeps showing usages on a property with its own value", async () => {
  await goFrom("typescript", "define({\nsetup() {\nconst   reset = () => {};\nreturn { re|set: 1 };\n} });\n");
  expect(openFile).not.toHaveBeenCalled();
});
