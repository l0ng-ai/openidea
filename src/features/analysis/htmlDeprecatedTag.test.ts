import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { deprecatedTags, htmlDeprecatedTagExtension } from "./htmlDeprecatedTag";

const stateOf = (doc: string) => EditorState.create({ doc });
const names = (source: string) => deprecatedTags(stateOf(source).doc).map(({ from, to }) => source.slice(from, to));

/** `source` after the fix of its first obsolete tag, or null without one. */
function fixed(source: string): string | null {
  const state = stateOf(source);
  const fix = deprecatedTags(state.doc)[0]!.fix;
  return fix && state.update({ changes: fix.changes }).state.doc.toString();
}

describe("obsolete tags", () => {
  it("reports the name in the start tag, in source order and whatever its case", () => {
    expect(names("<CENTER><p><font color=red>a</font></p></CENTER><marquee>b</marquee>")).toEqual([
      "CENTER",
      "font",
      "marquee",
    ]);
  });

  it.each(["basefont", "bgsound", "frame", "keygen", "param", "spacer"])(
    "reports <%s>, which has no end tag",
    (name) => {
      expect(names(`<p>a</p><${name}><p>b</p>`)).toEqual([name]);
      expect(fixed(`<p>a</p><${name}><p>b</p>`)).toBeNull();
    },
  );

  it.each([
    ["current elements", "<b>a</b><i>b</i><s>c</s><u>d</u><small>e</small><ruby>f<rt>g</rt></ruby>"],
    ["custom elements and longer names", "<my-font></my-font><font-face></font-face><centered></centered>"],
    ["comments, scripts and text areas", "<!-- <font> --><script>'<font>'</script><textarea><font></textarea>"],
    ["SVG fonts", '<svg><font><font-face font-family="x"/></font></svg>'],
    ["end tags on their own", "</font></center>"],
  ])("leaves %s alone", (_name, source) => {
    expect(names(source)).toEqual([]);
  });

  it("reads a page with many comments quickly", () => {
    const comments = "<!-- <li>a</li> -->\n".repeat(200);
    expect(names(`${comments}<!DOCTYPE html>${comments}<tt>a</tt>`)).toEqual(["tt"]);
  });

  it("takes tags in a <title> or an <iframe> as text", () => {
    const source = "<title>The <font> tag</title><iframe><font></iframe><font>a</font>";
    expect(names(source)).toEqual(["font"]);
    expect(fixed(source)).toBe("<title>The <font> tag</title><iframe><font></iframe><span>a</span>");
  });

  it("goes on after SVG", () => {
    expect(names("<svg><font></font></svg><font>a</font>")).toEqual(["font"]);
  });

  it("doesn't look into elements whose content browsers take as text", () => {
    expect(names("<xmp><font>a</font></xmp><noframes><center>b</center></noframes><tt>c</tt>")).toEqual([
      "xmp",
      "noframes",
      "tt",
    ]);
  });

  it("leaves files of an older HTML alone", () => {
    const page = "<html><body><center>a</center></body></html>";
    expect(names(`<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">${page}`)).toEqual([]);
    expect(
      names(`<?xml version="1.0"?>\n<!-- x -->\n<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "x">${page}`),
    ).toEqual([]);
    expect(names(`<!DOCTYPE html>${page}`)).toEqual(["center"]);
    expect(names(`<!DOCTYPE html SYSTEM "about:legacy-compat">${page}`)).toEqual(["center"]);
  });
});

