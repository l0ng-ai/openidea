import { afterEach, describe, expect, it } from "vitest";
import {
  _addEditor,
  _removeEditor,
  _setActiveEditor,
  editorContributions,
  type EditorDocContext,
  type TextEditorHandle,
} from "@/editor/api";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { setContext } from "@/platform/context";
import type { ProjectInfo, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  clearTextEditorWrapperOverrides,
  registerTextEditorWrapper,
  resolveFileEditor,
  setTextEditorWrapperOverride,
  textEditorWrapperFor,
  useContributions,
  useTextEditorWrappers,
} from "@/workbench/contributions";
import { activate as activateViewers } from "./index";
import { setMarkdownMode, useMarkdownModes } from "./markdown/modes";
import { rstModes } from "./rst/RstLayoutActions";
import { svgModes } from "./svg/SvgEditor";
import {
  BINARY_KIND,
  IMAGE_KIND,
  MEDIA_KIND,
  associatedApplication,
  binaryInput,
  formatDuration,
  formatSize,
  imageInput,
  isImagePath,
  isMarkdownPath,
  isMdxPath,
  isSvgPath,
  wantsHexView,
} from "./fileKinds";
import {
  BYTES_PER_ROW,
  MAX_SCROLL_PX,
  PAGE_SIZE,
  asciiChar,
  decodeBase64,
  formatOffset,
  hexViewport,
  offsetDigits,
  pagesForRows,
  rowBytes,
  rowCount,
  scrollTopForRow,
} from "./hex";
import { fitZoom, initialZoom, stepZoom, wheelZoomFactor, zoomAt, zoomLabel } from "./imageZoom";

