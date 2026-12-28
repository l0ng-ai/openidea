import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { XML_EMPTY_TAG_BODY_INSPECTION as ID, XML_EMPTY_TAG_BODY_PRODUCER } from "@/platform/inspections";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { xmlEmptyTagBodyExtension, xmlEmptyTagBodyFindings } from "./xmlEmptyTagBody";

const xml = await languages.find((mode) => mode.name === "XML")!.load();

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [xml] }));

/** Each finding as the source text it covers, in source order. */
function found(source: string): string[] {
  return xmlEmptyTagBodyFindings(stateOf(source)).map(({ from, to }) => source.slice(from, to));
}

/** The source with every finding's fix applied. */
function fixed(source: string): string {
  const findings = xmlEmptyTagBodyFindings(stateOf(source));
  let out = source;
  for (const { fix } of [...findings].sort((a, b) => b.fix.from - a.fix.from))
    out = out.slice(0, fix.from) + fix.insert + out.slice(fix.to);
  return out;
}

describe("empty XML elements", () => {
  it.each([
    ["an empty element", "<a></a>", ["<a></a>"]],
    ["a nested empty element", "<a><b></b></a>", ["<b></b>"]],
    ["sibling empty elements", "<r><a></a><b></b></r>", ["<a></a>", "<b></b>"]],
    ["an empty element with a quoted attribute", '<a x="1"></a>', ['<a x="1"></a>']],
    ["a quoted attribute containing an angle bracket", '<a x="1 > 0"></a>', ['<a x="1 > 0"></a>']],
    ["an empty element with an unquoted attribute", "<a b=1></a>", ["<a b=1></a>"]],
    ["an unquoted attribute followed by a space", "<a b=1 ></a>", ["<a b=1 ></a>"]],
    ["an XML declaration before an empty root", '<?xml version="1.0"?><root></root>', ["<root></root>"]],
  ])("reports %s", (_name, source, expected) => {
    expect(found(source)).toEqual(expected);
  });

  it.each([
    ["whitespace", "<a> </a>"],
    ["a line break", "<a>\n</a>"],
    ["a comment", "<a><!-- x --></a>"],
    ["text", "<a>text</a>"],
    ["a child element", "<a><b/></a>"],
    ["a self-closing element", "<a/>"],
    ["a self-closing element with a space", "<a />"],
    ["a self-closing element with an unquoted attribute", "<a b=1/>"],
    ["a self-closing element with a spaced unquoted attribute", "<a b=1 />"],
    ["an incomplete opening tag", "<a>"],
    ["an incomplete closing tag", "<a></a"],
    ["a mismatched closing tag", "<a></b>"],
    ["a closing tag in another case", "<a></A>"],
    ["an empty element inside a comment", "<!-- <a></a> -->"],
    ["an empty element inside CDATA", "<root><![CDATA[<a></a>]]></root>"],
  ])("leaves %s alone", (_name, source) => {
    expect(found(source)).toEqual([]);
  });

  it("reports the whole element and the change collapsing it", () => {
    expect(xmlEmptyTagBodyFindings(stateOf("<a></a>"))).toEqual([
      { from: 0, to: 7, fix: { from: 2, to: 7, insert: "/>" } },
    ]);
    expect(xmlEmptyTagBodyFindings(stateOf("<a b=1></a>"))).toEqual([
      { from: 0, to: 11, fix: { from: 6, to: 11, insert: " />" } },
    ]);
    expect(xmlEmptyTagBodyFindings(stateOf("<a b=1 ></a>"))).toEqual([
      { from: 0, to: 12, fix: { from: 7, to: 12, insert: "/>" } },
    ]);
  });

  it.each([
    ["an empty element", "<a></a>", "<a/>"],
    ["a quoted attribute", '<a x="1"></a>', '<a x="1"/>'],
    ["a space before the end", '<a x="1" ></a>', '<a x="1" />'],
    ["an unquoted attribute", "<a b=1></a>", "<a b=1 />"],
    ["an unquoted attribute and a space", "<a b=1 ></a>", "<a b=1 />"],
    ["nested empty elements", '<r><a></a><b x="1"></b></r>', '<r><a/><b x="1"/></r>'],
  ])("collapses %s", (_name, source, expected) => {
    expect(fixed(source)).toBe(expected);
  });
});

