import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import type { Settings } from "@/platform/ipc";
import {
  HTML_EMPTY_SELF_CLOSING_TAG_INSPECTION as ID,
  HTML_EMPTY_SELF_CLOSING_TAG_PRODUCER,
} from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { emptySelfClosingTagFindings, htmlEmptySelfClosingTagExtension } from "./htmlEmptySelfClosingTag";

const docOf = (source: string) => EditorState.create({ doc: source }).doc;

/** Each finding's start tag, in source order, as the editor's (line-ending-normalised) text has it. */
const check = (source: string) => {
  const doc = docOf(source);
  const text = doc.toString();
  return emptySelfClosingTagFindings(doc).map(({ from, to }) => text.slice(from, to));
};

/** The source with every finding's fix applied. */
function fixed(source: string): string {
  const doc = docOf(source);
  const findings = emptySelfClosingTagFindings(doc);
  let out = doc.toString();
  for (const { fix } of [...findings].sort((a, b) => b.fix.from - a.fix.from))
    out = out.slice(0, fix.from) + fix.insert + out.slice(fix.to);
  return out;
}

describe("empty self-closing tag findings", () => {
  it.each([
    ["a div", "<div/>", ["<div/>"]],
    ["a span", "<span/>", ["<span/>"]],
    ["an iframe", "<iframe/>", ["<iframe/>"]],
    ["a script", "<script/>", ["<script/>"]],
    ["a script with a source", '<script src="a.js"/>', ['<script src="a.js"/>']],
    ["a div with an attribute", '<div a="1"/>', ['<div a="1"/>']],
    ["an upper-case div", "<DIV/>", ["<DIV/>"]],
    ["a mixed-case span", "<SpAn/>", ["<SpAn/>"]],
    ["a tag with spaces before the end", '<div class="x" />', ['<div class="x" />']],
    ["a nested tag", "<div><span/>", ["<span/>"]],
    ["a tag after text", "a<div/>b", ["<div/>"]],
    ["two tags on one line", "<div/><span/>", ["<div/>", "<span/>"]],
    ["tags on two lines", "<div/>\n<span/>", ["<div/>", "<span/>"]],
    ["a multi-line tag", '<div\n  a="1"\n/>', ['<div\n  a="1"\n/>']],
  ])("reports %s", (_name, source, expected) => {
    expect(check(source)).toEqual(expected);
  });

  it.each([
    ["a void br", "<br/>"],
    ["a void img", "<img src=x/>"],
    ["a void input", "<input/>"],
    ["a void meta", '<meta charset="utf-8"/>'],
    ["a void link", '<link rel="stylesheet" href="a.css"/>'],
    ["a void hr", "<hr/>"],
    ["a void area", '<area href="x"/>'],
    ["a void base", "<base href=x/>"],
    ["a void col", "<col/>"],
    ["a void embed", "<embed/>"],
    ["a void param", "<param/>"],
    ["a void source", "<source/>"],
    ["a void track", "<track/>"],
    ["a void wbr", "<wbr/>"],
    ["a void basefont", "<basefont/>"],
    ["a void frame", "<frame/>"],
    ["a void isindex", "<isindex/>"],
    ["an upper-case void br", "<BR/>"],
    ["a custom element", "<x-foo/>"],
    ["another custom element", "<my-div/>"],
    ["a namespaced tag", "<a:b/>"],
    ["another namespaced tag", "<svg:rect/>"],
    ["a tag inside svg", "<svg><path/></svg>"],
    ["a group inside svg", "<svg><g/></svg>"],
    ["a div in foreignObject", "<svg><foreignObject><div/></foreignObject></svg>"],
    ["a tag inside math", "<math><mi/></math>"],
    ["an svg root", "<svg/>"],
    ["a math root", "<math/>"],
    ["a div inside an svg inside a div", "<div><svg><div/></svg></div>"],
    ["a tag with its closing tag", "<div/>text</div>"],
    ["a paragraph with its closing tag", "<p/>one</p>"],
    ["a normally closed div", "<div></div>"],
    ["a div with content", "<div>text</div>"],
    ["a tag with a space before the bracket", "<div >"],
    ["a tag with a slash in an unquoted value", "<a href=x/>"],
    ["an incomplete self-closing tag", "<div/"],
    ["an incomplete tag name", "<div"],
    ["an incomplete tag with a space", "<div /"],
    ["a tag in a comment", "<!-- <div/> -->"],
    ["a tag in an attribute value", '<div title="<div/>"></div>'],
    ["a tag in script text", '<script>const s = "<div/>";</script>'],
    ["a tag in textarea text", "<textarea><div/></textarea>"],
  ])("leaves %s alone", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("reports the start tag and the change expanding it", () => {
    const source = '<div a="1"/>';
    expect(emptySelfClosingTagFindings(docOf(source))).toEqual([
      { from: 0, to: 12, name: "div", fix: { from: 10, to: 12, insert: "></div>" } },
    ]);
  });

  it("reports findings in source order", () => {
    const source = "<div/>\n<span/>\n<script/>";
    expect(emptySelfClosingTagFindings(docOf(source)).map(({ from, to }) => source.slice(from, to))).toEqual([
      "<div/>",
      "<span/>",
      "<script/>",
    ]);
  });

  it.each([
    ["a bare div", "<div/>", "<div></div>"],
    ["a span inside a div", "<div>\n  <span/>", "<div>\n  <span></span>"],
    ["a div with a double-quoted attribute", '<div a="1"/>', '<div a="1"></div>'],
    ["a div with a single-quoted attribute", "<div a='1'/>", "<div a='1'></div>"],
    ["a div with a space before the end", '<div class="x" />', '<div class="x"></div>'],
    ["a script with a source", '<script src="a.js"/>', '<script src="a.js"></script>'],
    ["an upper-case div", "<DIV/>", "<DIV></DIV>"],
    ["a multi-line tag", '<div\n  a="1"\n/>', '<div\n  a="1"\n></div>'],
    ["two tags", "<div/><span/>", "<div></div><span></span>"],
  ])("expands %s", (_name, source, expected) => {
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
      extensions: [htmlEmptySelfClosingTagExtension(context), ...extra],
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
  setFileDiagnostics(PATH, HTML_EMPTY_SELF_CLOSING_TAG_PRODUCER, []);
  useProject.setState({ project: null, settings: null });
});

describe("the empty tag inspection in the editor", () => {
  it("publishes findings with the message, range, severity and code", async () => {
    mount("<div>\n  <span/>\n");
    await reported();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 1, col: 2 }, end: { line: 1, col: 9 } },
        severity: "warning",
        message: "Empty tag doesn't work in some browsers",
        source: "HTML",
        code: ID,
      },
    ]);
  });

  it("publishes one diagnostic per self-closing tag", async () => {
    mount("<div/>\n<span/>\n");
    await reported(2);
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 0, col: 0 }, end: { line: 0, col: 6 } }, code: ID },
      { range: { start: { line: 1, col: 0 }, end: { line: 1, col: 7 } }, code: ID },
    ]);
  });

  it("expands the tag from the quick fix and clears the warning", async () => {
    const source = '<div a="1"/>';
    const view = mount(source);
    await reported();
    const fixes = contributedQuickFixes(view, 0, source.length);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: `html.emptySelfClosingTag:0:${source.length}`,
      label: "Expand tag",
      quickFix: true,
    });
    expect(contributedQuickFixes(view, 13, 13)).toEqual([]);
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe('<div a="1"></div>');
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("offers the quick fix when the selection only overlaps the tag", async () => {
    const view = mount("a<div/>b");
    await reported();
    expect(contributedQuickFixes(view, 2, 2)).toHaveLength(1);
    expect(contributedQuickFixes(view, 0, 1)).toHaveLength(1);
    expect(contributedQuickFixes(view, 0, 0)).toEqual([]);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("<div/>");
    await reported();
    const [stale] = contributedQuickFixes(view, 0, 6);
    expect(stale).toMatchObject({ label: "Expand tag", quickFix: true });
    view.dispatch({ changes: { from: 0, to: 0, insert: "a" } });
    const edited = "a<div/>";
    expect(view.state.doc.toString()).toBe(edited);
    expect(contributedQuickFixes(view, 0, 6)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe(edited);
    await vi.waitFor(() => expect(contributedQuickFixes(view, 1, 7).map((f) => f.label)).toEqual(["Expand tag"]), {
      timeout: 2000,
    });
    const [fresh] = contributedQuickFixes(view, 1, 7);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe("a<div></div>");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("does not apply a fix after the profile turned the inspection off", async () => {
    const view = mount("<div/>");
    await reported();
    const [fix] = contributedQuickFixes(view, 0, 6);
    setInspections({ [ID]: { enabled: false } });
    await fix!.run();
    expect(view.state.doc.toString()).toBe("<div/>");
    expect(contributedQuickFixes(view, 0, 6)).toEqual([]);
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("<div/>");
    await wait(50);
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 0, 6)).toEqual([]);
    setInspections({});
    await reported();
    expect(contributedQuickFixes(view, 0, 6)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
    expect(contributedQuickFixes(view, 0, 6)).toEqual([]);
  });

  it("reports in a read-only editor but offers no fix there", async () => {
    const view = mount("<div/>", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 0, 6)).toEqual([]);
  });

  it("updates diagnostics after an edit, once the debounce passes", async () => {
    const view = mount("<div/>");
    await reported();
    view.dispatch({ changes: { from: 0, to: 6, insert: "<div></div>" } });
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
    view.dispatch({ changes: { from: 0, to: 11, insert: "<div/>" } });
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Empty tag doesn't work in some browsers", code: ID }]);
  });

  it("clears diagnostics and cancels pending runs when the editor is destroyed", async () => {
    const view = mount("<div/>");
    await reported();
    view.dispatch({ changes: { from: 0, to: 0, insert: " " } });
    close(view);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await wait(400);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("fixes only the tag at the selection", async () => {
    const view = mount("<div/>\n<span/>");
    await reported(2);
    expect(contributedQuickFixes(view, 6, 6)).toHaveLength(1);
    const [fix] = contributedQuickFixes(view, 0, 6);
    await fix!.run();
    expect(view.state.doc.toString()).toBe("<div></div>\n<span/>");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1), { timeout: 2000 });
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 1, col: 0 }, end: { line: 1, col: 7 } }, code: ID },
    ]);
  });

  it("only applies to editable, non-virtual HTML documents", async () => {
    expect(htmlEmptySelfClosingTagExtension(ctx)).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "xml" },
      { language: "vue" },
      { language: "svelte" },
      { language: "template" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(htmlEmptySelfClosingTagExtension({ ...ctx, ...patch })).toEqual([]);
    mount("<div/>", [], { ...ctx, language: "xml" });
    mount("<div/>", [], { ...ctx, language: "vue" });
    await wait(50);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});
