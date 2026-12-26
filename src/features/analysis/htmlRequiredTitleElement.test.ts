import { indentUnit } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { useProject } from "@/platform/project";
import type { Settings } from "@/platform/ipc";
import {
  HTML_REQUIRED_TITLE_ELEMENT_INSPECTION as ID,
  HTML_REQUIRED_TITLE_ELEMENT_PRODUCER,
} from "@/platform/inspections";
import { htmlRequiredTitleElementExtension, requiredTitleFindings } from "./htmlRequiredTitleElement";

const docOf = (source: string) => EditorState.create({ doc: source }).doc;

/** Each finding's tag name, in source order. */
const check = (source: string) => requiredTitleFindings(docOf(source)).map(({ from, to }) => source.slice(from, to));

function fixed(source: string, unit = "  "): string {
  const fixes = requiredTitleFindings(docOf(source), unit).flatMap((finding) => (finding.fix ? [finding.fix] : []));
  let out = source;
  for (const fix of [...fixes].sort((a, b) => b.from - a.from || b.to - a.to))
    out = out.slice(0, fix.from) + fix.insert + out.slice(fix.to);
  return out;
}

describe("required title element", () => {
  it.each([
    ["a head with no children", "<head></head>", ["head"]],
    ["a head with other elements", '<head><meta charset="utf-8"></head>', ["head"]],
    ["a head inside html", '<html><head><link rel="stylesheet"></head></html>', ["head"]],
    ["a head with attributes", '<head lang="en"></head>', ["head"]],
    ["a head with an attribute named title", '<head title="Page"></head>', ["head"]],
    ["a head with a comment", "<head><!-- note --></head>", ["head"]],
    ["a head whose comment shows a title", "<head><!-- <title>x</title> --></head>", ["head"]],
    ["an upper-case head", "<HEAD></HEAD>", ["HEAD"]],
    ["a mixed-case head", "<HeAd></hEaD>", ["HeAd"]],
    ["a self-closing head", "<head/>", ["head"]],
    ["a self-closing head with a space", "<head />", ["head"]],
    ["a self-closing head with attributes", '<head lang="en"/>', ["head"]],
    ["a self-closing upper-case head", "<HEAD/>", ["HEAD"]],
    ["an unclosed head", "<head>", ["head"]],
    ["a head at the end of an unclosed document", "<html><head><meta>", ["head"]],
    ["multiple heads", "<head></head><head><title>x</title></head><head></head>", ["head", "head"]],
  ])("reports %s", (_name, source, expected) => {
    expect(check(source)).toEqual(expected);
  });

  it.each([
    ["a head with a title", "<head><title>Page</title></head>"],
    ["a head with an empty title", "<head><title></title></head>"],
    ["a head with an upper-case title", "<HEAD><TITLE>Page</TITLE></HEAD>"],
    ["a head with a mixed-case title", "<head><TiTlE>Page</title></head>"],
    ["a head with other elements and a title", '<head><meta charset="utf-8"><title>Page</title><link></head>'],
    ["a custom element named like a head", "<my-head></my-head>"],
    ["a custom element with head as a prefix", "<head-x></head-x>"],
    ["a custom element with head as a suffix", "<x-head></x-head>"],
    ["a fragment without a head", "<div><title>Page</title></div>"],
    ["a title outside any head", "<title>Page</title>"],
    ["an empty document", ""],
    ["a plain body", "<html><body><p>Hi</p></body></html>"],
    ["a head in a comment", "<!-- <head></head> -->"],
    ["a head in script text", "<script>const s = '<head></head>';</script>"],
    ["a head in an attribute value", '<div title="<head></head>"></div>'],
    ["a closing head tag only", "</head>"],
  ])("leaves %s alone", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("does not count a title nested inside another element", () => {
    expect(check("<head><div><title>Page</title></div></head>")).toEqual(["head"]);
    expect(check("<head><span><title>Page</title></span></head>")).toEqual(["head"]);
    expect(check("<head><svg><title>Page</title></svg></head>")).toEqual(["head"]);
  });

  it("reports the tag name and the head element range", () => {
    expect(requiredTitleFindings(docOf("<head></head>"))).toEqual([
      {
        from: 1,
        to: 5,
        elementFrom: 0,
        elementTo: 13,
        fix: { from: 6, to: 6, insert: "<title></title>" },
      },
    ]);
    expect(requiredTitleFindings(docOf("<HEAD></HEAD>"))).toEqual([
      {
        from: 1,
        to: 5,
        elementFrom: 0,
        elementTo: 13,
        fix: { from: 6, to: 6, insert: "<title></title>" },
      },
    ]);
  });

  it.each([
    ["an inline head", "<head></head>", "<head><title></title></head>"],
    [
      "an inline head with content",
      '<head><meta charset="utf-8"></head>',
      '<head><meta charset="utf-8"><title></title></head>',
    ],
    ["an upper-case head", "<HEAD></HEAD>", "<HEAD><title></title></HEAD>"],
    ["a multi-line head", "<head>\n  <meta>\n</head>", "<head>\n  <meta>\n  <title></title>\n</head>"],
    ["an empty multi-line head", "<head>\n</head>", "<head>\n  <title></title>\n</head>"],
    ["an indented head", "  <head>\n    <meta>\n  </head>", "  <head>\n    <meta>\n    <title></title>\n  </head>"],
    ["a head with content on the open tag line", "<head><meta>\n</head>", "<head><meta>\n  <title></title>\n</head>"],
    ["a closing tag sharing a line with content", "<head>\n  <meta></head>", "<head>\n  <meta><title></title></head>"],
    ["a self-closing head", "<head/>", "<head><title></title></head>"],
    ["a self-closing head with a space", "<head />", "<head><title></title></head>"],
    ["a self-closing head with attributes", '<head lang="en" />', '<head lang="en"><title></title></head>'],
    ["two heads", "<head></head>\n<head/>", "<head><title></title></head>\n<head><title></title></head>"],
  ])("adds the title to %s", (_name, source, expected) => {
    expect(fixed(source)).toBe(expected);
  });

  it("uses the given indent unit", () => {
    const source = "<head>\n  <meta>\n</head>";
    expect(fixed(source, "    ")).toBe("<head>\n  <meta>\n    <title></title>\n</head>");
    expect(fixed(source, "\t")).toBe("<head>\n  <meta>\n\t<title></title>\n</head>");
  });

  it("offers no fix for a head without a closing tag", () => {
    expect(requiredTitleFindings(docOf("<head>"))[0]?.fix).toBeNull();
    expect(requiredTitleFindings(docOf("<head>\n  <meta>"))[0]?.fix).toBeNull();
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
      extensions: [htmlRequiredTitleElementExtension(context), ...extra],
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
  setFileDiagnostics(PATH, HTML_REQUIRED_TITLE_ELEMENT_PRODUCER, []);
  useProject.setState({ project: null, settings: null });
});

describe("the required title element inspection in the editor", () => {
  it("publishes findings with the message, range, severity and code", async () => {
    mount("<head></head>\n<head><title>x</title></head>");
    await reported();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 1 }, end: { line: 0, col: 5 } },
        severity: "warning",
        message: "Missing required 'title' element",
        source: "HTML",
        code: ID,
      },
    ]);
  });

  it("adds the title from the quick fix and clears the warning", async () => {
    const view = mount("<head></head>\n<p></p>");
    await reported();
    view.dispatch({ selection: { anchor: 2 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Add 'title'"]);
    view.dispatch({ selection: { anchor: 11 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Add 'title'"]);
    const fixes = contributedQuickFixes(view, 1, 5);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: "html.requiredTitleElement:1:5",
      label: "Add 'title'",
      quickFix: true,
    });
    expect(contributedQuickFixes(view, 14, 21)).toEqual([]);
    view.dispatch({ selection: { anchor: 17 } });
    expect(contributedIntentions(view)).toEqual([]);
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("<head><title></title></head>\n<p></p>");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("uses the editor's indent unit for a multi-line head", async () => {
    const view = mount("<head>\n  <meta>\n</head>", [indentUnit.of("    ")]);
    await reported();
    const [fix] = contributedQuickFixes(view, 1, 5);
    await fix!.run();
    expect(view.state.doc.toString()).toBe("<head>\n  <meta>\n    <title></title>\n</head>");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("<head></head>");
    await wait(50);
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 1, 5)).toEqual([]);
    setInspections({});
    await reported();
    expect(contributedQuickFixes(view, 1, 5)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 1, 5)).toEqual([]);
  });

  it("updates diagnostics after an edit, once the debounce passes", async () => {
    const source = "<head></head>";
    const fixedSource = "<head><title></title></head>";
    const view = mount(source);
    await reported();
    view.dispatch({ changes: { from: 0, to: source.length, insert: fixedSource } });
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
    view.dispatch({ changes: { from: 0, to: fixedSource.length, insert: source } });
    await reported();
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("<head></head>");
    await reported();
    const [stale] = contributedQuickFixes(view, 1, 5);
    expect(stale).toMatchObject({ label: "Add 'title'", quickFix: true });
    view.dispatch({ changes: { from: 5, to: 5, insert: ' lang="en"' } });
    const edited = '<head lang="en"></head>';
    expect(view.state.doc.toString()).toBe(edited);
    expect(contributedQuickFixes(view, 1, 5)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe(edited);
    await vi.waitFor(() => expect(contributedQuickFixes(view, 1, 5).map((f) => f.label)).toEqual(["Add 'title'"]), {
      timeout: 2000,
    });
    const [fresh] = contributedQuickFixes(view, 1, 5);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe('<head lang="en"><title></title></head>');
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("reports in a read-only editor but offers no fix there", async () => {
    const view = mount("<head></head>", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 1, 5)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("reports a head without a closing tag and offers no fix", async () => {
    const view = mount("<head>");
    await reported();
    expect(contributedQuickFixes(view, 1, 5)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("fixes only the head at the caret", async () => {
    const view = mount("<head></head>\n<head></head>");
    await reported(2);
    view.dispatch({ selection: { anchor: 20 } });
    const intents = contributedIntentions(view);
    expect(intents).toHaveLength(1);
    await intents[0]!.run();
    expect(view.state.doc.toString()).toBe("<head></head>\n<head><title></title></head>");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1), { timeout: 2000 });
  });

  it("clears diagnostics and cancels pending runs when the editor is destroyed", async () => {
    const view = mount("<head></head>");
    await reported();
    view.dispatch({ changes: { from: 5, to: 5, insert: " " } });
    close(view);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await wait(400);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("only applies to editable, non-virtual HTML documents", async () => {
    expect(htmlRequiredTitleElementExtension(ctx)).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "xml" },
      { language: "vue" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(htmlRequiredTitleElementExtension({ ...ctx, ...patch })).toEqual([]);
    mount("<head></head>", [], { ...ctx, language: "xml" });
    mount("<head></head>", [], { ...ctx, language: "vue" });
    await wait(50);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});