const PATH = "/p/a.xml";
const DOC = 7;
const ctx: EditorDocContext = {
  doc: DOC,
  path: PATH,
  language: "xml",
  uiMode: "XML",
  readOnly: false,
  virtual: false,
};
const views: EditorView[] = [];

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 2000 });

function mount(doc: string, extra: Extension[] = [], context: EditorDocContext = ctx) {
  const view = new EditorView({
    state: completedSyntaxState(
      EditorState.create({ doc, extensions: [xml, xmlEmptyTagBodyExtension(context), ...extra] }),
    ),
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
  setFileDiagnostics(PATH, XML_EMPTY_TAG_BODY_PRODUCER, []);
  useProject.setState({ project: null, settings: null });
});

describe("the empty element content inspection in the editor", () => {
  it("publishes findings with the message, range, severity and code", async () => {
    const view = mount('<a></a>\n<b x="1"></b>');
    await reported(2);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 7 } },
        severity: "warning",
        message: "XML tag has empty body",
        source: "XML",
        code: ID,
      },
      {
        range: { start: { line: 1, col: 0 }, end: { line: 1, col: 13 } },
        severity: "warning",
        message: "XML tag has empty body",
        source: "XML",
        code: ID,
      },
    ]);
    expect(contributedQuickFixes(view, 0, 7).map((f) => f.id)).toEqual(["xml.emptyTagBody:0:7"]);
    expect(contributedQuickFixes(view, 8, 21).map((f) => f.id)).toEqual(["xml.emptyTagBody:8:21"]);
  });

  it.each([
    ["an empty element", "<a></a>", "<a/>"],
    ["an empty element with an unquoted attribute", "<a b=1></a>", "<a b=1 />"],
  ])("collapses %s from the quick fix and clears the warning", async (_name, source, expected) => {
    const view = mount(source);
    await reported();
    const fixes = contributedQuickFixes(view, 0, source.length);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: `xml.emptyTagBody:0:${source.length}`,
      label: "Collapse empty tag",
      quickFix: true,
    });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe(expected);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("<a></a>");
    await wait(50);
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 0, 7)).toEqual([]);
    setInspections({});
    await reported();
    expect(contributedQuickFixes(view, 0, 7)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
    expect(contributedQuickFixes(view, 0, 7)).toEqual([]);
  });

  it("updates diagnostics after an edit, once the debounce passes", async () => {
    const view = mount("<a></a>");
    await reported();
    view.dispatch({ changes: { from: 0, to: 7, insert: "<a>text</a>" } });
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
    view.dispatch({ changes: { from: 0, to: 11, insert: "<a></a>" } });
    await reported();
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("<a></a>");
    await reported();
    const [stale] = contributedQuickFixes(view, 0, 7);
    expect(stale).toMatchObject({ label: "Collapse empty tag", quickFix: true });
    view.dispatch({ changes: { from: 7, to: 7, insert: "<!-- changed -->" } });
    const edited = "<a></a><!-- changed -->";
    expect(view.state.doc.toString()).toBe(edited);
    expect(contributedQuickFixes(view, 0, 7)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe(edited);
    await vi.waitFor(
      () => expect(contributedQuickFixes(view, 0, 7).map((f) => f.label)).toEqual(["Collapse empty tag"]),
      { timeout: 2000 },
    );
    const [fresh] = contributedQuickFixes(view, 0, 7);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe("<a/><!-- changed -->");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("reports in a read-only editor but offers no fix there", async () => {
    const view = mount("<a></a>", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 0, 7)).toEqual([]);
  });

  it("clears diagnostics and cancels pending runs when the editor is destroyed", async () => {
    const view = mount("<a></a>");
    await reported();
    view.dispatch({ changes: { from: 0, to: 7, insert: "<a>text</a>" } });
    close(view);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await wait(400);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("installs for editable, non-virtual XML documents only", () => {
    const context = (patch: Partial<EditorDocContext> = {}): EditorDocContext => ({ ...ctx, ...patch });
    expect(xmlEmptyTagBodyExtension(context())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "html" },
      { language: "yaml" },
      { language: "axaml" },
      { language: "uxml" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(xmlEmptyTagBodyExtension(context(patch))).toEqual([]);
  });

  it("ignores HTML and YAML editors", async () => {
    mount("<a></a>", [], { ...ctx, language: "html", uiMode: "HTML" });
    mount("<a></a>", [], { ...ctx, language: "yaml", uiMode: "YAML" });
    await wait(50);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});
