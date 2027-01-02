import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { _addEditor, _removeEditor, _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { chooseSavePath } from "@/platform/choosePath";
import { commands } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { openExportedFile, writeExportedFile } from "@/workbench/exportedFile";
import { canExportMarkdown } from "./canExport";
import { exportMarkdown, markdownPage } from "./exportHtml";
import { renderMermaidSvg } from "./mermaid";

vi.mock("@/platform/choosePath", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/choosePath")>()),
  chooseSavePath: vi.fn(),
}));
vi.mock("@/workbench/exportedFile", () => ({ writeExportedFile: vi.fn(), openExportedFile: vi.fn() }));
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: vi.fn(() => ({ notify: vi.fn() })),
}));
vi.mock("./mermaid", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mermaid")>()),
  renderMermaidSvg: vi.fn(),
}));

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const FILE = "/p/docs/guide.md";
const PAGE = "/p/docs/guide.html";

const readImage = (path: string) =>
  Promise.resolve(
    path.includes("missing")
      ? { status: "error" as const, error: { kind: "notFound" as const, message: "no such file" } }
      : { status: "ok" as const, data: PNG },
  );
const read = vi.fn(readImage);

async function exported(text: string, { page = PAGE, breaks = false, file = FILE } = {}) {
  const { html, missing } = await markdownPage(text, file, page, breaks);
  const doc = new DOMParser().parseFromString(html, "text/html");
  const attribute = (selector: string, name: string) =>
    [...doc.querySelectorAll(selector)].map((el) => el.getAttribute(name));
  return { html, missing, doc, main: doc.querySelector("main")!, attribute };
}

let editor: TextEditorHandle | undefined;
function open(path: string, text = "# Guide\n", virtual = false) {
  const view = new EditorView({ doc: text, parent: document.body });
  editor = {
    view,
    tabId: "t",
    ctx: { doc: 1, path, language: "markdown", uiMode: null, readOnly: false, ...(virtual && { virtual }) },
  } as TextEditorHandle;
  _addEditor(editor);
  _setActiveEditor(editor);
  return view;
}

beforeEach(() => {
  read.mockReset().mockImplementation(readImage);
  vi.spyOn(commands, "fsReadImage").mockImplementation(read as never);
});
afterEach(() => {
  if (editor) {
    _removeEditor(editor);
    editor.view.destroy();
    editor = undefined;
  }
  _setActiveEditor(null);
  vi.restoreAllMocks();
});

