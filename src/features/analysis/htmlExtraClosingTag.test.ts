import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import type { Settings } from "@/platform/ipc";
import { HTML_EXTRA_CLOSING_TAG_INSPECTION as ID, HTML_EXTRA_CLOSING_TAG_PRODUCER } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { extraClosingTagFindings, htmlExtraClosingTagExtension } from "./htmlExtraClosingTag";

const docOf = (source: string) => EditorState.create({ doc: source }).doc;

/** Each finding's closing tag, in source order, as the editor's (line-ending-normalised) text has it. */
const check = (source: string) => {
  const doc = docOf(source);
  const text = doc.toString();
  return extraClosingTagFindings(doc).map(({ from, to }) => text.slice(from, to));
};

/** The source with every reported closing tag removed. */
function fixed(source: string): string {
  const doc = docOf(source);
  const findings = extraClosingTagFindings(doc);
  let out = doc.toString();
  for (const { from, to } of [...findings].sort((a, b) => b.from - a.from)) out = out.slice(0, from) + out.slice(to);
  return out;
}

describe("extra closing tag findings", () => {
  it.each([
    ["a br", "<br></br>", ["</br>"]],
    ["a self-closing br", "<br/></br>", ["</br>"]],
    ["an upper-case br", "<BR></BR>", ["</BR>"]],
    ["a mixed-case br", "<Br></bR>", ["</bR>"]],
    ["a lower-case closing tag after upper-case open", "<BR></br>", ["</br>"]],
    ["an upper-case closing tag after lower-case open", "<br></BR>", ["</BR>"]],
    ["an img", '<img src="x"></img>', ["</img>"]],
    ["an upper-case link", "<LINK rel=x></link>", ["</link>"]],
    ["a link with attributes", '<link rel="stylesheet" href="a.css"></LINK>', ["</LINK>"]],
    ["an area", '<area href="x"></area>', ["</area>"]],
    ["a base", "<base href=x></base>", ["</base>"]],
    ["a col", "<col></col>", ["</col>"]],
    ["an embed", "<embed></embed>", ["</embed>"]],
    ["a frame", "<frame></frame>", ["</frame>"]],
    ["an hr", "<hr></hr>", ["</hr>"]],
    ["an input", "<input></input>", ["</input>"]],
    ["a meta", '<meta charset="utf-8"></meta>', ["</meta>"]],
    ["a param", "<param></param>", ["</param>"]],
    ["a source", "<source></source>", ["</source>"]],
    ["a track", "<track></track>", ["</track>"]],
    ["a wbr", "<wbr></wbr>", ["</wbr>"]],
    ["a br inside a div", "<div><br></br></div>", ["</br>"]],
    ["a br inside a p", "<p>a<br></br></p>", ["</br>"]],
    ["an img inside a p", "<p><img></img></p>", ["</img>"]],
    ["a br after other content in an unclosed p", "<p>a<br></br>", ["</br>"]],
    ["the last of several void elements", "<p><br><br></br></p>", ["</br>"]],
    ["two void elements in a row", "<br></br><img></img>", ["</br>", "</img>"]],
  ])("reports %s", (_name, source, expected) => {
    expect(check(source)).toEqual(expected);
  });

  it.each([
    ["spaces between the tags", "<br>   </br>"],
    ["a line break between the tags", "<br>\n</br>"],
    ["tabs and CRLF between the tags", "<br>\t\r\n</br>"],
    ["spaces inside a div", "<div>\n  <br>\n  </br>\n</div>"],
    ["trailing whitespace inside an unclosed p", "<p>a<br>\n  </br>\n</p>"],
  ])("skips whitespace %s", (_name, source) => {
    expect(check(source)).toEqual(["</br>"]);
  });

  it.each([
    ["a standalone closing tag", "</br>"],
    ["a closing tag after text", "text </br>"],
    ["a non-void element", "<div></div>"],
    ["a closing tag after a closed p", "<p>a</p></br>"],
    ["a closing tag after a closed div holding br", "<div><br></div></br>"],
    ["text between br and the closing tag", "<p>a<br>text</br></p>"],
    ["another element between br and the closing tag", "<p><br><img></br></p>"],
    ["a closing tag for another void element", "<br></img>"],
    ["a closing tag for a void element that is not last", "<img></br>"],
    ["a closing tag with no open tag", "</img>"],
    ["a comment between br and the closing tag", "<br><!-- c --></br>"],
    ["a br inside a closed div followed by a closing tag", "<div><br></div>\n</br>"],
    ["a closing tag whose name has a hyphen", "<br></my-br>"],
    ["a namespaced closing tag", "<br></x:br>"],
    ["a namespaced element", "<x:br></x:br>"],
    ["a custom element", "<my-br></my-br>"],
    ["a closing tag with the wrong case for a custom element", "<br></MY-BR>"],
    ["a br inside svg", "<svg><br></br></svg>"],
    ["an img inside svg", "<svg><img></img></svg>"],
    ["a br inside math", "<math><br></br></math>"],
    ["a br inside svg inside a div", "<div><svg><br></br></svg></div>"],
    ["a br inside textarea", "<textarea><br></br></textarea>"],
    ["a closing tag inside script", '<script>const s = "</br>";</script>'],
    ["a closing tag inside a comment", "<!-- <br></br> -->"],
    ["a closing tag inside an attribute", '<div title="<br></br>"></div>'],
    ["an incomplete closing tag", "<br></br"],
    ["an incomplete close", "<br></"],
    ["an unclosed br", "<br>"],
    ["a self-closing br", "<br/>"],
    ["a Lezer self-closer that is not a JetBrains void element: keygen", "<keygen></keygen>"],
    ["a Lezer self-closer that is not a JetBrains void element: menuitem", "<menuitem></menuitem>"],
    ["a Lezer self-closer that is not a JetBrains void element: command", "<command></command>"],
  ])("leaves %s alone", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("reports the range of the closing tag and stores the lower-cased name", () => {
    const source = "<div>\n  <BR>\n  </BR>\n</div>";
    const from = source.indexOf("</BR>");
    expect(extraClosingTagFindings(docOf(source))).toEqual([{ from, to: from + 5, name: "br" }]);
  });

  it("reports findings in source order", () => {
    const source = "<br></br>\n<img></img>\n<hr></hr>";
    expect(extraClosingTagFindings(docOf(source)).map(({ from, to }) => source.slice(from, to))).toEqual([
      "</br>",
      "</img>",
      "</hr>",
    ]);
  });

  it.each([
    ["a bare br", "<br></br>", "<br>"],
    ["a br inside a p", "<p>a<br></br></p>", "<p>a<br></p>"],
    ["a closing tag with indentation", "<div>\n  <br>\n  </br>\n</div>", "<div>\n  <br>\n  \n</div>"],
    ["two closing tags", "<br></br><img></img>", "<br><img>"],
    ["an upper-case closing tag", "<BR></BR>", "<BR>"],
  ])("removes only the closing tag for %s", (_name, source, expected) => {
    expect(fixed(source)).toBe(expected);
  });
});

const PATH = "/p/a.html";
const DOC = 7;
const ctx: EditorDocContext = {
  doc: DOC,
  path: PATH,
  language: "html",
  uiMode: "HTML",
  readOnly: false,
  virtual: false,
};
const views: EditorView[] = [];

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 2000 });

