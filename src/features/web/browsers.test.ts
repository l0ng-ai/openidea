import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { getAction } from "@/platform/actions";
import * as ipc from "@/platform/ipc";
import type { ProjectInfo, Settings } from "@/platform/ipc";
import { setMachineRoute } from "@/platform/tauriCore";
import { useProject } from "@/platform/project";
import {
  clearTextEditorWrapperOverrides,
  menuGroupItems,
  prepareMenuGroups,
  registerTextEditorWrapper,
  setTextEditorWrapperOverride,
  textEditorWrapperFor,
  useTextEditorWrappers,
} from "@/workbench/contributions";
import {
  _resetBrowsersForTests,
  clearPendingPreviews,
  isHtmlPath,
  isWebPagePath,
  isWebPath,
  isWebResource,
  loadBrowsers,
  requestPreviewOnMount,
  usePendingWebPreview,
  useWebPreview,
} from "./browsers";
import { activate } from "./index";
import { DEFAULT_WEB_SETTINGS, updateWebSettings, useWebSettings, WEB_SETTINGS_KEY } from "./settings";

const types = (patterns: string[], removedPatterns: string[] = []) => ({ patterns, removedPatterns, hashbangs: [] });
const setFiles = (files: object) =>
  useProject.setState({ project: { root: "/p" } as ProjectInfo, settings: { files } as Settings });
const toFoo = { fileTypes: { html: types(["*.foo"]) } };
const movedAway = { fileTypes: { html: types([], ["*.html"]), plaintext: types(["*.html"]) } };

beforeEach(() => {
  _resetBrowsersForTests();
});

afterEach(() => {
  _setActiveEditor(null);
  useProject.setState({ project: null, settings: null });
  clearTextEditorWrapperOverrides();
  clearPendingPreviews();
  useWebPreview.setState({}, true);
  localStorage.clear();
  useWebSettings.setState(DEFAULT_WEB_SETTINGS, true);
  _resetBrowsersForTests();
});

it("requests installed browsers on demand, not when the web feature activates", async () => {
  const tauri = vi.spyOn(ipc, "isTauri").mockReturnValue(true);
  const browsers = vi
    .spyOn(ipc.commands, "webBrowsers")
    .mockResolvedValue({ status: "ok", data: [{ id: "chrome", name: "Chrome" }] as never });
  setMachineRoute(null);
  setFiles({});
  const off = activate();
  try {
    expect(browsers).not.toHaveBeenCalled();
    await prepareMenuGroups("openIn", { paths: ["/p/page.html"], dirs: [false] });
    expect(browsers).toHaveBeenCalledTimes(1);
    await prepareMenuGroups("projectView", { paths: ["/p/page.html"], dirs: [false] });
    expect(browsers).toHaveBeenCalledTimes(1);
    const browser = menuGroupItems("openIn", { paths: ["/p/page.html"], dirs: [false] }).find(
      (i) => "label" in i && i.label === "Browser",
    );
    const labels = (browser as { submenu: { label?: string }[] }).submenu.map((i) => i.label);
    expect(labels).toContain("Chrome");
  } finally {
    off();
    setMachineRoute(null);
    browsers.mockRestore();
    tauri.mockRestore();
  }
});

it("does not request the installed desktop browsers from a paired phone", async () => {
  const tauri = vi.spyOn(ipc, "isTauri").mockReturnValue(true);
  const browsers = vi.spyOn(ipc.commands, "webBrowsers").mockResolvedValue({ status: "ok", data: [] });
  setMachineRoute(() => null);
  try {
    await loadBrowsers();
    expect(browsers).not.toHaveBeenCalled();
  } finally {
    setMachineRoute(null);
    browsers.mockRestore();
    tauri.mockRestore();
  }
});

