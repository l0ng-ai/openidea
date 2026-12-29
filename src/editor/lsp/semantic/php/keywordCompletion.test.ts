import "./index";
import { afterEach, expect, it, vi } from "vitest";
import { currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { CompletionItem } from "@/bindings";
import { setInvokeRoute } from "@/platform/tauriCore";
import { completionExtension } from "../../completion";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics } from "../languages";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: (await import("@/test/channel")).TestChannel,
}));

await ensureLanguageSemantics("php");
const php = await languages.find((l) => l.name === "PHP")!.load();
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  setInvokeRoute(null);
});

const keyword = (label: string) =>
  ({
    label,
    kind: "keyword",
    insertText: label,
    sortText: `320${label}`,
    additionalEdits: [],
    commitCharacters: [],
    server: 1,
  }) as unknown as CompletionItem;

async function offered(marked: string, server: string[]): Promise<string[]> {
  setInvokeRoute(async (command) =>
    command === "lsp_completion" ? { isIncomplete: false, items: server.map(keyword) } : null,
  );
  const caret = marked.indexOf("|");
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: marked.replace("|", ""),
      selection: { anchor: caret },
      extensions: [
        lspDoc.of({ doc: 1, path: "/p/a.php", language: "php", uiMode: "PHP", readOnly: false }),
        php,
        completionExtension(),
      ],
    }),
  });
  views.push(view);
  startCompletion(view);
  await vi.waitFor(() => expect(currentCompletions(view.state)).not.toHaveLength(0));
  return currentCompletions(view.state).map((c) => c.label);
}

it("lists case beside what the server offers in a switch", async () => {
  expect(await offered("<?php\nswitch ($a) { case 1: break; ca| }", ["callable"])).toEqual(["case", "callable"]);
});

it("lists a keyword once when the server has it too", async () => {
  expect(await offered("<?php\nswitch ($a) { case 1: break; cas| }", ["case"])).toEqual(["case"]);
});

it("lists the keywords when the server has nothing", async () => {
  expect(await offered("<?php\ntry { a(); } fin|", [])).toEqual(["finally"]);
});
