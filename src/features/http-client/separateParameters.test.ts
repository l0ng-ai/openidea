import { history, undo } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpRequestBlock } from "@/platform/ipc";
import { separateParametersIntentions } from "./separateParameters";
import { parseRequests } from "./store";

vi.mock("./store", () => ({ parseRequests: vi.fn() }));

const QUERY = "Put query parameters on separate lines";
const FORM = "Put form-urlencoded parameters on separate lines";
const FORM_REQUEST = "POST https://example.com/post\nContent-Type: application/x-www-form-urlencoded\n\n";

let view: EditorView;
const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const block = (over: Partial<HttpRequestBlock>): HttpRequestBlock => ({
  index: 0,
  kind: "request",
  name: null,
  method: "GET",
  url: "",
  line: 0,
  startLine: 0,
  endLine: 0,
  ...over,
});

/** `text` with the caret at `|`; the request is on the first line unless `over` says otherwise. */
function open(text: string, over: Partial<HttpRequestBlock> = {}, extensions: Extension = []) {
  const anchor = text.indexOf("|");
  const doc = text.replace("|", "");
  const lines = doc.split("\n");
  const blank = lines.indexOf("");
  const body = blank < 0 ? {} : { bodyStartLine: blank + 1, bodyEndLine: lines.length - 1 };
  const contentType = /^content-type: *(.*)$/im.exec(doc)?.[1] ?? null;
  vi.mocked(parseRequests).mockResolvedValue([block({ endLine: lines.length - 1, contentType, ...body, ...over })]);
  view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor },
      extensions: [indentUnit.of("    "), history(), extensions],
    }),
  });
  views.push(view);
}

const offered = () => separateParametersIntentions(view, new AbortController().signal);

async function apply(text: string, label: string, over?: Partial<HttpRequestBlock>): Promise<string> {
  open(text, over);
  const found = await offered();
  expect(found.map((i) => i.label)).toEqual([label]);
  found[0]!.run();
  return view.state.doc.toString();
}

describe("query parameters", () => {
  it("writes the layout of IDEA's documentation, and undoes it in one step", async () => {
    const before =
      "GET https://example.com:8080/api/get/html?firstname=John&last|name=Doe&planet=Tatooine&town=Freetown\nAccept: */*";
    expect(await apply(before, QUERY)).toBe(
      "GET https://example.com:8080/api/get/html?\n    firstname=John&\n    lastname=Doe&\n    planet=Tatooine&\n    town=Freetown\nAccept: */*",
    );
    const { head } = view.state.selection.main;
    expect(view.state.sliceDoc(head - 4, head + 4)).toBe("lastname");
    expect(await offered()).toEqual([]);
    undo(view);
    expect(view.state.doc.toString()).toBe(before.replace("|", ""));
  });

  it.each([
    ["a bare URL", "https://example.com/?a=1|&b=2", "https://example.com/?\n    a=1&\n    b=2"],
    ["the protocol version", "GET /x?a=1|&b=2 HTTP/1.1", "GET /x?\n    a=1&\n    b=2 HTTP/1.1"],
    [
      "separators in variables",
      "GET {{host?a&b}}/x?a={{b&c}}|&{{d}}=2",
      "GET {{host?a&b}}/x?\n    a={{b&c}}&\n    {{d}}=2",
    ],
    ["a fragment", "GET /x?a=1|&b=2#c&d", "GET /x?\n    a=1&\n    b=2#c&d"],
    ["a question mark in a value", "GET /x?a=b?c|&d=2", "GET /x?\n    a=b?c&\n    d=2"],
    ["empty parameters", "GET /x?a|&&b&", "GET /x?\n    a&\n    &\n    b&"],
    ["a space after &", "GET /x?a=1|&b=2& c=3", "GET /x?\n    a=1&\n    b=2& c=3"],
    ["### after &", "GET /x?a=1|&b=2&###", "GET /x?\n    a=1&\n    b=2&###"],
    ["script markers after &", "GET /x?a=1|&b=2&> {% c&%}d", "GET /x?\n    a=1&\n    b=2&> {% c&%}d"],
    ["a partly separated query", "GET /x?a=1&\n\tb=2|&c=3\nA: b", "GET /x?\n    a=1&\n    b=2&\n    c=3\nA: b"],
    [
      "lines that start with a separator",
      "GET /x\n  /y\n  ?a=1|&b=2\n  &c=3\nA: b&c",
      "GET /x\n  /y?\n    a=1&\n    b=2&\n    c=3\nA: b&c",
    ],
  ])("handles %s", async (_, before, after) => {
    expect(await apply(before, QUERY)).toBe(after);
  });

  it.each([
    ["the caret before the query", "GET /|x?a=1&b=2"],
    ["the caret after the target", "GET /x?a=1&b=2\nA|: b&c"],
    ["the caret on the version", "GET /x?a=1&b=2 HTTP|/1.1"],
    ["one parameter", "GET /x?a=1|"],
    ["one parameter and a trailing &", "GET /x?a=1|&"],
    ["a value that would become the version", "GET /x?q=a HTTP/2|&b=2"],
    ["no query", "GET /x|&a=1&b=2"],
    ["a query in the fragment", "GET /x#?a=1|&b=2"],
    ["parameters on separate lines already", "GET /x?\n  a=1|&\n  b=2"],
    ["the other layout", "GET /x\n  ?a=1|\n  &b=2"],
  ])("is not offered for %s", async (_, text) => {
    open(text);
    expect(await offered()).toEqual([]);
  });

  it("keeps to the request at the caret", async () => {
    open("GET /a?a=1&b=2\n###\nGET /b?c=3|&d=4");
    vi.mocked(parseRequests).mockResolvedValue([block({}), block({ index: 1, line: 2, startLine: 2, endLine: 2 })]);
    (await offered())[0]!.run();
    expect(view.state.doc.toString()).toBe("GET /a?a=1&b=2\n###\nGET /b?\n    c=3&\n    d=4");
  });
});

