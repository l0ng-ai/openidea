import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { registerAnchorProvider } from "@/editor/navigationProviders";
import type { commands } from "@/platform/ipc";

const isTauri = vi.hoisted(() => vi.fn(() => true));
const fsEntryKind = vi.hoisted(() => vi.fn<typeof commands.fsEntryKind>());
const fsProbe = vi.hoisted(() => vi.fn<typeof commands.fsProbe>());
const fsResolveReference = vi.hoisted(() => vi.fn<typeof commands.fsResolveReference>());
const fsRealProjectPath = vi.hoisted(() => vi.fn<typeof commands.fsRealProjectPath>());
const lspDocumentLinks = vi.hoisted(() =>
  vi.fn<typeof commands.lspDocumentLinks>(async () => ({ status: "ok", data: [] })),
);
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri,
    commands: {
      ...real.commands,
      fsEntryKind,
      fsProbe,
      fsResolveReference,
      fsRealProjectPath,
      lspDocumentLinks,
    },
  };
});

const { fragmentOffset, linkReference, looksLikePath, referenceAt, resolvePath, textReference } =
  await import("./links");

const at = (src: string, marker = "|") => {
  const offset = src.indexOf(marker);
  return { text: Text.of(src.replace(marker, "").split("\n")), offset };
};

/** Directs `fsEntryKind` at a set of existing dirs and files. */
const fileSystem = (dirs: string[], files: string[]) => {
  fsEntryKind.mockImplementation(async (path: string) => {
    if (dirs.includes(path)) return { status: "ok", data: "dir" as const };
    if (files.includes(path)) return { status: "ok", data: "file" as const };
    return { status: "error", error: { kind: "notFound" as const, message: `no ${path}` } };
  });
  fsProbe.mockImplementation(async (path: string) => {
    if (files.includes(path)) return { status: "ok", data: { size: 1, binary: false, tooLarge: false } };
    return { status: "error", error: { kind: "notFound" as const, message: `no ${path}` } };
  });
};

const referenceInView = async (source: string, marker = "|", path = "/w/package.json") => {
  const { text, offset } = at(source, marker);
  const view = { state: EditorState.create({ doc: text }) } as unknown as Parameters<typeof referenceAt>[0];
  return referenceAt(view, { doc: 1, path, language: "json", uiMode: null, readOnly: false }, offset);
};

beforeEach(() => {
  isTauri.mockReturnValue(true);
  fsEntryKind.mockReset();
  fsProbe.mockReset();
  fsResolveReference.mockReset();
  fsRealProjectPath.mockReset();
  lspDocumentLinks.mockResolvedValue({ status: "ok", data: [] });
});