describe("the replacement", () => {
  it.each([
    ['<acronym title="x">a</acronym>', '<abbr title="x">a</abbr>'],
    ["<dir><li>a</dir>", "<ul><li>a</ul>"],
    ["<listing>a</listing>", "<pre>a</pre>"],
    ["<STRIKE class=x>a</STRIKE >", "<s class=x>a</s >"],
    ["<tt>a</tt>", "<code>a</code>"],
    ["<big>a</big>", '<span style="font-size: larger">a</span>'],
    ["<nobr>a</nobr>", '<span style="white-space: nowrap">a</span>'],
    ['<center><img src="a.png" width=50></center>', '<div style="text-align: center"><img src="a.png" width=50></div>'],
    ["<center>\n  <p>a</p>\n</center>", '<div style="text-align: center">\n  <p>a</p>\n</div>'],
    ["<tt>a<tt>b</tt></tt>", "<code>a<tt>b</tt></code>"],
  ])("%s becomes %s", (source, expected) => {
    expect(fixed(source)).toBe(expected);
  });

  it.each([
    ["<font>a</font>", "<span>a</span>"],
    ['<font color="red">a</font>', '<span style="color: red">a</span>'],
    ["<font color=ff0000 title=x>a</font>", '<span style="color: #ff0000" title=x>a</span>'],
    ["<font color='#fff'>a</font>", '<span style="color: #fff">a</span>'],
    [
      '<font\n  lang="en"\n  size="4"\n  face="Times New Roman, serif">a</font>',
      '<span style="font-size: large; font-family: Times New Roman, serif"\n  lang="en">a</span>',
    ],
    ["<font size=+1>a</font>", '<span style="font-size: large">a</span>'],
    ["<font size=-1>a</font>", '<span style="font-size: small">a</span>'],
    ['<font title=x color="red"lang=en>a</font>', '<span style="color: red" title=x lang=en>a</span>'],
    ['<font color="red">a<br><b>b</b></font>', '<span style="color: red">a<br><b>b</b></span>'],
    ["<font size=0>a</font>", '<span style="font-size: x-small">a</span>'],
    ["<font size=+9>a</font>", '<span style="font-size: xxx-large">a</span>'],
  ])("%s becomes %s", (source, expected) => {
    expect(fixed(source)).toBe(expected);
  });

  it("puts the style before the tag's own, which wins", () => {
    expect(fixed('<font color="red" style="color: blue">a</font>')).toBe(
      '<span style="color: red; color: blue">a</span>',
    );
    expect(fixed("<big style=''>a</big>")).toBe("<span style='font-size: larger'>a</span>");
  });

  it.each([
    ["a color that CSS doesn't have", "<font color=chucknorris>a</font>"],
    ["a color with fewer digits", "<font color=fff>a</font>"],
    ["a color a template fills in", '<font color="{{ c }}">a</font>'],
    ["an attribute without a value", "<font color>a</font>"],
    ["a font name that needs quotes", '<font face="8bit">a</font>'],
    ["quotes in the font name", `<font face="'Arial'">a</font>`],
    ["a size in other units", '<font size="12px">a</font>'],
    ["an attribute set by a framework", '<font :color="c">a</font>'],
    ["an Angular binding", '<font [style.color]="c">a</font>'],
    ["an attribute written twice", "<font color=red color=blue>a</font>"],
    ["a style without quotes", "<big style=color:red>a</big>"],
    ["a table in <center>", "<center><p><table></table></center>"],
    ["a width in <center>", '<center><div style="max-width: 5em">a</div></center>'],
    ["an inline size in <center>", '<center><div style="inline-size: 5em">a</div></center>'],
    ["a class in <center>, which may set a width", '<center><div class="box">a</div></center>'],
    ["a class, whose rules win over the attribute", '<font class="p" color="red">a</font>'],
    ["a <p> without an end tag, which only </font> ends", "<font color=red><p>a<p>b</font><p>c</p>"],
    ["a block, which a <span> in a <p> doesn't reach", "<p><font color=red>a<ul><li>b</li></ul></font></p>"],
    ["a bound class in <center>", '<center><div :class="box">a</div></center>'],
    ["an image shown as a block", '<center><img style="display: block" width=50></center>'],
    ["a <legend>", "<center><fieldset><legend>a</legend></fieldset></center>"],
    ["an object binding", '<font v-bind="attrs" color="red">a</font>'],
    ["attributes from PHP", '<font <?php echo $a ?> color="red">a</font>'],
    ["an id", '<center id="lead">a</center>'],
    ["a bound class", '<nobr :class="c">a</nobr>'],
    ["a Thymeleaf attribute", '<font data-th-color="${c}" color="red">a</font>'],
    ["Thymeleaf's th:attr", '<font th:attr="color=${c}">a</font>'],
    ["an AngularJS attribute", '<font ng-attr-color="{{c}}">a</font>'],
    ["an attribute in a Handlebars block", '<font {{#if a}}color="red"{{/if}}>a</font>'],
    ["attributes from a template", '<font <%= attrs %> color="red">a</font>'],
    ["attributes from Jinja", '<font {{ attrs }} color="red">a</font>'],
    ["an element with nothing to replace it", "<blink>a</blink>"],
    ["a tag that isn't closed", "<p><tt>a</p>"],
    ["a closing tag too many", "<tt>a</tt></tt>"],
    ["start tags in two branches", "{% if a %}<tt>{% else %}<tt class=b>{% endif %}x</tt>"],
  ])("isn't offered for %s", (_name, source) => {
    expect(fixed(source)).toBeNull();
  });

  it("is offered for the other tags of a file with one that isn't closed", () => {
    expect(deprecatedTags(stateOf("<tt>a<big>b</big>").doc).map(({ fix }) => !!fix)).toEqual([false, true]);
  });
});