describe("form-urlencoded parameters", () => {
  it.each([
    [
      "the documented example",
      "key1=value1&ke|y2=value2&key3=value3",
      "key1 = value1 &\nkey2 = value2 &\nkey3 = value3",
    ],
    ["empty values, names and parameters", "a=|&b&&c=1&", "a = &\nb &\n &\nc = 1 &"],
    ["a further = in a value", "a=b=c|&d=e==", "a = b=c &\nd = e=="],
    ["variables", "a={{x=1&y}}|&{{n=m}}=2", "a = {{x=1&y}} &\n{{n=m}}=2"],
    ["a partly separated body", "a = 1 &\nb=2|& c = 3", "a = 1 &\nb = 2 &\nc = 3"],
  ])("handles %s", async (_, before, after) => {
    expect(await apply(FORM_REQUEST + before, FORM)).toBe(FORM_REQUEST + after);
  });

  it("reads the media type without its parameters and case", async () => {
    const head = "POST /x\nContent-Type: Application/X-WWW-Form-Urlencoded; charset=UTF-8\n\n";
    expect(await apply(`${head}a=1|&b=2`, FORM)).toBe(`${head}a = 1 &\nb = 2`);
  });

  it.each([
    ["another content type", "POST /x\nContent-Type: text/plain\n\na=1|&b=2"],
    ["the caret in the headers", `${FORM_REQUEST.replace("Type", "Ty|pe")}a=1&b=2`],
    ["one parameter", `${FORM_REQUEST}a=1|`],
    ["parameters on separate lines already", `${FORM_REQUEST}a=1|&\nb=2`],
    ["a name that would become a file", `${FORM_REQUEST}a=1|&<=2`],
    ["a name that would become a response handler", `${FORM_REQUEST}>=1|&b=2`],
    ["a name that would end a script", `${FORM_REQUEST}a=1|&%}=2`],
    ["a name that would become a separator", `${FORM_REQUEST}a=1|&###b=2`],
  ])("is not offered for %s", async (_, text) => {
    open(text);
    expect(await offered()).toEqual([]);
  });

  it("is not offered for a body with a file in it", async () => {
    open(`${FORM_REQUEST}a=1|&b=2&\n< ./rest.txt`, { bodyStartLine: null, bodyEndLine: null });
    expect(await offered()).toEqual([]);
  });
});

describe("the editor", () => {
  const text = "GET /x?a=1|&b=2";

  it("is not offered in a read-only file, for a run line or for a file that does not parse", async () => {
    open(text, {}, EditorState.readOnly.of(true));
    expect(await offered()).toEqual([]);
    view.destroy();
    open(text, { kind: "run" });
    expect(await offered()).toEqual([]);
    vi.mocked(parseRequests).mockRejectedValue(new Error("unclosed"));
    expect(await offered()).toEqual([]);
  });

  it("is not offered for several carets", async () => {
    open(text, {}, EditorState.allowMultipleSelections.of(true));
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(8), EditorSelection.cursor(12)]) });
    expect(await offered()).toEqual([]);
  });

  it("does nothing once the document has changed", async () => {
    open(text);
    const pending = offered();
    view.dispatch({ changes: { from: 0, insert: "\n" } });
    expect(await pending).toEqual([]);
    open(text);
    const [found] = await offered();
    view.dispatch({ changes: { from: 0, insert: "\n" } });
    found!.run();
    expect(view.state.doc.toString()).toBe("\nGET /x?a=1&b=2");
  });
});