function mount(doc: string, extra: Extension[] = [], context: EditorDocContext = ctx) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [htmlExtraClosingTagExtension(context), ...extra],
    }),
  });
  views.push(view);
  return view;
}

function close(view: EditorView) {
  views.splice(views.indexOf(view), 1);
  view.destroy();
}

const setInspections = (overrides: Record<string, unknown>) => {
  const inspections = { profile: "default", default: overrides, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
};

beforeEach(() => {
  useProject.setState({ project: null, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  setFileDiagnostics(PATH, HTML_EXTRA_CLOSING_TAG_PRODUCER, []);
  useProject.setState({ project: null, settings: null });
});

describe("the extra closing tag inspection in the editor", () => {
  it("publishes findings with the message, range, severity and code", async () => {
    mount("<div>\n  <br>\n  </br>\n</div>\n");
    await reported();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 2, col: 2 }, end: { line: 2, col: 7 } },
        severity: "warning",
        message: "Closing tag is redundant",
        source: "HTML",
        code: ID,
      },
    ]);
  });

  it("publishes one diagnostic per closing tag", async () => {
    mount("<br></br>\n<img></img>\n");
    await reported(2);
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 0, col: 4 }, end: { line: 0, col: 9 } }, code: ID },
      { range: { start: { line: 1, col: 5 }, end: { line: 1, col: 11 } }, code: ID },
    ]);
  });

  it("removes the closing tag from the quick fix and clears the warning", async () => {
    const source = "<div>\n  <br>\n  </br>\n</div>\n";
    const view = mount(source);
    await reported();
    const from = source.indexOf("</br>");
    const to = from + "</br>".length;
    view.dispatch({ selection: { anchor: from } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Remove extra closing tag"]);
    const fixes = contributedQuickFixes(view, from, to);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: `html.extraClosingTag:${from}:${to}`,
      label: "Remove extra closing tag",
      quickFix: true,
    });
    expect(contributedQuickFixes(view, 0, 3)).toEqual([]);
    view.dispatch({ selection: { anchor: 0 } });
    expect(contributedIntentions(view)).toEqual([]);
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("<div>\n  <br>\n  \n</div>\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("<br></br>");
    await reported();
    const [stale] = contributedQuickFixes(view, 4, 9);
    expect(stale).toMatchObject({ label: "Remove extra closing tag", quickFix: true });
    view.dispatch({ changes: { from: 0, to: 0, insert: "a" } });
    const edited = "a<br></br>";
    expect(view.state.doc.toString()).toBe(edited);
    expect(contributedQuickFixes(view, 4, 9)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe(edited);
    const from = edited.indexOf("</br>");
    await vi.waitFor(
      () =>
        expect(contributedQuickFixes(view, from, from + 5).map((f) => f.label)).toEqual(["Remove extra closing tag"]),
      { timeout: 2000 },
    );
    const [fresh] = contributedQuickFixes(view, from, from + 5);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe("a<br>");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("does not apply a fix after the profile turned the inspection off", async () => {
    const view = mount("<br></br>");
    await reported();
    const [fix] = contributedQuickFixes(view, 4, 9);
    setInspections({ [ID]: { enabled: false } });
    await fix!.run();
    expect(view.state.doc.toString()).toBe("<br></br>");
    expect(contributedQuickFixes(view, 4, 9)).toEqual([]);
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("<br></br>");
    await wait(50);
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 4, 9)).toEqual([]);
    setInspections({});
    await reported();
    expect(contributedQuickFixes(view, 4, 9)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
    expect(contributedQuickFixes(view, 4, 9)).toEqual([]);
  });

  it("reports in a read-only editor but offers no fix there", async () => {
    const view = mount("<br></br>", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 4, 9)).toEqual([]);
    view.dispatch({ selection: { anchor: 4 } });
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("updates diagnostics after an edit, once the debounce passes", async () => {
    const view = mount("<br></br>");
    await reported();
    view.dispatch({ changes: { from: 4, to: 9, insert: "" } });
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
    view.dispatch({ changes: { from: 4, to: 4, insert: "</br>" } });
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Closing tag is redundant", code: ID }]);
  });

  it("clears diagnostics and cancels pending runs when the editor is destroyed", async () => {
    const view = mount("<br></br>");
    await reported();
    view.dispatch({ changes: { from: 0, to: 0, insert: " " } });
    close(view);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await wait(400);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("fixes only the closing tag at the caret", async () => {
    const view = mount("<br></br>\n<img></img>");
    await reported(2);
    expect(contributedIntentions(view)).toEqual([]);
    view.dispatch({ selection: { anchor: 4 } });
    const intents = contributedIntentions(view);
    expect(intents).toHaveLength(1);
    await intents[0]!.run();
    expect(view.state.doc.toString()).toBe("<br>\n<img></img>");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1), { timeout: 2000 });
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 1, col: 5 }, end: { line: 1, col: 11 } }, code: ID },
    ]);
  });

  it("only applies to editable, non-virtual HTML documents", async () => {
    expect(htmlExtraClosingTagExtension(ctx)).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "xml" },
      { language: "vue" },
      { language: "svelte" },
      { language: "template" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(htmlExtraClosingTagExtension({ ...ctx, ...patch })).toEqual([]);
    mount("<br></br>", [], { ...ctx, language: "xml" });
    mount("<br></br>", [], { ...ctx, language: "vue" });
    await wait(50);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});
