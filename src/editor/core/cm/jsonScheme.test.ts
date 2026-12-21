import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { syntaxHighlighting } from "@codemirror/language";
import { completedSyntaxState } from "@/test/syntax";
import { openideaHighlightStyle } from "./highlight";
import { findLanguageDescription, loadSupport } from "./languages";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const DOC = '{"a\\n": [1, true, "x\\u00e9"]}';

async function render(doc = DOC) {
  const support = await loadSupport(findLanguageDescription("JSON", "/p/a.json")!);
  const state = completedSyntaxState(
    EditorState.create({ doc, extensions: [support!, syntaxHighlighting(openideaHighlightStyle)] }),
  );
  const view = new EditorView({ state, parent: document.body });
  views.push(view);
  return view;
}

/** The `--syn-*` token each text node is coloured by (its innermost styled span), from the highlight style's own rules. */
function tokens(view: EditorView) {
  const rules = openideaHighlightStyle.module!.getRules();
  const tokenOf = (el: HTMLElement) => {
    for (const cls of el.className.split(/\s+/)) {
      const rule = new RegExp(`\\.${cls.replace(/[$]/g, "\\$")}\\s*\\{([^}]*)\\}`).exec(rules)?.[1];
      const token = rule && /color: var\(--syn-([\w-]+)/.exec(rule)?.[1];
      if (token) return token;
    }
    return undefined;
  };
  const out = new Map<string, string>();
  const walk = document.createTreeWalker(view.contentDOM, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    for (let el = n.parentElement; el && el !== view.contentDOM; el = el.parentElement) {
      const token = tokenOf(el);
      if (token) {
        out.set(n.textContent ?? "", token);
        break;
      }
    }
  }
  return out;
}

describe("JSON colour scheme tokens", () => {
  it("colours punctuation, property keys and valid escape sequences apart", async () => {
    const found = tokens(await render());
    expect(found.get("{")).toBe("json-braces");
    expect(found.get("[")).toBe("json-brackets");
    expect(found.get(":")).toBe("json-colon");
    expect(found.get(",")).toBe("json-comma");
    expect(found.get("true")).toBe("literal");
    expect(found.get("1")).toBe("number");
    // The key's own text is split at its escapes.
    expect(found.get('"a')).toBe("json-property-key");
    expect(found.get("\\n")).toBe("escape");
    expect(found.get("\\u00e9")).toBe("escape");
  });

  it("marks an invalid escape sequence even though the grammar rejects the string", async () => {
    const found = tokens(await render('{"k": "x\\q \\u12 \\" end"}'));
    expect(found.get("\\q")).toBe("invalid");
    expect(found.get("\\u")).toBe("invalid");
    expect(found.get('\\"')).toBe("escape");
  });
});
