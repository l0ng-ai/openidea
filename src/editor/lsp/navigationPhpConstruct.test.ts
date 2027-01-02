import { afterEach, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { findLanguageDescription, loadSupport } from "@/editor/core/cm/languages";
import type { commands } from "@/platform/ipc";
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

const { gotoTargets } = await import("./navigation");
const { lspDoc } = await import("./lsp");
const { closePopup, useLspPopup } = await import("./popupStore");
const { ensureLanguageSemantics } = await import("./semantic/languages");
await ensureLanguageSemantics("php");
const php = await loadSupport(findLanguageDescription("PHP", "a.php")!);

let view: EditorView;
function open(text: string) {
  const anchor = text.indexOf("|");
  view = new EditorView({
    state: parsedState({
      doc: text.replace("|", ""),
      selection: { anchor },
      extensions: [php!, lspDoc.of({ doc: 1, path: "/p/a.php", language: "php", uiMode: "php", readOnly: false })],
    }),
    parent: document.body,
  });
}
afterEach(() => {
  closePopup();
  view.destroy();
  vi.clearAllMocks();
});

it("shows the documentation of a PHP construct, which has no declaration", async () => {
  open("<?php if (em|pty($x)) {}");
  await gotoTargets(view, "definition");
  expect(useLspPopup.getState().popup?.kind).toBe("doc");
  expect(lspGoto).not.toHaveBeenCalled();
});

it("shows nothing when the text changes before the documentation is there", async () => {
  open("<?php if (em|pty($x)) {}");
  const going = gotoTargets(view, "definition");
  const from = view.state.doc.toString().indexOf("empty");
  view.dispatch({ changes: { from, to: from + 5, insert: "isset" } });
  await going;
  expect(useLspPopup.getState().popup).toBeNull();
});
