import { describe, expect, it, vi } from "vitest";
import type { ProjectInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { loadMarkdown, renderMarkup, sourceLink } from "./markdown";

// A fresh module per test: the parser is loaded lazily and cached module-wide.
async function freshMarkdown() {
  vi.resetModules();
  return import("./markdown");
}

describe("markdown rendering", () => {
  it.each([
    "<style>body{outline:7px solid red}</style>",
    '<form action="https://example.com/x"><button>go</button></form>',
    '<div style="position:fixed">x</div>',
    '<link rel="stylesheet" href="https://example.com/x.css">',
    '<meta http-equiv="refresh" content="0;url=https://example.com">',
    '<base href="https://example.com/">',
    '<iframe src="https://example.com"></iframe>',
    '<button formaction="https://example.com/x">go</button>',
  ])("keeps raw markup from reaching the page: %s", async (raw) => {
    const md = await freshMarkdown();
    await md.loadMarkdown();
    const root = document.createElement("div");
    root.innerHTML = md.markupToHtml({ kind: "markdown", value: `text\n\n${raw}\n` });
    expect(root.querySelector("style, form, link, meta, base, iframe, [style], [formaction]")).toBeNull();
    expect(root.textContent).not.toContain("outline");
  });

  it("keeps the links and tables comments and docs rely on", async () => {
    const md = await freshMarkdown();
    await md.loadMarkdown();
    const root = document.createElement("div");
    root.innerHTML = md.markupToHtml({
      kind: "markdown",
      value: "[doc](jdt://contents/a.class) [web](https://example.com)\n\n| A |\n| - |\n| 1 |\n",
    });
    expect([...root.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
      "jdt://contents/a.class",
      "https://example.com",
    ]);
    expect(root.querySelector("td")?.textContent).toBe("1");
  });

  it("shows plain text until the parser loads, then the rendered markup", async () => {
    const md = await freshMarkdown();
    const el = md.renderMarkup({ kind: "markdown", value: "**bold** <img src=x onerror=alert(1)>" });
    expect(el.querySelector(".cm-lsp-plain")?.textContent).toBe("**bold** <img src=x onerror=alert(1)>");
    await md.loadMarkdown();
    await vi.waitFor(() => expect(el.querySelector("strong")?.textContent).toBe("bold"));
    // Passive by default: remote/embedded media tags are stripped.
    expect(el.querySelector("img")).toBeNull();
    // Explicit non-passive mode still strips event handlers.
    const active = md.renderMarkup(
      { kind: "markdown", value: "**bold** <img src=https://example.com/a.png onerror=alert(1)>" },
      null,
      undefined,
      undefined,
      false,
    );
    expect(active.querySelector("img")?.getAttribute("onerror")).toBeNull();
  });

  it("keeps deferred plugin Markdown passive before and after the parser loads", async () => {
    const md = await freshMarkdown();
    const el = md.renderMarkup(
      { kind: "markdown", value: "**Translated** ![image](https://example.com/i.png)" },
      null,
      undefined,
      undefined,
      true,
    );
    expect(el.querySelector("img")).toBeNull();
    await md.loadMarkdown();
    await vi.waitFor(() => expect(el.querySelector("strong")?.textContent).toBe("Translated"));
    expect(el.querySelector("img, [src], [srcset]")).toBeNull();
  });

  it("puts the names a grammar can't parse in spans too (signature links find them)", async () => {
    const md = await freshMarkdown();
    await md.loadMarkdown();
    const el = md.renderMarkup({
      kind: "markdown",
      value: "```typescript\n(method) Cart.add(product: Product, quantity?: number): Cart\n```",
    });
    await vi.waitFor(() => expect(el.querySelector(".tok-name")?.textContent).toBe("Product"));
    expect(el.querySelector("code")?.textContent).toBe("(method) Cart.add(product: Product, quantity?: number): Cart");
  });

  it("renders synchronously once loaded", async () => {
    const md = await freshMarkdown();
    await md.loadMarkdown();
    expect(md.markupToHtml({ kind: "markdown", value: "`x`" })).toBe("<p><code>x</code></p>\n");
    expect(md.markupToHtml({ kind: "plaintext", value: "<b>" })).toBe('<p class="cm-lsp-plain">&#60;b&#62;</p>');
  });

  it.each([
    ["svelte", '<script>let count = 1;</script>\n<button class="x">{count}</button>'],
    ["astro", '---\nconst count = 1;\n---\n<button class="x">{count}</button>'],
    ["bat", "@echo off\nrem hello\nset A=1"],
  ])("highlights %s fenced code blocks and files", async (language, code) => {
    const md = await freshMarkdown();
    expect((await md.highlightTokens(code, language)).some((t) => t.cls.includes("tok-"))).toBe(true);
    expect((await md.highlightTokens(code, md.languageForPath(`/p/a.${language}`))).length).toBeGreaterThan(0);
  });

  it("renders LaTeX math in LSP / documentation markdown", async () => {
    const md = await freshMarkdown();
    await md.loadMarkdown();
    const root = document.createElement("div");
    root.innerHTML = md.markupToHtml({ kind: "markdown", value: "Complexity $O(n \\log n)$" });
    expect(root.querySelector(".katex")).not.toBeNull();
  });

  it("renders Python docstrings structurally only for Python documentation", async () => {
    const md = await freshMarkdown();
    await md.loadMarkdown();
    const value = "Summary\n\n:param x: value";
    const python = document.createElement("div");
    python.innerHTML = md.markupToHtml({ kind: "markdown", value }, true, "Python");
    expect(python.querySelector("h4")).not.toBeNull();
    expect(python.querySelector("ul li code")?.textContent).toBe("x");
    const java = document.createElement("div");
    java.innerHTML = md.markupToHtml({ kind: "markdown", value }, true, "Java");
    expect(java.querySelector("h4")).toBeNull();
    expect(java.textContent).toContain(":param x: value");
    expect(md.markupToHtml({ kind: "markdown", value: "**Bold** and `code`" }, true, "Python")).toBe(
      md.markupToHtml({ kind: "markdown", value: "**Bold** and `code`" }),
    );
  });

  it("applies Python docstring rendering once the parser loads", async () => {
    const md = await freshMarkdown();
    const el = md.renderMarkup({ kind: "markdown", value: "Args:\n    path (str): file" }, "Python");
    expect(el.querySelector(".cm-lsp-plain")).not.toBeNull();
    await md.loadMarkdown();
    await vi.waitFor(() => expect(el.querySelector("h4")?.textContent).toBe("Args"));
    expect(el.querySelector("ul li code")?.textContent).toBe("path");
  });
});

// On Windows, opening `//server/share` signs in to that server with the user's credentials.
describe("sourceLink", () => {
  const project = (root: string | null) =>
    useProject.setState({ project: root === null ? null : ({ root } as ProjectInfo) });

  it("reads the file and position a documentation link names", () => {
    project("C:/repo");
    expect(sourceLink("file:///C:/repo/src/a.py#L12,5")).toEqual({ path: "C:/repo/src/a.py", line: 11, col: 4 });
    expect(sourceLink("file:///p/src/cart.ts#L20%2C3")).toEqual({ path: "/p/src/cart.ts", line: 19, col: 2 });
    expect(sourceLink("https://example.com/a.py")).toBeNull();
  });

  it("opens a file link to a Windows drive path without the URL's leading slash", () => {
    project("D:/phpEnv/www/webman");
    expect(sourceLink("file:///D:/phpEnv/www/webman/app/service/LimitService.php")).toEqual({
      path: "D:/phpEnv/www/webman/app/service/LimitService.php",
      line: 0,
      col: 0,
    });
  });

  it("normalizes encoded Windows separators in drive links", () => {
    project("C:/repo");
    expect(sourceLink("file:///C%3A%5Crepo%5Cmy%20file.ts#L2")).toEqual({
      path: "C:/repo/my file.ts",
      line: 1,
      col: 0,
    });
  });

  it("names no share the project is not on", () => {
    for (const root of ["C:/repo", "//nas/work/app", null]) {
      project(root);
      expect(sourceLink("file:////evil/share/a.py#L3"), String(root)).toBeNull();
      expect(sourceLink("file:///%5C%5Cevil/share/a.py"), String(root)).toBeNull();
    }
    project("//nas/work/app");
    expect(sourceLink("file:////NAS/work/lib/a.py#L3")).toEqual({ path: "//NAS/work/lib/a.py", line: 2, col: 0 });
  });
});

describe("documentation link clicks", () => {
  it("a clicked drive link opens the file at its line and column", async () => {
    useProject.setState({ project: { root: "D:/repo" } as ProjectInfo });
    const opened: { path: string; selection?: { line: number; col: number } }[] = [];
    provideEditorService({
      openFile: (path, o) => {
        opened.push({ path, selection: o?.selection });
        return Promise.resolve();
      },
      activePath: () => null,
      closePath: async () => true,
      saveAll: async () => {},
    } as Partial<EditorService> as EditorService);

    await loadMarkdown();
    const href = "file:///D:/repo/src/a.py#L12,5";
    const dom = renderMarkup({ kind: "markdown", value: `[\`src/a.py\`](${href})` }, null);
    dom.querySelector("a")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(opened).toEqual([{ path: "D:/repo/src/a.py", selection: { line: 11, col: 4 } }]);
  });
});