describe("file kinds", () => {
  it("routes by extension", () => {
    expect(isImagePath("/p/a.PNG")).toBe(true);
    expect(isImagePath("/p/icon.svg")).toBe(true);
    expect(isImagePath("/p/png")).toBe(false);
    expect(isImagePath("/p/.png")).toBe(false);
    expect(isSvgPath("/p/x.svg")).toBe(true);
    expect(isMarkdownPath("/p/README.md")).toBe(true);
    expect(isMarkdownPath("/p/guide.mdx")).toBe(true);
    expect(isMdxPath("/p/guide.mdx")).toBe(true);
    expect(isMdxPath("/p/README.md")).toBe(false);
    expect(isMarkdownPath("/p/notes.txt")).toBe(false);
  });

  it("matches files opened with an associated application", () => {
    const office = ["*.xlsx", "*.pdf"];
    expect(associatedApplication("/p/a.xlsx", office, "windows")).toBe(true);
    expect(associatedApplication("/p/A.XLSX", office, "macos")).toBe(true);
    expect(associatedApplication("/p/A.XLSX", office, "linux")).toBe(false);
    expect(associatedApplication("/p/a.txt", office, "windows")).toBe(false);
    expect(associatedApplication("/p/a.xlsx.bak", office, "windows")).toBe(false);
    // Only the file name matches, not a directory that looks like a pattern.
    expect(associatedApplication("/p/*.xlsx/report.txt", office, "windows")).toBe(false);
  });

  it("builds viewer inputs keyed apart from text tabs", () => {
    expect(imageInput("/a/b.png")).toEqual({ kind: "image", key: "image:/a/b.png", path: "/a/b.png" });
    const input = binaryInput("/a/b.bin", { size: 10, binary: true, tooLarge: false });
    expect(input.key).toBe("binary:/a/b.bin");
    expect(input.data).toEqual({ size: 10, binary: true });
  });

  it("uses the hex view for binary or huge files", () => {
    expect(wantsHexView({ size: 1, binary: true, tooLarge: false })).toBe(true);
    expect(wantsHexView({ size: 1, binary: false, tooLarge: true })).toBe(true);
    expect(wantsHexView({ size: 1, binary: false, tooLarge: false })).toBe(false);
  });

  it("formats sizes", () => {
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(1536)).toBe("1.5 KB");
    expect(formatSize(300 * 1024 * 1024)).toBe("300 MB");
  });

  it("formats media lengths", () => {
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(65.9)).toBe("1:05");
    expect(formatDuration(3723)).toBe("1:02:03");
  });

  it("lets a text editor wrapper take precedence over the image viewer", async () => {
    const offViewers = activateViewers();
    const offWrapper = registerTextEditorWrapper({
      id: "plugin.acme.diagram.canvas",
      matches: (p) => p.endsWith(".diagram.svg"),
      component: () => null,
    });
    try {
      // SVG files open as text with the image viewer beside it; a plugin's wrapper wins over it.
      expect(await resolveFileEditor("/p/icon.svg")).toBeNull();
      expect(await resolveFileEditor("/p/logo.png").then((r) => r?.input.kind)).toBe("image");
      expect(await resolveFileEditor("/p/arch.diagram.svg")).toBeNull();
      // SVG, Markdown, and reStructuredText built-in wrappers all yield to plugin custom editors.
      const offMd = registerTextEditorWrapper({
        id: "plugin.acme.md.preview",
        matches: (p) => p.endsWith(".md"),
        component: () => null,
      });
      const offRst = registerTextEditorWrapper({
        id: "plugin.acme.rst.preview",
        matches: (p) => p.endsWith(".rst"),
        component: () => null,
      });
      const offOptPng = registerTextEditorWrapper({
        id: "plugin.acme.png.opt",
        optionOnly: true,
        matches: (p) => p.endsWith(".png"),
        component: () => null,
      });
      try {
        const wrappers = useTextEditorWrappers.getState().wrappers;
        expect(textEditorWrapperFor(wrappers, "/p/icon.svg")?.id).toBe("viewers.svg");
        expect(textEditorWrapperFor(wrappers, "/p/arch.diagram.svg")?.id).toBe("plugin.acme.diagram.canvas");
        expect(textEditorWrapperFor(wrappers, "/p/README.md")?.id).toBe("plugin.acme.md.preview");
        expect(textEditorWrapperFor(wrappers, "/p/doc.rst")?.id).toBe("plugin.acme.rst.preview");

        // An optionOnly override on a raster image never locks the image out of Image Viewer on normal open.
        setTextEditorWrapperOverride("/p/logo.png", "plugin.acme.png.opt");
        expect(await resolveFileEditor("/p/logo.png").then((r) => r?.input.kind)).toBe("image");

        // Built-in Markdown layout actions disable while a plugin wrapper overrides viewers.markdown,
        // but stay enabled on virtual Git revision Markdown tabs where viewers.markdown remains active.
        _setActiveEditor({ tabId: "tab-md", ctx: { path: "/p/README.md" } } as unknown as TextEditorHandle);
        expect(getAction("markdown.editorOnly")?.enabled?.({ ctx: {} })).toBe(false);
        expect(getAction("markdown.livePreview")?.enabled?.({ ctx: {} })).toBe(false);
        const revHex = Array.from(
          new TextEncoder().encode(JSON.stringify({ repo: "/p", revision: "HEAD", path: "README.md" })),
          (b) => b.toString(16).padStart(2, "0"),
        ).join("");
        _setActiveEditor({
          tabId: "tab-md-rev",
          ctx: { path: `git-revision:${revHex}/README.md`, virtual: true },
        } as unknown as TextEditorHandle);
        expect(getAction("markdown.editorOnly")?.enabled?.({ ctx: {} })).toBe(true);
        _setActiveEditor({ tabId: "tab-md", ctx: { path: "/p/README.md" } } as unknown as TextEditorHandle);
        setTextEditorWrapperOverride("/p/README.md", "viewers.markdown");
        expect(getAction("markdown.editorOnly")?.enabled?.({ ctx: {} })).toBe(true);
        expect(getAction("markdown.livePreview")?.enabled?.({ ctx: {} })).toBe(true);
      } finally {
        _setActiveEditor(null);
        clearTextEditorWrapperOverrides();
        offOptPng();
        offRst();
        offMd();
      }
    } finally {
      offWrapper();
      offViewers();
    }
  });
});