describe("the editor plugin", () => {
  const PATH = "/p/index.html";
  const views: EditorView[] = [];
  const open = (doc: string, ctx: Partial<EditorDocContext> = {}, extra: Extension = []) => {
    const context = { doc: 1, path: PATH, language: "html", uiMode: "HTML", readOnly: false, ...ctx };
    const extensions = [htmlDeprecatedTagExtension(context), extra];
    const view = new EditorView({ state: EditorState.create({ doc, extensions }) });
    views.push(view);
    return view;
  };

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    vi.useRealTimers();
  });

  it("strikes the tag through, replaces it and clears the warning", async () => {
    const view = open("<p>a</p>\n<strike>b</strike>");
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        message: "Obsolete tag",
        deprecated: true,
        range: { start: { line: 1, col: 1 }, end: { line: 1, col: 7 } },
      },
    ]);
    expect(contributedIntentions(view)).toEqual([]);
    view.dispatch({ selection: { anchor: 12 } });
    expect(contributedQuickFixes(view, 12, 12)).toMatchObject([{ label: "Replace with 's'", quickFix: true }]);
    const [fix] = contributedIntentions(view);
    await fix!.run();
    expect(view.state.doc.toString()).toBe("<p>a</p>\n<s>b</s>");
    vi.advanceTimersByTime(1000);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("offers CSS for <center>, and does nothing once the text has changed", async () => {
    const view = open("<center>a</center>");
    const [fix] = contributedQuickFixes(view, 1, 1);
    expect(fix).toMatchObject({ label: "Replace with CSS" });
    view.dispatch({ changes: { from: 8, insert: "b" } });
    await fix!.run();
    expect(view.state.doc.toString()).toBe("<center>ba</center>");
  });

  it("clears the warnings on close", () => {
    open("<tt>a</tt>");
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    views.pop()!.destroy();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("offers no replacement in a locked editor", () => {
    const view = open("<tt>a</tt>", {}, EditorState.readOnly.of(true));
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(contributedQuickFixes(view, 1, 1)).toEqual([]);
  });

  it("leaves other languages, read-only, library and very long files alone", () => {
    const source = "<tt>a</tt>";
    open(source, { language: "vue" });
    open(source, { readOnly: true });
    open(source, { virtual: true });
    open(source, { doc: -1 });
    open(source + " ".repeat(200_000));
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});