describe("the exported page", () => {
  it("has the rendered text, the file's name as its title and nothing of the preview", async () => {
    const { doc, main, html } = await exported("# A <b>& B\n\n- one\n  - two\n\n| a |\n| - |\n| 1 |\n", {
      file: "/p/docs/R&D.md",
    });
    expect(doc.title).toBe("R&D.md");
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(main.querySelector("h1")!.textContent).toBe("A & B");
    expect(main.querySelectorAll("li li")).toHaveLength(1);
    expect(main.querySelector("td")!.textContent).toBe("1");
    expect(main.innerHTML).not.toMatch(/data-(?:line|end-line|markdown)/);
  });

  it("keeps a block that scrolls around a balanced table", async () => {
    const long = "a verbose explanation that wraps over several lines in any page ".repeat(4);
    const { doc } = await exported(`| Name | Notes |\n| --- | --- |\n| a | ${long} |\n`);
    expect(doc.querySelector("[data-table-scroll] > table[data-col-balanced] col[data-md-auto-col]")).not.toBeNull();
  });

  it("runs no script of the file", async () => {
    const { main } = await exported(
      '<script>alert(1)</script>\n\n<img src="a.png" onerror="alert(1)">\n\n[x](javascript:alert(1))\n\n<style>p{}</style>',
    );
    expect(main.querySelector("script, style, [onerror]")).toBeNull();
    expect(main.innerHTML).not.toContain("javascript:");
  });

  it("keeps line breaks only when the preview does", async () => {
    expect((await exported("a\nb")).main.querySelector("br")).toBeNull();
    expect((await exported("a\nb", { breaks: true })).main.querySelector("br")).not.toBeNull();
  });

  it("embeds local images, keeps the address of remote ones and reports those it cannot read", async () => {
    const { attribute, missing } = await exported(
      `![](img/a%20b.png) ![](/abs/c.png) ![](${PNG}) ![](https://example.com/d.svg) ![](//example.com/e.png) ![](img/missing.png) <img src="img/missing.png" width="20">`,
    );
    expect(attribute("img", "src")).toEqual([
      PNG,
      PNG,
      PNG,
      "https://example.com/d.svg",
      "https://example.com/e.png",
      "img/missing.png",
      "img/missing.png",
    ]);
    expect(read.mock.calls.map(([path]) => path)).toEqual(
      expect.arrayContaining(["/p/docs/img/a b.png", "/abs/c.png", "/p/docs/img/missing.png"]),
    );
    expect(missing).toEqual(["img/missing.png"]);
    expect(attribute("img[width]", "width")).toEqual(["20"]);
  });

  it("links audio and video and embeds the poster", async () => {
    const { attribute, main } = await exported('<video src="clip.mp4" poster="p.png"></video>\n\n<audio src="s.mp3">', {
      page: "/p/out/guide.html",
    });
    expect(attribute("video", "src")).toEqual(["../docs/clip.mp4"]);
    expect(attribute("video", "poster")).toEqual([PNG]);
    expect(attribute("audio", "src")).toEqual(["../docs/s.mp3"]);
    expect(main.querySelectorAll("[controls]")).toHaveLength(2);
  });

  const LINKS =
    "[a](other.md#part) [b](../a%20b.txt) [c](https://example.com/x?y#z) [d](mailto:a@example.com) [e](img/missing.png)";
  it.each([
    ["beside the file", PAGE, ["other.md#part", "../a%20b.txt"]],
    ["in another folder", "/p/out/deep/guide.html", ["../../docs/other.md#part", "../../a%20b.txt"]],
  ])("leads links to the same files from a page %s", async (_, page, local) => {
    const { attribute } = await exported(LINKS, { page });
    expect(attribute("a", "href").slice(0, 4)).toEqual([...local, "https://example.com/x?y#z", "mailto:a@example.com"]);
  });

  it("names a file on another drive in full", async () => {
    const { attribute } = await exported("[a](b%20c.md#x)", { file: "C:/docs/guide.md", page: "D:/out/guide.html" });
    expect(attribute("a", "href")).toEqual(["file:///C:/docs/b%20c.md#x"]);
  });

  it.each([
    ["beside the file", "//server/share/docs/guide.html", ["other.md", "../img/b.md#x"]],
    ["in another folder", "//server/share/out/guide.html", ["../docs/other.md", "../img/b.md#x"]],
    ["on a local drive", "C:/out/guide.html", ["file://server/share/docs/other.md", "file://server/share/img/b.md#x"]],
  ])("finds the files of a network share from a page %s", async (_, page, hrefs) => {
    const { attribute } = await exported(`[a](other.md) [b](../img/b.md#x) ![](${page.length}.png)`, {
      file: "//?/UNC/server/share/docs/guide.md",
      page,
    });
    expect(attribute("a", "href")).toEqual(hrefs);
    expect(read).toHaveBeenCalledWith(`//server/share/docs/${page.length}.png`);
  });

  it("takes a share or a drive written in another case as the same one", async () => {
    for (const [file, page] of [
      ["//?/UNC/NAS/Work/docs/guide.md", "//nas/work/out/guide.html"],
      ["C:/docs/guide.md", "c:/out/guide.html"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- two cases of one test
      expect((await exported("[a](b.md)", { file, page })).attribute("a", "href")).toEqual(["../docs/b.md"]);
    }
  });

  it("keeps the query of a link to a file in another folder", async () => {
    const { attribute } = await exported("[a](r.html?tab=2#t) [b](r.html?x)", { page: "/p/out/guide.html" });
    expect(attribute("a", "href")).toEqual(["../docs/r.html?tab=2#t", "../docs/r.html?x"]);
  });

  it.each([PAGE, "/p/out/guide.html", "C:/out/guide.html"])("names no network share in %s", async (page) => {
    const { html, attribute } = await exported(
      '[a](//example.com/a) <a href="\\\\example.com\\b">b</a> <a href="/\\example.com/c">c</a>',
      { page, file: page.startsWith("C:") ? "C:/docs/guide.md" : FILE },
    );
    expect(attribute("a", "href")[0]).toBe("https://example.com/a");
    expect(html).not.toMatch(/(?:href|src)="[\\/]{2}/);
  });

  it.each(["C:/docs/guide.html", "C:/out/guide.html", PAGE, "/p/out/guide.html"])(
    "reaches no other host however an address in %s hides one",
    async (page) => {
      const parts = ["/", "/", "\\", "&#9;", "&#10;", "&#1;", " ", ".", "..", "evil", "%2F", "file:", "?", "#", "C:"];
      let seed = 7;
      const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
      const values = Array.from({ length: 1500 }, () =>
        Array.from({ length: 2 + next(6) }, () => parts[next(parts.length)]).join(""),
      );
      values.push("/&#9;/evil/missing.png", "/.//evil/missing.png", "&#1;//evil/missing.png");
      read.mockResolvedValue({ status: "error", error: { kind: "notFound", message: "no such file" } } as never);
      const { doc } = await exported(values.map((v) => `<p><img src="${v}"><a href="${v}">x</a></p>`).join("\n"), {
        file: page.startsWith("/") ? FILE : "C:/docs/guide.md",
        page,
      });
      const addresses = [...doc.querySelectorAll("img[src], a[href]")].map(
        (el) => el.getAttribute("src") ?? el.getAttribute("href")!,
      );
      expect(addresses.length).toBeGreaterThan(1000);
      const base = page.startsWith("/") ? `file://${page}` : `file:///${page}`;
      const reached = addresses.filter((address) => {
        if (!URL.canParse(address, base)) return false;
        const url = new URL(address, base);
        return url.protocol === "file:" && (url.host !== "" || url.pathname.startsWith("//"));
      });
      expect(reached).toEqual([]);
    },
  );

  it("adjusts image maps and subtitles and drops table backgrounds", async () => {
    const { attribute, main } = await exported(
      '<map name="m"><area href="other.md"></map>\n\n<video src="v.mp4"><track src="v.vtt"></video>\n\n<table background="bg.png"><tr><td>x</td></tr></table>',
      { page: "/p/out/guide.html" },
    );
    expect(attribute("area", "href")).toEqual(["../docs/other.md"]);
    expect(attribute("track", "src")).toEqual(["../docs/v.vtt"]);
    expect(main.querySelector("[background]")).toBeNull();
  });

  it("gives an SVG with only a viewBox the size it has in the preview", async () => {
    const svg = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 12"/>')}`;
    read.mockResolvedValue({ status: "ok", data: svg });
    const { attribute } = await exported(
      '![](icon.svg) <img src="icon.svg" width="50"> <img src="icon.svg" height="9">',
    );
    expect(attribute("img", "width")).toEqual(["24", "50", null]);
  });

  it("takes a drive with and without the host's prefix as the same one", async () => {
    const { attribute } = await exported("[a](b.md)", { file: "//?/C:/docs/guide.md", page: "C:/out/guide.html" });
    expect(attribute("a", "href")).toEqual(["../docs/b.md"]);
  });

  it("leads a link to the page's own folder there", async () => {
    const { attribute } = await exported("[root](..)", { page: "/p/guide.html" });
    expect(attribute("a", "href")).toEqual(["./"]);
  });

  it("leads links inside the file to its headings, footnotes and own anchors", async () => {
    const { doc, attribute } = await exported(
      '# Getting Started\n\n## Über uns\n\n<a id="own"></a>\n\n[1](#getting-started) [2](#Getting-Started) [3](#%C3%BCber-uns) [4](guide.md#getting-started) [5](#own) [6](#nowhere) note[^n]\n\n[^n]: text',
    );
    expect(attribute("h1, h2", "id")).toEqual(["getting-started", "über-uns"]);
    const hrefs = attribute("a[href^='#']", "href") as string[];
    expect(hrefs).toHaveLength(8);
    const lost = hrefs.filter((href) => !doc.getElementById(decodeURIComponent(href.slice(1))));
    expect(lost).toEqual(["#nowhere"]);
  });

  it("prefers the plain heading slug when another heading starts with the preview prefix", async () => {
    const { attribute } = await exported(
      "# Setup\n\n# User Content Setup\n\n[First](#Setup) [Second](#user-content-setup)",
    );
    expect(attribute("a[href]", "href")).toEqual(["#setup", "#user-content-setup"]);
  });

  it("keeps an anchor of the file apart from a heading of the same name", async () => {
    const { attribute, doc } = await exported('<a id="setup"></a>\n\n# Setup\n\n[x](#setup)');
    expect(attribute("a[href]", "href")).toEqual(["#setup"]);
    expect(doc.querySelectorAll("#setup")).toHaveLength(1);
  });

  it("colours code and leaves an unknown language as it is", async () => {
    const { main } = await exported('```js\nconst a = "<b>";\n```\n\n```nosuch\na < b\n```\n\n    indented');
    const [js, other, indented] = main.querySelectorAll("pre > code");
    expect(js!.querySelector(".tok-keyword")!.textContent).toBe("const");
    expect(js!.textContent).toBe('const a = "<b>";');
    expect(other!.innerHTML.trim()).toBe("a &lt; b");
    expect(indented!.textContent!.trim()).toBe("indented");
  });

  it("typesets math without KaTeX's stylesheet, also what MathJax does not take", async () => {
    const { main } = await exported("$x^2$\n\n$$\n\\sum_i i\n$$\n\n$\\href{https://example.com}{x}$ costs $5 and $6");
    expect(main.querySelector("[data-math]:not(:has(math))")).toBeNull();
    expect(main.querySelectorAll("svg, math").length).toBeGreaterThanOrEqual(3);
    expect(main.querySelector(".katex-html")).toBeNull();
    expect(main.textContent).toContain("costs $5 and $6");
  });

  it("draws Mermaid diagrams and leaves the source of one with an error", async () => {
    vi.mocked(renderMermaidSvg).mockImplementation((source) =>
      Promise.resolve(source.includes("bad") ? { error: "Parse error" } : { svg: "<svg id='d'></svg>" }),
    );
    const { main } = await exported("```mermaid\ngraph TD; A-->B\n```\n\n```mermaid\nbad\n```");
    const [good, bad] = main.querySelectorAll("[data-mermaid]");
    expect(good!.innerHTML).toBe('<svg id="d"></svg>');
    expect(bad!.textContent!.trim()).toBe("bad");
  });

  it("leaves the source of the diagrams when Mermaid does not load", async () => {
    vi.mocked(renderMermaidSvg).mockRejectedValue(new Error("The Mermaid script did not load"));
    const { main } = await exported("# T\n\n```mermaid\ngraph TD; A-->B\n```");
    expect(main.querySelector("[data-mermaid] code")!.textContent).toContain("graph TD");
  });

  it("adjusts the links of a diagram", async () => {
    vi.mocked(renderMermaidSvg).mockResolvedValue({
      svg: '<svg><a xlink:href="other.md"></a><a xlink:href="#Guide"></a><a href="https://example.com/"></a></svg>',
    });
    const { attribute } = await exported("# Guide\n\n```mermaid\ngraph TD; A-->B\n```", { page: "/p/out/guide.html" });
    expect(attribute("svg a", "xlink:href")).toEqual(["../docs/other.md", "#guide", null]);
    expect(attribute("svg a", "href")).toEqual([null, null, "https://example.com/"]);
  });

  it("takes no style rules from a class in the file's own HTML", async () => {
    const { html } = await exported(`<span class='tok-keyword "]{}body{color:red}[a="'>x</span>`);
    expect(/<style>[\s\S]*<\/style>/.exec(html)![0]).not.toContain("color:red");
  });

  it("exports an empty file", async () => {
    expect((await exported("")).main.textContent!.trim()).toBe("");
  });
});

describe("Export Markdown File to HTML", () => {
  it.each([
    ["/p/a.md", false, true],
    ["C:/p/a.markdown", false, true],
    ["/p/a.mdx", false, false],
    ["/p/a.txt", false, false],
    ["/p/lib.jar!/README.md", false, false],
    ["/p/a.md", true, false],
  ])("%s (virtual: %s) → %s", (path, virtual, expected) => {
    open(path, "", virtual);
    expect(canExportMarkdown()).toBe(expected);
  });

  it("is off without an editor", () => expect(canExportMarkdown()).toBe(false));

  it("writes the unsaved text to the chosen file and offers to open it", async () => {
    const notify = vi.fn();
    vi.mocked(notifications).mockReturnValue({ notify });
    vi.mocked(chooseSavePath).mockResolvedValue("/p/out/x.html");
    vi.mocked(writeExportedFile).mockResolvedValue(true);
    const view = open("/p.d/README.md");
    view.dispatch({ changes: { from: 0, insert: "unsaved\n\n" } });
    await exportMarkdown();
    expect(vi.mocked(chooseSavePath).mock.calls[0]![0].defaultPath).toBe("/p.d/README.html");
    const [path, html, options] = vi.mocked(writeExportedFile).mock.calls[0]!;
    expect(path).toBe("/p/out/x.html");
    expect(html).toContain("<p>unsaved</p>");
    expect(options.confirmed).toBe(true);
    const shown = notify.mock.calls[0]![0];
    expect(shown).toMatchObject({ level: "info", body: "/p/out/x.html" });
    shown.actions[0].run();
    expect(openExportedFile).toHaveBeenCalledWith("/p/out/x.html");
  });

  it("takes the path of the tab when the file is open under two", async () => {
    vi.mocked(notifications).mockReturnValue({ notify: vi.fn() });
    vi.mocked(chooseSavePath).mockClear().mockResolvedValue(null);
    open("/p/shared/guide.md");
    editor!.tabPath = "/p/docs/guide.md";
    await exportMarkdown();
    expect(vi.mocked(chooseSavePath).mock.calls[0]![0].defaultPath).toBe("/p/docs/guide.html");
  });

  it("names the images it could not embed", async () => {
    const notify = vi.fn();
    vi.mocked(notifications).mockReturnValue({ notify });
    vi.mocked(chooseSavePath).mockResolvedValue("/p/x.html");
    vi.mocked(writeExportedFile).mockResolvedValue(true);
    open("/p/a.md", "![](missing-1.png)");
    await exportMarkdown();
    expect(notify.mock.calls[0]![0]).toMatchObject({
      level: "warning",
      body: expect.stringContaining("missing-1.png"),
    });
  });

  it("writes nothing when the dialog is cancelled, and says when it fails", async () => {
    const notify = vi.fn();
    vi.mocked(notifications).mockReturnValue({ notify });
    vi.mocked(writeExportedFile).mockClear();
    open("/p/a.md");
    vi.mocked(chooseSavePath).mockResolvedValueOnce(null);
    await exportMarkdown();
    expect(notify).not.toHaveBeenCalled();
    vi.mocked(chooseSavePath).mockRejectedValueOnce(new Error("no dialog"));
    await exportMarkdown();
    expect(notify.mock.calls[0]![0]).toMatchObject({ level: "error", body: "no dialog" });
    expect(writeExportedFile).not.toHaveBeenCalled();
  });
});
