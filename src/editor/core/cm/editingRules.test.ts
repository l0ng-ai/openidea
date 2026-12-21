import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { insertNewlineAndIndent } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { commentTokens, loadLanguageInfos } from "./languages";

// Its own file: loading language definitions changes how other tests resolve modes.
const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** `|` marks the caret. */
function make(text: string, extensions: Extension = []) {
  const at = text.indexOf("|");
  const view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: EditorSelection.cursor(at),
      extensions,
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function show(view: EditorView): string {
  const { doc, selection } = view.state;
  const head = selection.main.head;
  return doc.sliceString(0, head) + "|" + doc.sliceString(head);
}

describe("fallback indentation from a definition's [editing] rules", () => {
  const info = {
    id: "starlark",
    name: "Starlark",
    extensions: ["bzl"],
    uiMode: null,
    lineComment: "#",
    blockComment: null,
    indent: { tabSize: 4, insertSpaces: true },
    editing: {
      indentAfter: [":"],
      dedentAfter: ["return", "pass", "fail"],
      pairs: [],
      stringPrefixes: [],
      indentationBased: false,
    },
  };
  const star = [EditorState.tabSize.of(4), indentUnit.of("    "), commentTokens(info)];

  it("indents after indent-after and dedents after dedent-after words", async () => {
    await loadLanguageInfos({ languages: async () => [info] } as never);
    const v = make("def _impl(ctx):|", star);
    insertNewlineAndIndent(v);
    expect(show(v)).toBe("def _impl(ctx):\n    |");
    const w = make("def _impl(ctx):\n    return x|", star);
    insertNewlineAndIndent(w);
    expect(show(w)).toBe("def _impl(ctx):\n    return x\n|");
    // Not after a word that only starts with a listed one, nor a continued statement.
    const x = make("def f():\n    returned = 1|", star);
    insertNewlineAndIndent(x);
    expect(show(x)).toBe("def f():\n    returned = 1\n    |");
    const y = make('def f():\n    fail("a",|', star);
    insertNewlineAndIndent(y);
    expect(show(y)).toBe('def f():\n    fail("a",\n    |');
  });
});