describe("HTML files follow File Types", () => {
  it.each<[string, object, string, boolean]>([
    ["default .html", {}, "/p/a.html", true],
    ["default .htm", {}, "/p/a.htm", true],
    ["default .xhtml", {}, "/p/a.xhtml", true],
    ["default .shtml", {}, "/p/a.shtml", true],
    ["upper-case default", {}, "/p/A.HTML", true],
    ["no association", {}, "/p/a.foo", false],
    ["a name without a dot", {}, "/p/html", false],
    ["added extension", toFoo, "/p/a.foo", true],
    ["added extension, other case", toFoo, "/p/A.FOO", true],
    ["added file name", { fileTypes: { html: types(["PAGE"]) } }, "/p/PAGE", true],
    ["added glob", { fileTypes: { html: types(["page.*"]) } }, "/p/page.txt", true],
    ["extension given to another language", { fileTypes: { plaintext: types(["*.foo"]) } }, "/p/a.foo", false],
    ["*.html moved to another language", movedAway, "/p/a.html", false],
    ["*.html removed", { fileTypes: { html: types([], ["*.html"]) } }, "/p/a.html", false],
    ["*.html removed keeps the others", { fileTypes: { html: types([], ["*.html"]) } }, "/p/a.htm", true],
    ["override to HTML", { fileTypeOverrides: { "docs/a.txt": "html" } }, "/p/docs/a.txt", true],
    ["override outside the project", { fileTypeOverrides: { "/x/a.txt": "html" } }, "/x/a.txt", true],
    ["override to Django Template", { fileTypeOverrides: { "a.html": "django-html" } }, "/p/a.html", true],
    ["override to Go HTML Template", { fileTypeOverrides: { "a.html": "gohtml" } }, "/p/a.html", true],
    ["override away from HTML", { fileTypeOverrides: { "a.html": "plaintext" } }, "/p/a.html", false],
    ["override beats a pattern", { ...toFoo, fileTypeOverrides: { "a.foo": "plaintext" } }, "/p/a.foo", false],
  ])("%s", (_name, files, path, expected) => {
    setFiles(files);
    expect(isHtmlPath(path)).toBe(expected);
  });

  it.each<[string, object, string, boolean, boolean]>([
    ["default .html", {}, "/p/a.html", true, true],
    ["default .shtml", {}, "/p/a.shtml", true, true],
    ["no association", {}, "/p/a.foo", false, false],
    ["a name without a dot", {}, "/p/html", false, false],
    ["added extension", toFoo, "/p/a.foo", true, true],
    ["override to HTML", { fileTypeOverrides: { "a.txt": "html" } }, "/p/a.txt", true, true],
    ["*.html moved to another language", movedAway, "/p/a.html", false, true],
    ["*.html moved, other case", movedAway, "/p/A.HTML", false, true],
    ["*.html removed", { fileTypes: { html: types([], ["*.html"]) } }, "/p/a.html", false, true],
    ["override away from HTML", { fileTypeOverrides: { "a.html": "plaintext" } }, "/p/a.html", false, true],
    ["override of .shtml", { fileTypeOverrides: { "a.shtml": "php" } }, "/p/a.shtml", false, true],
    [
      "override of another file type",
      { ...toFoo, fileTypeOverrides: { "a.foo": "plaintext" } },
      "/p/a.foo",
      false,
      false,
    ],
  ])("a browser can open: %s", (_name, files, path, html, page) => {
    setFiles(files);
    expect(isHtmlPath(path)).toBe(html);
    expect(isWebPagePath(path)).toBe(page);
    expect(isWebPath(path)).toBe(page);
  });

  it("keeps SVG files openable in a browser, without the page menu item", () => {
    setFiles({});
    expect(isHtmlPath("/p/a.svg")).toBe(false);
    expect(isWebPagePath("/p/a.svg")).toBe(false);
    expect(isWebPath("/p/A.SVG")).toBe(true);
  });

  it("offers a retyped page in the browser menus without the preview", () => {
    setFiles(movedAway);
    const off = activate();
    try {
      const context = { paths: ["/p/a.html"], dirs: [false] };
      const direct = menuGroupItems("projectView", context).filter(
        (i) => "action" in i && i.action === "web.openInBrowser",
      );
      expect(direct).toHaveLength(1);
      const browser = menuGroupItems("openIn", context).find((i) => "label" in i && i.label === "Browser");
      const labels = (browser as { submenu: { label?: string }[] }).submenu.map((i) => i.label);
      expect(labels).toContain("Default Browser");
      expect(labels).not.toContain("Built-in Preview");
    } finally {
      off();
    }
  });

  it("keeps the browser actions and menus available when the editor popup is hidden", () => {
    setFiles({});
    updateWebSettings({ showBrowserPopup: false });
    const off = activate();
    try {
      expect(getAction("web.openInBrowser")).toBeTruthy();
      expect(getAction("web.togglePreview")).toBeTruthy();
      const context = { paths: ["/p/a.html"], dirs: [false] };
      const direct = menuGroupItems("projectView", context).filter(
        (i) => "action" in i && i.action === "web.openInBrowser",
      );
      expect(direct).toHaveLength(1);
      const browser = menuGroupItems("openIn", context).find((i) => "label" in i && i.label === "Browser");
      const labels = (browser as { submenu: { label?: string }[] }).submenu.map((i) => i.label);
      expect(labels).toContain("Default Browser");
      expect(labels).toContain("Built-in Preview");
    } finally {
      off();
    }
  });

  it("follows the browser popup setting saved by another window", () => {
    const off = activate();
    try {
      localStorage.setItem(WEB_SETTINGS_KEY, JSON.stringify({ showBrowserPopup: false }));
      window.dispatchEvent(new StorageEvent("storage", { key: WEB_SETTINGS_KEY }));
      expect(useWebSettings.getState().showBrowserPopup).toBe(false);
      localStorage.setItem(WEB_SETTINGS_KEY, JSON.stringify({ showBrowserPopup: true }));
      window.dispatchEvent(new StorageEvent("storage", { key: WEB_SETTINGS_KEY }));
      expect(useWebSettings.getState().showBrowserPopup).toBe(true);
    } finally {
      off();
    }
  });

  it("updates open tabs only when File Types change", () => {
    const off = activate();
    const wrappers = () => useTextEditorWrappers.getState().wrappers;
    try {
      setFiles({});
      const before = wrappers();
      expect(textEditorWrapperFor(before, "/p/a.foo")).toBeUndefined();

      setFiles({ autoSave: true });
      expect(wrappers()).toBe(before);

      setFiles(toFoo);
      expect(wrappers()).not.toBe(before);
      expect(textEditorWrapperFor(wrappers(), "/p/a.foo")?.id).toBe("web.html");

      setFiles(movedAway);
      expect(textEditorWrapperFor(wrappers(), "/p/a.html")).toBeUndefined();
    } finally {
      off();
    }
  });

  it("yields to a default-priority plugin split custom editor for HTML files", () => {
    setFiles({});
    const offWeb = activate();
    const offPlugin = registerTextEditorWrapper({
      id: "plugin.acme.html-inspector",
      matches: (p) => p.endsWith(".html"),
      component: () => null,
    });
    try {
      const wrappers = useTextEditorWrappers.getState().wrappers;
      expect(textEditorWrapperFor(wrappers, "/p/index.html")?.id).toBe("plugin.acme.html-inspector");
      expect(textEditorWrapperFor(wrappers, "/p/other.htm")?.id).toBe("web.html");
    } finally {
      offPlugin();
      offWeb();
    }
  });

  it("switches back to web.html when Built-in Preview is toggled while a plugin wrapper is active", async () => {
    setFiles({});
    const offWeb = activate();
    const offPlugin = registerTextEditorWrapper({
      id: "plugin.acme.html-inspector",
      matches: (p) => p.endsWith(".html"),
      component: () => null,
    });
    _setActiveEditor({ tabId: "tab-html", ctx: { path: "/p/index.html" } } as unknown as TextEditorHandle);
    try {
      const action = getAction("web.togglePreview")!;
      // Even if preview state was previously true for this tab, toggled is false while the plugin wrapper is active.
      useWebPreview.setState({ "tab-html": true });
      expect(action.toggled?.()).toBe(false);

      // Running Built-in Preview switches the override to web.html and ensures preview stays on.
      await action.run({ ctx: {} });
      const { wrappers, overrides } = useTextEditorWrappers.getState();
      expect(textEditorWrapperFor(wrappers, "/p/index.html", false, overrides)?.id).toBe("web.html");
      expect(useWebPreview.getState()["tab-html"]).toBe(true);
      expect(action.toggled?.()).toBe(true);

      // Running it again while web.html is active toggles preview off.
      await action.run({ ctx: {} });
      expect(useWebPreview.getState()["tab-html"]).toBe(false);
      expect(action.toggled?.()).toBe(false);

      // Switching away from web.html or changing projects clears stale pending preview entries.
      requestPreviewOnMount("/p/index.html");
      expect(usePendingWebPreview.getState()["/p/index.html"]).toBe(true);
      setTextEditorWrapperOverride("/p/index.html", "plugin.acme.html-inspector");
      expect(usePendingWebPreview.getState()["/p/index.html"]).toBeUndefined();

      requestPreviewOnMount("/p/other.html");
      useProject.setState({ project: { root: "/other-project" } as ProjectInfo, settings: {} as Settings });
      expect(usePendingWebPreview.getState()["/p/other.html"]).toBeUndefined();
    } finally {
      offPlugin();
      offWeb();
    }
  });
  it("reflects the configured default browser in Open In › Browser and keeps all detected browsers listed", async () => {
    const tauri = vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    const browsers = vi.spyOn(ipc.commands, "webBrowsers").mockResolvedValue({
      status: "ok",
      data: [
        { id: "chrome", name: "Chrome", executable: "/usr/bin/google-chrome" },
        { id: "firefox", name: "Firefox", executable: "/usr/bin/firefox" },
      ],
    });
    setMachineRoute(null);
    setFiles({});
    updateWebSettings({ defaultBrowser: { mode: "detected", browserId: "chrome" } });
    const off = activate();
    try {
      await prepareMenuGroups("openIn", { paths: ["/p/page.html"], dirs: [false] });
      const browser = menuGroupItems("openIn", { paths: ["/p/page.html"], dirs: [false] }).find(
        (i) => "label" in i && i.label === "Browser",
      );
      const labels = (browser as { submenu: { label?: string }[] }).submenu.map((i) => i.label);
      expect(labels).toContain("Default Browser (Chrome)");
      expect(labels).toContain("Chrome");
      expect(labels).toContain("Firefox");
    } finally {
      off();
      setMachineRoute(null);
      browsers.mockRestore();
      tauri.mockRestore();
    }
  });
});

describe("web resources", () => {
  it("are what a page loads, so the built-in preview reloads for them only", () => {
    for (const path of ["/p/index.html", "/p/app.css", "/p/main.js", "/p/data.json", "/p/logo.svg", "/p/a.woff2"])
      expect(isWebResource(path), path).toBe(true);
    for (const path of ["/p/notes.txt", "/p/README.md", "/p/src/Main.java"])
      expect(isWebResource(path), path).toBe(false);
  });
});