describe("Markdown files follow File Types", () => {
  const types = (patterns: string[], removedPatterns: string[] = []) => ({ patterns, removedPatterns, hashbangs: [] });
  const setFiles = (files: object) =>
    useProject.setState({ project: { root: "/p" } as ProjectInfo, settings: { files } as Settings });
  const toMmd = { fileTypes: { markdown: types(["*.mmd"]) } };

  afterEach(() => useProject.setState({ project: null, settings: null }));

  it.each<[string, object, string, boolean]>([
    ["default .md", {}, "/p/a.md", true],
    ["default .markdown", {}, "/p/a.markdown", true],
    ["default .mdown", {}, "/p/a.mdown", true],
    ["default .mkd", {}, "/p/a.mkd", true],
    ["default .mkdn", {}, "/p/a.mkdn", true],
    ["default .mdwn", {}, "/p/a.mdwn", true],
    ["default .mdx", {}, "/p/a.mdx", true],
    ["upper-case default", {}, "/p/A.MD", true],
    ["no association", {}, "/p/a.mmd", false],
    ["added extension", toMmd, "/p/diagram.mmd", true],
    ["added extension, other case", toMmd, "/p/DIAGRAM.MMD", true],
    ["added file name", { fileTypes: { markdown: types(["NOTES"]) } }, "/p/NOTES", true],
    ["added glob", { fileTypes: { markdown: types(["notes.*"]) } }, "/p/notes.txt", true],
    ["extension given to another language", { fileTypes: { plaintext: types(["*.mmd"]) } }, "/p/a.mmd", false],
    [
      "*.md moved to another language",
      { fileTypes: { markdown: types([], ["*.md"]), plaintext: types(["*.md"]) } },
      "/p/a.md",
      false,
    ],
    ["*.md removed", { fileTypes: { markdown: types([], ["*.md"]) } }, "/p/a.md", false],
    ["*.md removed keeps the others", { fileTypes: { markdown: types([], ["*.md"]) } }, "/p/a.markdown", true],
    ["override to Markdown", { fileTypeOverrides: { "docs/a.txt": "markdown" } }, "/p/docs/a.txt", true],
    ["override outside the project", { fileTypeOverrides: { "/x/a.txt": "markdown" } }, "/x/a.txt", true],
    ["override away from Markdown", { fileTypeOverrides: { "a.md": "plaintext" } }, "/p/a.md", false],
    ["override beats a pattern", { ...toMmd, fileTypeOverrides: { "a.mmd": "plaintext" } }, "/p/a.mmd", false],
  ])("%s", (_name, files, path, expected) => {
    setFiles(files);
    expect(isMarkdownPath(path)).toBe(expected);
  });

  it("updates open tabs only when File Types change", () => {
    const off = activateViewers();
    const wrappers = () => useTextEditorWrappers.getState().wrappers;
    try {
      setFiles({});
      const before = wrappers();
      expect(textEditorWrapperFor(before, "/p/a.mmd")).toBeUndefined();

      setFiles({ autoSave: true });
      expect(wrappers()).toBe(before);

      setFiles(toMmd);
      expect(wrappers()).not.toBe(before);
      expect(textEditorWrapperFor(wrappers(), "/p/a.mmd")?.id).toBe("viewers.markdown");

      setFiles({});
      expect(textEditorWrapperFor(wrappers(), "/p/a.mmd")).toBeUndefined();
    } finally {
      off();
    }
  });

  it("publishes the live text of Markdown documents only", () => {
    const off = activateViewers();
    try {
      const live = editorContributions().find((c) => c.id === "viewers.markdownLive")!;
      const ctx = (language: string, virtual = false): EditorDocContext => ({
        doc: 1,
        path: "/p/a.mmd",
        language,
        uiMode: null,
        readOnly: false,
        virtual,
      });
      expect(live.extensions(ctx("markdown"))).toHaveLength(1);
      expect(live.extensions(ctx("plaintext"))).toHaveLength(0);
      expect(live.extensions(ctx("markdown", true))).toHaveLength(0);
    } finally {
      off();
    }
  });
});

describe("hex model", () => {
  it("decodes base64 and formats bytes", () => {
    expect([...decodeBase64("AAH/")]).toEqual([0, 1, 255]);
    expect(formatOffset(255, 8)).toBe("000000FF");
    expect(offsetDigits(16)).toBe(8);
    expect(offsetDigits(2 ** 36)).toBe(9);
    expect(asciiChar(0x41)).toBe("A");
    expect(asciiChar(0)).toBe(".");
    expect(asciiChar(0x7f)).toBe(".");
  });

  it("slices rows out of loaded pages", () => {
    const total = PAGE_SIZE + 20;
    const pages = new Map([[0, new Uint8Array(PAGE_SIZE).map((_, i) => i % 256)]]);
    expect(rowCount(total)).toBe(PAGE_SIZE / BYTES_PER_ROW + 2);
    expect([...rowBytes(pages, 1, total)!]).toEqual([16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31]);
    expect(rowBytes(pages, PAGE_SIZE / BYTES_PER_ROW, total)).toBeNull();
    pages.set(1, new Uint8Array(20).fill(7));
    expect(rowBytes(pages, PAGE_SIZE / BYTES_PER_ROW + 1, total)!.length).toBe(4);
    expect(pagesForRows(0, PAGE_SIZE / BYTES_PER_ROW)).toEqual([0, 1]);
  });

  it("maps a capped scroll range onto all rows", () => {
    const rows = 50_000_000;
    const top = hexViewport(0, 400, rows, 20);
    expect(top).toEqual({ spacer: MAX_SCROLL_PX, first: 0, shift: 0 });
    const end = hexViewport(MAX_SCROLL_PX - 400, 400, rows, 20);
    expect(end.first).toBe(rows - 20);
    const st = scrollTopForRow(rows / 2, 400, rows, 20);
    expect(Math.abs(hexViewport(st, 400, rows, 20).first - rows / 2)).toBeLessThanOrEqual(1);
    // Small files scroll 1:1.
    expect(hexViewport(45, 400, 100, 20)).toEqual({ spacer: 2000, first: 2, shift: 5 });
  });
});