describe("text references", () => {
  it("finds URLs, trimming trailing punctuation", () => {
    const { text, offset } = at("// see https://exa|mple.com/a?b=1.");
    expect(textReference(text, offset)).toMatchObject({ kind: "url", url: "https://example.com/a?b=1" });
  });

  it("ends a URL at CJK punctuation", () => {
    const { text, offset } = at("// 参见 https://exa|mple.com/a，然后重试");
    expect(textReference(text, offset)).toMatchObject({ kind: "url", url: "https://example.com/a" });
  });

  it("keeps balanced parentheses in a URL", () => {
    for (const [source, url] of [
      ["// https://en.wikipedia.org/wiki/Fo|o_(bar)", "https://en.wikipedia.org/wiki/Foo_(bar)"],
      ["// (see https://en.wikipedia.org/wiki/Fo|o_(bar)).", "https://en.wikipedia.org/wiki/Foo_(bar)"],
      ["[Foo](https://en.wikipedia.org/wiki/Foo_(b|ar)) and (more)", "https://en.wikipedia.org/wiki/Foo_(bar)"],
      ['"https://example.com/a?x=(1)&y|=2"', "https://example.com/a?x=(1)&y=2"],
      ["https://example.com/a_((b)_c)/d|, e", "https://example.com/a_((b)_c)/d"],
      ["https://docs.example.com/String.html#equals(java.lang.Obj|ect)", null],
      ["https://docs.example.com/String.html#length|().", "https://docs.example.com/String.html#length()"],
    ] as const) {
      const { text, offset } = at(source);
      const whole = url ?? source.replace("|", "");
      const from = source.indexOf("https:");
      expect(textReference(text, offset), source).toEqual({ kind: "url", from, to: from + whole.length, url: whole });
    }
  });

  it("ends a URL at a parenthesis that is not part of it", () => {
    for (const [source, url] of [
      ["(https://exa|mple.com/a)", "https://example.com/a"],
      ["[a](https://exa|mple.com/a)[b](https://example.com/b)", "https://example.com/a"],
      ["a { background: url(https://exa|mple.com/a.png) }", "https://example.com/a.png"],
      ["https://exa|mple.com/a(see below)", "https://example.com/a"],
      ["https://exa|mple.com/a_(b.", "https://example.com/a_"],
      // Text against the host, which holds no parentheses.
      ["https://exa|mple.com(mirror)", "https://example.com"],
      ["mailto:me@exa|mple.com(work)", "mailto:me@example.com"],
      ["https://exa|mple.com/a.(see)", "https://example.com/a"],
      ["https://exa|mple.com/a(https://example.com/b)", "https://example.com/a"],
      ["https://example.com/a(https://exa|mple.com/b)", "https://example.com/b"],
      ["https://exa|mple.com/a(or:https://example.com/b)", "https://example.com/a"],
      ["https://exa|mple.com/a(mailto:me@example.com)", "https://example.com/a"],
      // AsciiDoc: the link's text.
      ["https://exa|mple.com/a_(b)[Docs]", "https://example.com/a_(b)"],
    ] as const) {
      const { text, offset } = at(source);
      expect(textReference(text, offset), source).toMatchObject({ kind: "url", url });
    }
  });

  it("stays fast on a line that holds a whole minified file", () => {
    const strings = Array.from({ length: 100_000 }, (_, i) => `"name${i}"`).join(",");
    const line = `{"names":[${strings}],"file":"data/x.csv"}`;
    const text = Text.of([line]);
    const start = performance.now();
    expect(textReference(text, line.indexOf("x.csv"))).toMatchObject({ kind: "path", value: "data/x.csv" });
    expect(textReference(text, line.indexOf("name500"))).toBeNull();
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("finds quoted paths in any language", () => {
    const { text, offset } = at('df = open("data/x|.csv")');
    expect(textReference(text, offset)).toMatchObject({ kind: "path", value: "data/x.csv" });
    expect(textReference(...(Object.values(at("<link href='sty|le.css'>")) as [Text, number]))).toMatchObject({
      value: "style.css",
    });
  });

  it("reads a JSP context path expression as the web root, without the query", () => {
    const line = (src: string) => textReference(...(Object.values(at(src)) as [Text, number]));
    expect(
      line('<script src="${pageContext.request.contextPath }/resource/js/el/te|st.js?version=<%=version%>"></script>'),
    ).toMatchObject({ kind: "path", value: "/resource/js/el/test.js", from: 48, to: 71 });
    expect(line('<link href="<%= request.getContextPath() %>/css/si|te.css">')).toMatchObject({
      value: "/css/site.css",
    });
    // On the expression itself, or a context path not followed by a path: no file.
    expect(line('<script src="${pageContext.req|uest.contextPath}/js/a.js">')).toBeNull();
    expect(line('<a href="${pageContext.request.context|Path}">')).toBeNull();
  });

  it("reads a Terraform path from its module's folder", () => {
    const line = (src: string) => textReference(...(Object.values(at(src)) as [Text, number]));
    const src = 'user_data = templatefile("${path.module}/tpl/us|er.tftpl", { name = "web" })';
    const from = src.indexOf("/tpl");
    expect(line(src)).toEqual({ kind: "path", value: "./tpl/user.tftpl", from, to: from + 15 });
    expect(line('source_dir = "${ path.module }/../sr|c"')).toMatchObject({ value: "./../src" });
    expect(line('a = file("${path.module}/a.sh") + file("${path.module}/b.|sh")')).toMatchObject({ value: "./b.sh" });
    expect(line('a = "${base64encode(file("${path.module}/in|it.sh"))}"')).toMatchObject({ value: "./init.sh" });
    expect(line('a = file("${path.module}/my no|tes #1 100%.txt")')).toMatchObject({
      value: "./my notes %231 100%25.txt",
    });
  });

  it("resolves a Terraform path against the folder of the .tf file", async () => {
    fsProbe.mockResolvedValue({ status: "ok", data: null } as never);
    fsResolveReference.mockResolvedValue({ status: "ok", data: "/p/web/user.sh" });
    const { text, offset } = at('a = file("${path.module}/user|.sh")');
    expect(await resolvePath(textReference(text, offset)!, "/p/web/main.tf")).toMatchObject({
      kind: "file",
      path: "/p/web/user.sh",
      fragment: null,
    });
    expect(fsResolveReference).toHaveBeenCalledWith("/p/web/main.tf", "./user.sh");
  });

  it.each([
    'file("${path.mo|dule}/a.sh")',
    'file("${path.module}/${var.env}/a.|sh")',
    'file("${path.module}/%{ if x }a%{ endif }.|sh")',
    'file("$${path.module}/a.|sh")',
    'file("${path.modules}/a.|sh")',
    'file("${path.module}|")',
    'file("${path.module}/|")',
  ])("has no Terraform path in `%s`", (src) => {
    const { text, offset } = at(src);
    const ref = textReference(text, offset);
    expect(ref?.kind === "path" && ref.value.startsWith("./")).toBe(false);
  });

  it("finds Markdown link targets and unquoted CSS urls", () => {
    let { text, offset } = at("See [theme](css/the|me.css#L1) now");
    expect(textReference(text, offset)).toMatchObject({ kind: "path", value: "css/theme.css#L1" });
    ({ text, offset } = at(".a { background: url(img/lo|go.svg); }"));
    expect(textReference(text, offset)).toMatchObject({ kind: "path", value: "img/logo.svg" });
  });

  it("finds fragment-only link targets", () => {
    for (const source of ["[artist::order](#Artist-or|der)", '<a href="#Artist-or|der">order</a>']) {
      const { text, offset } = at(source);
      expect(textReference(text, offset)).toMatchObject({ kind: "path", value: "#Artist-order" });
    }
  });

  it("does not treat arbitrary fragment strings as links", () => {
    for (const source of ['const color = "#ff|f"', '<a id="Artist-or|der">', "url(#ic|on)"]) {
      const { text, offset } = at(source);
      expect(textReference(text, offset)).toBeNull();
    }
  });

  it("ignores prose and identifiers", () => {
    expect(looksLikePath("hello world.txt")).toBe(false);
    expect(looksLikePath("utf-8")).toBe(false);
    expect(looksLikePath("main")).toBe(false);
    expect(looksLikePath("http://x")).toBe(false);
    expect(looksLikePath("../a/b")).toBe(true);
    expect(looksLikePath("logo.svg#icon")).toBe(true);
    const { text, offset } = at('log("do|ne")');
    expect(textReference(text, offset)).toBeNull();
  });
});

describe("links and fragments", () => {
  it("resolves local fragments without probing the filesystem", async () => {
    const ref = { kind: "path" as const, from: 5, to: 20, value: "#Artist%2Dorder" };
    expect(await resolvePath(ref, "/p/notes.md")).toEqual({
      kind: "file",
      from: 5,
      to: 20,
      path: "/p/notes.md",
      fragment: "Artist-order",
    });
    expect(await resolvePath({ ...ref, value: "#bad%" }, "/p/notes.md")).toBeNull();
  });

  it("picks the server link around the offset", () => {
    const text = Text.of(['<a href="b.html#top">']);
    const range = { start: { line: 0, col: 9 }, end: { line: 0, col: 19 } };
    const link = { range, path: "/p/b.html", fragment: "top", url: null, tooltip: null };
    expect(linkReference(text, [link], 12, "/p/a.html")).toMatchObject({
      kind: "file",
      path: "/p/b.html",
      fragment: "top",
    });
    expect(linkReference(text, [link], 2, "/p/a.html")).toBeNull();
  });

  // On Windows, opening `//server/share` signs in to that server with the user's credentials.
  it("follows no server link to a share the file is not on", () => {
    const text = Text.of(['<a href="file:////evil/share/b.html">']);
    const range = { start: { line: 0, col: 9 }, end: { line: 0, col: 35 } };
    const link = { range, path: "//evil/share/b.html", fragment: null, url: null, tooltip: null };
    expect(linkReference(text, [link], 12, "C:/p/a.html")).toBeNull();
    expect(linkReference(text, [link], 12, "//nas/work/a.html")).toBeNull();
    expect(linkReference(text, [{ ...link, path: "//nas/work/b.html" }], 12, "//NAS/Work/a.html")).toMatchObject({
      kind: "file",
      path: "//nas/work/b.html",
    });
  });

  it("locates line and element id fragments", async () => {
    expect(await fragmentOffset("a\nbc\nd", "/x.ts", "L2")).toBe(2);
    expect(await fragmentOffset("a\nbc\nd", "/x.ts", "L2,2")).toBe(3);
    const html = '<p>\n<div class="x" id="main">';
    expect(await fragmentOffset(html, "/i.html", "main")).toBe(html.indexOf("id="));
    await Promise.all(
      ["id", "name"].map((attr) => {
        const source = `[artist::order](#Artist-order)\n\n<a ${attr}="Artist-order"></a>`;
        return expect(fragmentOffset(source, "/r.md", "Artist-order")).resolves.toBe(source.indexOf(`${attr}=`));
      }),
    );
    expect(await fragmentOffset("x", "/i.html", "nope")).toBeNull();
  });

  it.each([
    ["a meta tag's name", '<meta name="intro">\n<h2 id="intro">'],
    ["a form field's name", "<input name='intro'>\n<h2 id='intro'>"],
    ["an <a name> before the id", '<a name="intro"></a>\n<h2 id="intro">'],
    ["a data attribute", '<li data-id="intro">\n<h2 id="intro">'],
    ["a bound attribute", '<li :id="intro">\n<h2 id="intro">'],
    ["a commented-out element", '<!-- <h2 id="intro">\nOld</h2> -->\n<h2 id="intro">'],
    ["a longer id", '<p id="intro-2">\n<h2 id="intro">'],
    ["the case of the attribute", '<h1 ID="Intro">\n<h2 ID="intro">'],
    ["attributes without a space between", '<h1 class="intro">\n<h2 class="x"id="intro">'],
  ])("finds the element with the id past %s", async (_, html) => {
    const last = html.lastIndexOf("intro");
    const id = html.slice(0, last).toLowerCase().lastIndexOf("id");
    expect(await fragmentOffset(html, "/i.html", "intro")).toBe(id);
  });

  it.each([
    ["<a name> past a meta tag", '<meta name="intro">\n<a title="a > b" |name="intro">'],
    ["an upper-case <A NAME>", '<meta name="intro">\n<A |NAME=intro>'],
    ["<a name> past a comment", '<!-- <p id="intro"> -->\n<a |name="intro">'],
    ["<a name> before an unfinished comment", '<a |name="intro"></a>\n<!-- <p id="intro">'],
    ["an id after an empty comment", '<!--><p |id="intro"><!-- --><a name="intro">'],
    ["<a name> before a URL parameter", '<a |name="intro"></a>\n<a href="view?id=intro">'],
    ["another element's name past a comment", '<!-- <p id="intro"> -->\n<xs:element |name="intro">'],
    ["a commented-out element", '<!-- <p |id="intro"> -->'],
    ["xml:id", '<section |xml:id="intro">'],
    ["an AsciiDoc id", '[|id="intro"]\n== Intro'],
    ["an id after a template expression", '<p {{attrs}}|id="intro">'],
    ["<a name> after a template expression", '<a href="<?= $url ?>" |name="intro">'],
    ["<a name> after an attribute without a space", '<a class="x"|name="intro">'],
    ["the name of another element", '<xs:element |name="intro">'],
  ])("finds %s when no element has the id", async (_, source) => {
    expect(await fragmentOffset(source.replace("|", ""), "/i.html", "intro")).toBe(source.indexOf("|"));
  });

  // Repository links to several lines open at the first one.
  it.each([
    ["L2-L3", 2],
    ["L2-3", 2],
    ["L2C1-L3C1", 2],
    ["L2C2-L3C1", 3],
    ["L2-", null],
    ["L2-x", null],
    ["L2-L3-L4", null],
    ["L0-L2", null],
  ])("locates a range of lines at its start: %s", async (fragment, offset) => {
    expect(await fragmentOffset("a\nbc\nd", "/x.ts", fragment)).toBe(offset);
  });

  it("asks the providers what an anchor names before looking for an element id", async () => {
    const off = [
      registerAnchorProvider(async () => Promise.reject(new Error("broken"))),
      registerAnchorProvider(async (path, _, anchor) => (path === "/r.md" && anchor === "two" ? 1 : null)),
    ];
    const text = 'one\ntwo\n<a id="two"></a>\n<a id="three"></a>';
    expect(await fragmentOffset(text, "/r.md", "two")).toBe(4);
    expect(await fragmentOffset(text, "/r.md", "three")).toBe(text.indexOf('id="three"'));
    expect(await fragmentOffset(text, "/r.html", "two")).toBe(text.indexOf('id="two"'));
    off.push(registerAnchorProvider(async (_, __, anchor) => (anchor === "L1-L2" ? 2 : null)));
    expect(await fragmentOffset(text, "/r.md", "L1-L2")).toBe(8);
    expect(await fragmentOffset('one\n<a id="L1-L3"></a>', "/r.html", "L1-L3")).toBe(7);
    off.forEach((dispose) => dispose());
    expect(await fragmentOffset(text, "/r.md", "two")).toBe(text.indexOf('id="two"'));
  });

  it("decodes the fragment of a link to another file, keeping one that is not valid encoding", async () => {
    fileSystem([], ["/p/b.md"]);
    fsResolveReference.mockResolvedValue({ status: "ok", data: "/p/b.md" });
    const fragment = async (value: string) => {
      const ref = await resolvePath({ kind: "path", from: 0, to: 9, value }, "/p/a.md");
      return ref?.kind === "file" ? ref.fragment : undefined;
    };
    expect(await fragment("b.md#%D0%9F%D0%BB%D0%B0%D0%BD")).toBe("План");
    expect(await fragment("b.md#100%")).toBe("100%");
    expect(await fragment("b.md")).toBeNull();
  });
});

describe("package.json dependencies", () => {
  it("navigates a dependency name to the installed package's package.json", async () => {
    fileSystem(["/w/node_modules/react"], ["/w/node_modules/react/package.json"]);
    await expect(referenceInView('{\n  "dependencies": {\n    "re|act": "^18.2.0"\n  }\n}')).resolves.toMatchObject({
      kind: "file",
      path: "/w/node_modules/react/package.json",
    });
  });

  it("navigates a dependency version to the installed package folder", async () => {
    fileSystem(["/w/node_modules/react"], ["/w/node_modules/react/package.json"]);
    await expect(referenceInView('{\n  "dependencies": {\n    "react": "^18.|2.0"\n  }\n}')).resolves.toMatchObject({
      kind: "folder",
      path: "/w/node_modules/react",
    });
  });

  it("reports a dependency that is not installed", async () => {
    fileSystem([], []);
    await expect(referenceInView('{\n  "dependencies": {\n    "re|act": "^18.2.0"\n  }\n}')).resolves.toMatchObject({
      kind: "missing",
      value: "react",
    });
  });

  it("still resolves plain file paths in a manifest", async () => {
    fileSystem([], ["/w/lib/index.js"]);
    fsResolveReference.mockResolvedValue({ status: "ok", data: "/w/lib/index.js" });
    await expect(referenceInView('{\n  "main": "./lib/in|dex.js"\n}')).resolves.toMatchObject({
      kind: "file",
      path: "/w/lib/index.js",
    });
  });
});

describe("server links", () => {
  const serverLink = (path: string, fragment: string | null = null) =>
    lspDocumentLinks.mockResolvedValue({
      status: "ok",
      data: [
        { range: { start: { line: 0, col: 6 }, end: { line: 0, col: 30 } }, path, fragment, url: null, tooltip: null },
      ],
    });
  const viaModules = "/w/node_modules/@scope/core/styles/_colors.scss";

  it("opens a workspace package linked through node_modules where it lives in the project", async () => {
    fileSystem([], [viaModules]);
    serverLink(viaModules);
    fsRealProjectPath.mockResolvedValue({ status: "ok", data: "/w/packages/core/styles/_colors.scss" });
    await expect(referenceInView("@use '@scope/co|re/styles/colors';", "|", "/w/site.scss")).resolves.toMatchObject({
      kind: "file",
      path: "/w/packages/core/styles/_colors.scss",
    });
    expect(fsRealProjectPath).toHaveBeenCalledWith(viaModules);
  });

  it("keeps the server's path for other links and for links into the document itself", async () => {
    fileSystem([], [viaModules]);
    serverLink(viaModules);
    fsRealProjectPath.mockResolvedValue({ status: "ok", data: null });
    await expect(referenceInView("@use '@scope/co|re/styles/colors';", "|", "/w/site.scss")).resolves.toMatchObject({
      path: viaModules,
    });
    fsRealProjectPath.mockClear();
    serverLink(viaModules, "top");
    await expect(referenceInView("@use '@scope/co|re/styles/colors';", "|", viaModules)).resolves.toMatchObject({
      path: viaModules,
      fragment: "top",
    });
    expect(fsRealProjectPath).not.toHaveBeenCalled();
  });
});
