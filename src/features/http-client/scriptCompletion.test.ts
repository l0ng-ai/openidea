import { CompletionContext } from "@codemirror/autocomplete";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { httpLanguage } from "./language";
import { scriptAt, scriptCompletion } from "./scriptCompletion";

/** Completes at `|`. */
function complete(text: string, explicit = false) {
  const pos = text.indexOf("|");
  const state = EditorState.create({ doc: text.replace("|", ""), extensions: httpLanguage });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return scriptCompletion(new CompletionContext(state, pos, explicit));
}
const labels = (text: string, explicit = false) => complete(text, explicit)?.options.map((o) => o.label) ?? null;
const pre = (code: string) => `< {%\n${code}\n%}\nGET https://example.test/a\n`;
const handler = (code: string) => `GET https://example.test/a\n\n> {%\n${code}\n%}\n`;

describe("HTTP script completion", () => {
  it("offers only what each kind of script supports", () => {
    expect(labels(pre("client.|"))).toEqual(["global", "log", "exit"]);
    expect(labels(handler("client.|"))).toEqual(["global", "test", "assert", "log", "exit"]);
    expect(labels(pre("request.|"))).toEqual([
      "method",
      "url",
      "headers",
      "body",
      "cookiesByName",
      "environment",
      "variables",
    ]);
    expect(labels(handler("request.|"))).toBeNull();
    expect(labels(pre("response.|"))).toBeNull();
    expect(labels(handler("response.|"))).toContain("status");
    expect(labels(pre("c|"))).toEqual(["client", "request", "crypto", "console"]);
    expect(labels(handler("c|"))).toEqual(["client", "response", "console"]);
  });

  it("follows members and calls", () => {
    expect(labels(pre("request.variables.s|"))).toEqual(["set", "get", "isEmpty", "clear", "clearAll"]);
    expect(labels(pre('request.headers.findByName("a.b").|'))).toEqual([
      "name",
      "getRawValue",
      "tryGetSubstitutedValue",
    ]);
    expect(labels(pre('crypto.hmac.sha256().withTextSecret("k").digest().|'))).toEqual(["toHex", "toBase64"]);
    expect(labels(pre("crypto.sha256().|"))).not.toContain("withTextSecret");
    // Not a call, not an object, or unknown.
    for (const code of ["crypto.sha256.|", "client.log.|", "request.nope.|", "my.client.|", "client.constructor.|"])
      expect(labels(pre(code))).toBeNull();
    // What a property holds isn't known.
    expect(labels(handler("response.body.|"))).toBeNull();
  });

  it("stays out of strings, comments and the rest of the file", () => {
    expect(labels(pre('const a = "client.|";'))).toBeNull();
    expect(labels(pre("// client.|"))).toBeNull();
    expect(labels("GET https://client.|\n")).toBeNull();
    expect(labels(`${pre("let a")}client.|`)).toBeNull();
    expect(labels("GET https://example.test/a\n\n> {% client.| %}\n")).toContain("test");
    expect(labels(pre("|"))).toBeNull();
    expect(labels(pre("|"), true)).toContain("client");
  });

  it("finds the kind of the script around a position", () => {
    const text = "< {% a %}\nGET /\n\n> {%\nb\n### next\nc";
    expect(scriptAt(text, text.indexOf("a"))).toBe("<");
    expect(scriptAt(text, text.indexOf("GET"))).toBeNull();
    expect(scriptAt(text, text.indexOf("b"))).toBe(">");
    expect(scriptAt(text, text.length)).toBeNull();
  });

  it("inserts the parentheses of a method and puts the caret where typing goes on", () => {
    const apply = (code: string, label: string) => {
      const text = pre(code);
      const result = complete(text)!;
      const option = result.options.find((o) => o.label === label)!;
      const view = new EditorView({ state: EditorState.create({ doc: text.replace("|", "") }) });
      const run = option.apply as (view: EditorView, o: typeof option, from: number, to: number) => void;
      run(view, option, result.from, text.indexOf("|"));
      const { head } = view.state.selection.main;
      const line = view.state.doc.lineAt(head);
      const out = `${line.text.slice(0, head - line.from)}|${line.text.slice(head - line.from)}`;
      view.destroy();
      return out;
    };
    expect(apply("client.l|", "log")).toBe("client.log(|)");
    expect(apply("client.e|", "exit")).toBe("client.exit()|");
    expect(apply("client.l|(1)", "log")).toBe("client.log(|1)");
  });
});
