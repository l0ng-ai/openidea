import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { undo, history } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { documentType, parseXml } from "./dtd";
import { activate } from "./index";

const notify = vi.hoisted(() => vi.fn());
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify }),
}));

describe("documentType", () => {
  const dtd = (source: string) => documentType(parseXml(source)!, "  ", "\n");
  /** The declared content of `<r>`. */
  const model = (source: string) => /<!ELEMENT r (.*)>/.exec(dtd(source))![1];

  it("declares every element and attribute once, in document order", () => {
    expect(
      dtd(`<notes lang="en"><note id="1" done="no"><to>Ann</to></note><note id="2"><to>Bob</to><cc/></note></notes>`),
    ).toBe(`<!DOCTYPE notes [
  <!ELEMENT notes (note+)>
  <!ATTLIST notes lang CDATA #REQUIRED>
  <!ELEMENT note (to, cc?)>
  <!ATTLIST note
    id CDATA #REQUIRED
    done CDATA #IMPLIED>
  <!ELEMENT to (#PCDATA)>
  <!ELEMENT cc EMPTY>
]>`);
  });

  it.each([
    ["one of each", "<r><a/><b/></r>", "(a, b)"],
    ["a repeated child", "<r><a/><a/><b/></r>", "(a+, b)"],
    ["a child some elements lack", "<x><r><a/><b/></r><r><b/></r></x>", "(a?, b)"],
    ["a repeated child some elements lack", "<x><r><a/><a/></r><r/></x>", "(a*)"],
    [
      "an order known only from several elements",
      "<x><r><a/><c/></r><r><b/><c/></r><r><a/><b/></r></x>",
      "(a?, b?, c?)",
    ],
    ["a child first seen after its followers", "<x><r><c/></r><r><b/><c/></r></x>", "(b?, c)"],
    ["children in both orders", "<x><r><a/><b/></r><r><b/><a/></r></x>", "(a | b)*"],
    ["a child that comes back", "<r><a/><b/><a/></r>", "(a | b)*"],
    ["text between children", "<r>x<a/>y<b/></r>", "(#PCDATA | a | b)*"],
    ["white space and comments between children", "<r>\n  <a/>\n  <!-- x -->\n</r>", "(a)"],
    ["CDATA between children, even a blank one", "<r><a/><![CDATA[ ]]></r>", "(#PCDATA | a)*"],
    ["an element with nothing in it", "<r></r>", "EMPTY"],
    ["only a comment", "<r><!-- x --></r>", "(#PCDATA)"],
    ["only white space", "<r> </r>", "(#PCDATA)"],
    ["elements nested in themselves", "<r><r/></r>", "(r?)"],
    ["names of object members", "<r><constructor/><toString/></r>", "(constructor, toString)"],
  ])("describes %s", (_, source, expected) => expect(model(source)).toBe(expected));

  it("looks into an XHTML template", () => {
    expect(dtd(`<div xmlns="http://www.w3.org/1999/xhtml"><template><p>x</p></template></div>`)).toBe(`<!DOCTYPE div [
  <!ELEMENT div (template)>
  <!ATTLIST div xmlns CDATA #REQUIRED>
  <!ELEMENT template (p)>
  <!ELEMENT p (#PCDATA)>
]>`);
  });

  it("keeps prefixes, declares namespaces, and gives xml:space and xml:id their types", () => {
    expect(dtd(`<p:r xmlns:p="urn:p" p:a="1" xml:space="preserve" xml:id="i"/>`)).toBe(`<!DOCTYPE p:r [
  <!ELEMENT p:r EMPTY>
  <!ATTLIST p:r
    xmlns:p CDATA #REQUIRED
    p:a CDATA #REQUIRED
    xml:space (default | preserve) #REQUIRED
    xml:id ID #REQUIRED>
]>`);
  });
});

describe("Generate DTD from XML File", () => {
  let dispose: () => void;
  let view: EditorView;
  const views: EditorView[] = [];
  beforeEach(() => {
    dispose = activate();
    setContext("textEditorActive", true);
    setContext("editorLangId", "xml");
  });
  afterEach(() => {
    dispose();
    views.splice(0).forEach((v) => v.destroy());
    notify.mockReset();
    _setActiveEditor(null);
    setContext("textEditorActive", false);
    setContext("editorLangId", null);
    setContext("editorReadOnly", false);
  });

  async function generate(doc: string, lineSeparator?: string) {
    const extensions = [history(), ...(lineSeparator ? [EditorState.lineSeparator.of(lineSeparator)] : [])];
    view = new EditorView({ state: EditorState.create({ doc, extensions }) });
    views.push(view);
    _setActiveEditor({ view, ctx: { path: "/p/a.xml" } } as TextEditorHandle);
    await executeAction("xml.generateDtd");
    return view.state.sliceDoc();
  }
  const DTD = "<!DOCTYPE r [\n  <!ELEMENT r EMPTY>\n]>";

  it("puts the DTD above the first line, and undoes it in one step", async () => {
    expect(await generate("<!-- c -->\n<r/>\n")).toBe(`${DTD}\n<!-- c -->\n<r/>\n`);
    expect(view.state.selection.main.head).toBe(0);
    undo(view);
    expect(view.state.sliceDoc()).toBe("<!-- c -->\n<r/>\n");
  });

  it.each([
    ["on its own line", `<?xml version="1.0"?>\n<r/>`, `<?xml version="1.0"?>\n${DTD}\n<r/>`],
    ["on the root's line", `<?xml version="1.0"?><r/>`, `<?xml version="1.0"?>\n${DTD}\n<r/>`],
    [
      "over two lines",
      `<?xml version="1.0"\n encoding="UTF-8"?>\n<r/>`,
      `<?xml version="1.0"\n encoding="UTF-8"?>\n${DTD}\n<r/>`,
    ],
    [
      "that is another instruction",
      `<?xml-stylesheet href="a.xsl"?>\n<r/>`,
      `${DTD}\n<?xml-stylesheet href="a.xsl"?>\n<r/>`,
    ],
  ])("keeps an XML declaration first: %s", async (_, source, expected) => {
    expect(await generate(source)).toBe(expected);
    expect(view.state.doc.lineAt(view.state.selection.main.head).text).toBe("<!DOCTYPE r [");
  });

  it("keeps CRLF line ends", async () => {
    const source = `<?xml version="1.0"\r\n encoding="UTF-8"?>\r\n<r/>`;
    expect(await generate(source, "\r\n")).toBe(source.replace("<r/>", `${DTD.replaceAll("\n", "\r\n")}\r\n<r/>`));
  });

  it.each([
    ["has a DOCTYPE", "<!DOCTYPE r><r/>", "The file already has a DOCTYPE."],
    ["is not closed", "<r><a></r>", "The file is not well-formed XML. Fix its errors first."],
    ["uses an undeclared entity", "<r>&nbsp;</r>", "The file is not well-formed XML. Fix its errors first."],
    ["is empty", "", "The file is not well-formed XML. Fix its errors first."],
  ])("leaves a file alone that %s", async (_, source, body) => {
    expect(await generate(source)).toBe(source);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ body }));
  });

  it("is not available in other languages and read-only files", async () => {
    setContext("editorLangId", "html");
    expect(await generate("<r/>")).toBe("<r/>");
    setContext("editorLangId", "xml");
    setContext("editorReadOnly", true);
    expect(await generate("<r/>")).toBe("<r/>");
  });
});