describe("image zoom", () => {
  it("steps through 100%", () => {
    expect(stepZoom(1, 1)).toBe(1.25);
    expect(stepZoom(0.9, 1)).toBe(1);
    expect(stepZoom(1.1, -1)).toBe(1);
    expect(stepZoom(64, 1)).toBe(64);
  });

  it("fits and starts at actual size when possible", () => {
    expect(fitZoom(200, 100, 100, 100)).toBe(0.5);
    expect(initialZoom(50, 50, 100, 100)).toBe(1);
    expect(initialZoom(400, 100, 100, 100)).toBe(0.25);
    expect(zoomLabel(0.333)).toBe("33%");
  });

  it("keeps the point under the cursor fixed when zooming", () => {
    const v = { z: 1, x: 10, y: 20 };
    const next = zoomAt(v, 2, 110, 70);
    // Image point under (110, 70) before: ((110-10)/1, (70-20)/1) = (100, 50).
    expect(next).toEqual({ z: 2, x: -90, y: -30 });
    expect(next.x + 100 * next.z).toBe(110);
    expect(next.y + 50 * next.z).toBe(70);
  });

  it("zooms a little per wheel notch, however large the delta", () => {
    const PIXEL = 0,
      LINE = 1,
      PAGE = 2;
    // A Windows mouse notch at high pointer speed or display scaling: 94% must not jump to 693%.
    expect(wheelZoomFactor(-200, PIXEL)).toBeCloseTo(Math.exp(0.3));
    expect(wheelZoomFactor(-2000, PIXEL)).toBe(1.5);
    expect(wheelZoomFactor(2000, PIXEL)).toBe(2 / 3);
    expect(wheelZoomFactor(-3, LINE)).toBeCloseTo(Math.exp(0.15));
    expect(wheelZoomFactor(-1, PAGE)).toBeCloseTo(Math.exp(0.15));
    // Trackpad pixel deltas stay continuous.
    expect(wheelZoomFactor(-4, PIXEL)).toBeCloseTo(Math.exp(0.006));
    expect(wheelZoomFactor(0, PIXEL)).toBe(1);
  });
});

it("reopens image, media and hex tabs with the project", () => {
  const off = activateViewers();
  try {
    const { editorKinds } = useContributions.getState();
    for (const kind of [IMAGE_KIND, MEDIA_KIND, BINARY_KIND])
      expect(editorKinds.get(kind)?.restorable, kind).toBe(true);
  } finally {
    off();
  }
});

describe("tab-strip layout actions on an inactive split", () => {
  it("switches Markdown, SVG, and reStructuredText tab layouts by explicit tabId while textEditorActive is false", async () => {
    const off = activateViewers();
    const mdxHandle = { tabId: "tab-mdx", ctx: { path: "/p/guide.mdx" } } as unknown as TextEditorHandle;
    _addEditor(mdxHandle);
    _setActiveEditor(null);
    setContext("textEditorActive", false);
    setContext("markdownDraftTab", null);
    setMarkdownMode("tab-md", "preview");
    svgModes.set("tab-svg", "preview");
    rstModes.set("tab-rst", "preview");
    try {
      // Untargeted actions (Find Action / keybindings) stay disabled while a non-text tab (e.g. Agent) is active.
      expect(isActionEnabled(getAction("markdown.livePreview")!)).toBe(false);
      expect(isActionEnabled(getAction("markdown.editorOnly")!)).toBe(false);
      expect(await executeAction("markdown.livePreview")).toBe(false);

      // Tab-strip buttons pass an explicit `tabId` and must work even when another split owns focus.
      expect(await executeAction("markdown.livePreview", "tab-md")).toBe(true);
      expect(useMarkdownModes.getState().byTab["tab-md"]).toBe("live");

      expect(await executeAction("markdown.editorOnly", "tab-md")).toBe(true);
      expect(useMarkdownModes.getState().byTab["tab-md"]).toBe("editor");

      expect(await executeAction("markdown.editorAndPreview", "tab-svg")).toBe(true);
      expect(svgModes.useModes.getState().byTab["tab-svg"]).toBe("split");

      expect(await executeAction("markdown.editorOnly", "tab-rst")).toBe(true);
      expect(rstModes.useModes.getState().byTab["tab-rst"]).toBe("editor");

      // MDX tabs and SVG/RST tabs still reject Live Preview even with an explicit tabId.
      expect(await executeAction("markdown.livePreview", "tab-mdx")).toBe(false);
      expect(await executeAction("markdown.livePreview", "tab-svg")).toBe(false);
      expect(await executeAction("markdown.livePreview", "tab-rst")).toBe(false);

      // Untargeted draft tabs still work when markdownDraftTab is set.
      setContext("markdownDraftTab", "draft-1");
      expect(isActionEnabled(getAction("markdown.livePreview")!)).toBe(true);
    } finally {
      _removeEditor(mdxHandle);
      setContext("markdownDraftTab", null);
      setContext("textEditorActive", false);
      off();
    }
  });
});
