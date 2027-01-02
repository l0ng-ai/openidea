import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { indentUnit } from "@codemirror/language";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "./languages";
import { pasteReindentFilter } from "./prefs";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const BLOCK = [
  "            'CONTACT_PHONE_NO' => [",
  "                'title' => $this->translate('Telefon do kontaktu', Module::TXT_DOMAIN),",
  "                'filters' => false,",
  "                'searchable' => true,",
  "            ],",
].join("\n");

async function pasteInto(mode: "indentBlock" | "indentEachLine", before: string, after: string, text: string) {
  const support = await loadSupport(findLanguageDescription("PHP", "/p/a.php")!);
  const state = completedSyntaxState(
    EditorState.create({
      doc: before + after,
      selection: EditorSelection.cursor(before.length),
      extensions: [support!, indentUnit.of("    "), pasteReindentFilter(mode)],
    }),
  );
  const view = new EditorView({ state, parent: document.body });
  views.push(view);
  view.dispatch({
    changes: { from: before.length, insert: text },
    userEvent: "input.paste",
  });
  return view.state.doc.toString();
}

describe("PHP paste keeps relative indentation", () => {
  const head = "<?php\nclass A {\n    public function f() {\n        return [\n";
  const tail = "\n        ];\n    }\n}\n";
  it.each(["indentBlock", "indentEachLine"] as const)(
    "array element copied with its indentation (%s)",
    async (mode) => {
      const out = await pasteInto(mode, head + "            'A' => 1,\n            ", tail, BLOCK);
      expect(out).toBe(head + "            'A' => 1,\n" + BLOCK + tail);
    },
  );

  it("array() and call arguments keep their relative indentation", async () => {
    const block = [
      "            foo(",
      "                $a,",
      "                array(",
      "                    1,",
      "                ),",
      "            );",
    ].join("\n");
    const out = await pasteInto("indentEachLine", head + "            ", tail, block);
    expect(out).toBe(head + block + tail);
  });
});
