import { afterEach, describe, expect, it } from "vitest";
import { CompletionContext, hasNextSnippetField } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { mergeResults, sortByNearest } from "@/editor/lsp/completion";
import {
  expandLiveTemplateAtCaret,
  templateCompletionSource,
  templateEditorExtension,
  templatesAt,
} from "@/features/templates/editor";
import { endpointEditorExtension } from "./endpoints";
import { methodCompletion } from "./headers";
import { httpLanguage } from "./language";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

/** An `.http` editor with the caret at `|`. */
function open(text: string, language = "http"): EditorView {
  const ctx: EditorDocContext = { doc: 1, path: "/p/api.http", language, uiMode: "HTTP", readOnly: false };
  view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: { anchor: text.indexOf("|") },
      extensions: [httpLanguage, templateEditorExtension(ctx), endpointEditorExtension(ctx)],
    }),
    parent: document.body,
  });
  return view;
}

function requestTemplates(text: string, language?: string): string[] {
  const v = open(text, language);
  const found = templatesAt(v.state, v.state.selection.main.head).filter((t) => t.group === "HTTP Request");
  v.destroy();
  return found.map((t) => t.abbrev);
}

async function expand(text: string): Promise<EditorView> {
  const v = open(text);
  expect(expandLiveTemplateAtCaret(v)).toBe(true);
  await new Promise((r) => setTimeout(r, 0));
  return v;
}

const selected = (v: EditorView) => v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to);
const tab = (v: EditorView) => runScopeHandlers(v, new KeyboardEvent("keydown", { key: "Tab" }), "editor");

const ALL = ["gtr", "gtrp", "ptr", "ptrp", "fptr", "mptr"];

describe("HTTP request live templates", () => {
  it.each([
    ["an empty file", "|"],
    ["a typed abbreviation", "gtr|"],
    ["a line below a separator", "GET http://x/a\n\n### Next\ngtr|"],
    ["a line below comments and variables", "@host = x\n### Next\n# @name next\ngtr|\n\n###\nGET http://x/b"],
    ["a line below a pre-request script", "< {% client.log(1) %}\ngtr|"],
  ])("apply in %s", (_name, text) => {
    expect(requestTemplates(text)).toEqual(ALL);
  });

  it.each([
    ["the headers", "GET http://x/a\ngtr|"],
    ["the headers below an extension method", "PROPFIND http://x/a\ngtr|"],
    ["the body", "POST http://x/a\n\ngtr|"],
    ["a script", "GET http://x/a\n\n> {%\n  gtr|\n%}"],
    ["a comment", "# gtr|"],
    ["the address", "GET gtr|"],
    ["a line that goes on", "gtr| http://x/a"],
    ["an indented line", "### Next\n  gtr|"],
  ])("do not apply in %s", (_name, text) => {
    expect(requestTemplates(text)).toEqual([]);
  });

  it("do not apply in other languages", () => {
    expect(requestTemplates("gtr|", "plaintext")).toEqual([]);
  });

  it.each([
    ["gtr", "GET http://localhost:80/api/item\nAccept: application/json"],
    ["gtrp", "GET http://localhost:80/api/item?id=99\nAccept: application/json"],
    ["ptr", "POST http://localhost:80/api/item\nContent-Type: application/json\n\n{}"],
    ["ptrp", "POST http://localhost:80/api/item\nContent-Type: application/x-www-form-urlencoded\n\nid=99"],
    ["fptr", "POST http://localhost:80/api/item\nContent-Type: application/json\n\n< ./input.json"],
    [
      "mptr",
      "POST http://localhost:80/api/item\nContent-Type: multipart/form-data; boundary=WebAppBoundary\n\n" +
        '--WebAppBoundary\nContent-Disposition: form-data; name="field-name"\n\nfield-value\n--WebAppBoundary--',
    ],
  ])("expands %s", async (abbrev, request) => {
    const v = await expand(`### First\n${abbrev}|`);
    expect(v.state.doc.toString()).toBe(`### First\n${request}\n\n###\n`);
    expect(selected(v)).toBe("localhost:80");
  });

  it("leaves the caret in the JSON body, where Enter starts a new line", async () => {
    const v = await expand("ptr|");
    tab(v);
    tab(v);
    const { head } = v.state.selection.main;
    expect(v.state.sliceDoc(head - 1, head + 1)).toBe("{}");
    expect(hasNextSnippetField(v.state)).toBe(false);
  });

  it.each([
    ["g", "GET"],
    ["p", "PATCH"],
    ["po", "POST"],
    ["P", "PATCH"],
    ["gtr", "gtr"],
  ])("lists %s with %s first", async (typed, first) => {
    const v = open(`${typed}|`);
    const context = new CompletionContext(v.state, typed.length, false);
    const results = [methodCompletion(context), await templateCompletionSource(context)].filter((r) => r !== null);
    const { options } = sortByNearest(mergeResults(results)!, typed);
    expect(options[0]?.displayLabel ?? options[0]?.label).toBe(first);
  });

  it("visits the fields in order and ends where the next request can start", async () => {
    const v = await expand("mptr|");
    const visited = [selected(v)];
    for (let i = 0; i < 3; i++) {
      tab(v);
      visited.push(selected(v));
    }
    expect(visited).toEqual(["localhost:80", "api/item", "field-name", "field-value"]);
    tab(v);
    const { head } = v.state.selection.main;
    expect(head).toBe(v.state.doc.length);
    expect(templatesAt(v.state, head).some((t) => t.id === "http.gtr")).toBe(true);
  });
});
