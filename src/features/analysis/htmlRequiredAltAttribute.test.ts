import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { useProject } from "@/platform/project";
import type { Settings } from "@/platform/ipc";
import {
  HTML_REQUIRED_ALT_ATTRIBUTE_INSPECTION as ID,
  HTML_REQUIRED_ALT_ATTRIBUTE_PRODUCER,
} from "@/platform/inspections";
import { htmlRequiredAltAttributeExtension, requiredAltAttributeFindings } from "./htmlRequiredAltAttribute";

const docOf = (source: string) => EditorState.create({ doc: source }).doc;

/** Each finding's tag name, in source order. */
const check = (source: string) =>
  requiredAltAttributeFindings(docOf(source)).map(({ from, to }) => source.slice(from, to));

function fixed(source: string): string {
  const findings = requiredAltAttributeFindings(docOf(source));
  let out = source;
  for (const { fix } of [...findings].sort((a, b) => b.fix.from - a.fix.from))
    out = out.slice(0, fix.from) + fix.insert + out.slice(fix.to);
  return out;
}

describe("required alt attribute", () => {
  it.each([
    ["an img", '<img src="x">', ["img"]],
    ["an area", '<area href="x">', ["area"]],
    ["an applet", '<applet code="X"></applet>', ["applet"]],
    ["a self-closing applet", "<applet/>", ["applet"]],
    ["an input of type image", '<input type="image">', ["input"]],
    ["an input with an unquoted type", "<input type=image>", ["input"]],
  ])("reports %s", (_name, source, expected) => {
    expect(check(source)).toEqual(expected);
  });

  it.each([
    ["img with a quoted alt", '<img alt="x">'],
    ["img with a boolean alt", "<img alt>"],
    ["img with an upper-case ALT", '<img ALT="x">'],
    ["area with a boolean alt", "<area alt>"],
    ["applet with a quoted alt", '<applet alt=""></applet>'],
    ["input of type text", '<input type="text">'],
    ["input with no type", "<input>"],
    ["input with a boolean type", "<input type>"],
    ["input with an empty type", '<input type="">'],
    ["input of type image with alt", '<input type="image" alt="x">'],
    ["input of type image with boolean alt", '<input type="image" alt>'],
    ["input whose type starts with image", '<input type="images">'],
    ["a custom element with a hyphen", '<my-img src="x">'],
    ["another custom element", "<my-input>"],
    ["a div", "<div></div>"],
    ["an incomplete tag", '<img src="x"'],
    ["a tag name only", "<img"],
    ["an HTML comment", '<!-- <img src="x"> -->'],
    ["script text", `<script>const s = '<img src="x">';</script>`],
    ["an attribute value", "<div title=\"<img src='x'>\"></div>"],
    ["textarea content", '<textarea><img src="x"></textarea>'],
  ])("leaves %s alone", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("matches tags, attributes and input types ignoring case", () => {
    expect(check('<IMG SRC="x">')).toEqual(["IMG"]);
    expect(check('<AREA HREF="x">')).toEqual(["AREA"]);
    expect(check("<APPLET></APPLET>")).toEqual(["APPLET"]);
    expect(check('<input TYPE="IMAGE">')).toEqual(["input"]);
    expect(check('<input type="Image">')).toEqual(["input"]);
    expect(check("<input TYPE=IMAGE>")).toEqual(["input"]);
  });

  it("reports the tag name and reaches the whole start tag", () => {
    const source = '<img src="x">';
    expect(requiredAltAttributeFindings(docOf(source))).toEqual([
      {
        from: 1,
        to: 4,
        tagFrom: 0,
        tagTo: 13,
        fix: { from: 12, to: 12, insert: ' alt=""' },
      },
    ]);
    expect(requiredAltAttributeFindings(docOf('<IMG src="x">'))).toEqual([
      {
        from: 1,
        to: 4,
        tagFrom: 0,
        tagTo: 13,
        fix: { from: 12, to: 12, insert: ' alt=""' },
      },
    ]);
  });

  it.each([
    ["a double-quoted tag", '<img src="x">', '<img src="x" alt="">'],
    ["a self-closing tag", '<img src="x"/>', '<img src="x" alt=""/>'],
    ["a bare tag", "<img>", '<img alt="">'],
    ["an area", '<area href="x">', '<area href="x" alt="">'],
    ["an applet open tag", '<applet code="X"></applet>', '<applet code="X" alt=""></applet>'],
    ["a self-closing applet", "<applet/>", '<applet alt=""/>'],
    ["an image input", '<input type="image">', '<input type="image" alt="">'],
    ["a single-quoted tag", "<img src='x'>", "<img src='x' alt=''>"],
    ["a single-quoted self-closing tag", "<img src='x'/>", "<img src='x' alt=''/>"],
    ["a single-quoted applet", "<applet code='X'></applet>", "<applet code='X' alt=''></applet>"],
    ["a boolean-only tag", "<img hidden>", '<img hidden alt="">'],
    ["an unquoted input", "<input type=image disabled>", '<input type=image disabled alt="">'],
    ["an upper-case single-quoted tag", "<IMG SRC='x'>", "<IMG SRC='x' alt=''>"],
    ["a tag with whitespace before the end", '<img src="x" />', '<img src="x" alt=""/>'],
    ["a tag with whitespace before the closing bracket", '<img src="x" >', '<img src="x" alt="">'],
    ["two tags", '<img src="x">\n<area href="y">', '<img src="x" alt="">\n<area href="y" alt="">'],
  ])("inserts the alt attribute into %s", (_name, source, expected) => {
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
      extensions: [htmlRequiredAltAttributeExtension(context), ...extra],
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
  setFileDiagnostics(PATH, HTML_REQUIRED_ALT_ATTRIBUTE_PRODUCER, []);
  useProject.setState({ project: null, settings: null });
});

describe("the required alt attribute inspection in the editor", () => {
  it("publishes findings with the message, range, severity and code", async () => {
    mount('<img src="x">\n<area href="y">');
    await reported(2);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 1 }, end: { line: 0, col: 4 } },
        severity: "warning",
        message: "Missing required 'alt' attribute",
        source: "HTML",
        code: ID,
      },
      {
        range: { start: { line: 1, col: 1 }, end: { line: 1, col: 5 } },
        severity: "warning",
        message: "Missing required 'alt' attribute",
        source: "HTML",
        code: ID,
      },
    ]);
  });

  it("inserts the empty alt attribute from the quick fix and clears the warning", async () => {
    const view = mount('<img src="x">\n<p></p>');
    await reported();
    view.dispatch({ selection: { anchor: 5 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Insert required attribute 'alt'"]);
    const fixes = contributedQuickFixes(view, 1, 4);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: "html.requiredAltAttribute:1:4",
      label: "Insert required attribute 'alt'",
      quickFix: true,
    });
    expect(contributedQuickFixes(view, 14, 21)).toEqual([]);
    view.dispatch({ selection: { anchor: 17 } });
    expect(contributedIntentions(view)).toEqual([]);
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe('<img src="x" alt="">\n<p></p>');
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount('<img src="x">');
    await wait(50);
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 1, 4)).toEqual([]);
    setInspections({});
    await reported();
    expect(contributedQuickFixes(view, 1, 4)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 1, 4)).toEqual([]);
  });

  it("updates diagnostics after an edit, once the debounce passes", async () => {
    const source = '<img src="x">';
    const fixedSource = '<img src="x" alt="">';
    const view = mount(source);
    await reported();
    view.dispatch({ changes: { from: 0, to: source.length, insert: fixedSource } });
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
    view.dispatch({ changes: { from: 0, to: fixedSource.length, insert: source } });
    await reported();
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount('<img src="x">');
    await reported();
    const [stale] = contributedQuickFixes(view, 1, 4);
    expect(stale).toMatchObject({ label: "Insert required attribute 'alt'", quickFix: true });
    view.dispatch({ changes: { from: 4, to: 4, insert: " hidden" } });
    const edited = '<img hidden src="x">';
    expect(view.state.doc.toString()).toBe(edited);
    expect(contributedQuickFixes(view, 1, 4)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe(edited);
    await vi.waitFor(
      () => expect(contributedQuickFixes(view, 1, 4).map((f) => f.label)).toEqual(["Insert required attribute 'alt'"]),
      { timeout: 2000 },
    );
    const [fresh] = contributedQuickFixes(view, 1, 4);
    await fresh!.run();
    expect(view.state.doc.toString()).toBe('<img hidden src="x" alt="">');
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("reports in a read-only editor but offers no fix there", async () => {
    const view = mount('<img src="x">', [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 1, 4)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("clears diagnostics and cancels pending runs when the editor is destroyed", async () => {
    const view = mount('<img src="x">');
    await reported();
    view.dispatch({ changes: { from: 4, to: 4, insert: " hidden" } });
    close(view);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await wait(400);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("fixes only the element at the caret", async () => {
    const view = mount('<img src="x">\n<area href="y">');
    await reported(2);
    view.dispatch({ selection: { anchor: 18 } });
    const intents = contributedIntentions(view);
    expect(intents).toHaveLength(1);
    await intents[0]!.run();
    expect(view.state.doc.toString()).toBe('<img src="x">\n<area href="y" alt="">');
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1), { timeout: 2000 });
  });

  it("only applies to editable, non-virtual HTML documents", async () => {
    expect(htmlRequiredAltAttributeExtension(ctx)).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "xml" },
      { language: "vue" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(htmlRequiredAltAttributeExtension({ ...ctx, ...patch })).toEqual([]);
    mount('<img src="x">', [], { ...ctx, language: "xml" });
    mount('<img src="x">', [], { ...ctx, language: "vue" });
    await wait(50);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});
