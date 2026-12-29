import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CatalogPlugin, MarketPlugin, PluginInfo } from "@/bindings";
import { setLocale } from "@/platform/i18n";
import { setPluginsBackend, createMemoryPluginsBackend } from "../backend";
import { usePlugins } from "../store";
import { PluginsPage } from "../PluginsPage";
import { loadPluginMarkdown, localizePluginText } from "../pluginMarkdown";
import { renderPluginMarkdown } from "../pluginMarkdownParser";

const openExternalMock = vi.fn().mockResolvedValue(undefined);
vi.mock("@/platform/openUrl", () => ({
  openExternalUrl: (...args: unknown[]) => openExternalMock(...args),
}));

function makePlugin(overrides: Partial<PluginInfo> = {}): PluginInfo {
  return {
    id: "acme.demo",
    name: "Demo Plugin",
    version: "1.0.0",
    description: "Plain description.",
    descriptionLocales: {},
    authors: ["Acme"],
    homepage: null,
    changeNotes: null,
    changeNotesLocales: {},
    icon: null,
    javaAgent: null,
    source: "installed",
    path: "/plugins/acme.demo",
    enabled: true,
    status: "static",
    error: null,
    hasCode: false,
    capabilities: [],
    netHosts: [],
    netSettings: [],
    fsReadSettings: [],
    contributions: [],
    activation: [],
    warnings: [],
    stats: {
      activations: 0,
      activationMs: 0,
      calls: 0,
      errors: 0,
      maxCallMs: 0,
      p95CallMs: 0,
      slowCalls: 0,
      crashes: 0,
      reclaims: 0,
    },
    publisher: null,
    previousVersion: null,
    depends: [],
    dependents: [],
    extensionPoints: [],
    ...overrides,
  };
}

function makeCatalog(overrides: Partial<CatalogPlugin> = {}): CatalogPlugin {
  return {
    id: "acme.catalog",
    name: "Catalog Plugin",
    version: "1.0.0",
    description: "## Features\n\n- Fast\n- Safe",
    descriptionLocales: { "zh-CN": "## 功能\n\n- 快速\n- 安全" },
    authors: ["Acme"],
    homepage: null,
    changeNotes: "### 1.0.0\n\n- Initial release",
    changeNotesLocales: { "zh-CN": "### 1.0.0\n\n- 首次发布" },
    icon: null,
    path: "/catalog/acme.catalog",
    hasCode: false,
    capabilities: [],
    contributions: [],
    problem: null,
    ...overrides,
  };
}

function makeMarket(overrides: Partial<MarketPlugin> = {}): MarketPlugin {
  return {
    id: "acme.market",
    name: "Market Plugin",
    version: "2.0.0",
    description: "See [docs](https://example.com/docs).",
    descriptionLocales: { "zh-CN": "查看 [文档](https://example.com/zh)。" },
    authors: ["Acme"],
    publisher: "acme",
    publisherName: "Acme",
    download: "https://example.com/acme.market-2.0.0.oiplugin",
    digest: "abc",
    capabilities: [],
    engine: "^1.18",
    categories: ["tools"],
    icon: null,
    homepage: null,
    notes: "- Added **Markdown** support",
    notesLocales: { "zh-CN": "- 新增 **Markdown** 支持" },
    downloads: 100,
    featured: false,
    suggest: [],
    installed: null,
    compatible: true,
    ...overrides,
  };
}

describe("renderPluginMarkdown", () => {
  it("renders headings, lists, code blocks, and safe links", () => {
    const md = [
      "## Overview",
      "",
      "- Feature **one**",
      "- Feature `two`",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "Read [the guide](https://example.com/guide).",
    ].join("\n");
    const html = renderPluginMarkdown(md);
    const root = document.createElement("div");
    root.innerHTML = html;

    expect(root.querySelector("h2")?.textContent).toBe("Overview");
    expect(root.querySelectorAll("ul > li")).toHaveLength(2);
    expect(root.querySelector("strong")?.textContent).toBe("one");
    expect(root.querySelector("pre > code")?.textContent).toContain("const x = 1;");
    const link = root.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.com/guide");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("strips scripts, event handlers, javascript links, and external resources", () => {
    const hostile = [
      "<script>window.__xss = 1</script>",
      "",
      '<img src="https://evil.example/tracker.png" onerror="alert(1)" />',
      "",
      "![badge](https://img.shields.io/badge/test-blue.svg)",
      "",
      '<a href="javascript:alert(1)">bad</a>',
      '<a href="file:///etc/passwd">local</a>',
      '<div style="background:url(https://evil.example/bg.png)" onclick="alert(1)">text</div>',
      '<iframe src="https://evil.example/frame"></iframe>',
      "<style>body { display: none; }</style>",
      '<video src="https://evil.example/v.mp4"></video>',
    ].join("\n");
    const html = renderPluginMarkdown(hostile);
    const root = document.createElement("div");
    root.innerHTML = html;

    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("iframe")).toBeNull();
    expect(root.querySelector("style")).toBeNull();
    expect(root.querySelector("video")).toBeNull();
    for (const a of root.querySelectorAll("a")) {
      expect(a.getAttribute("href")).toBeNull();
    }
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("evil.example");
    expect(html).not.toContain("shields.io");
    expect(root.textContent).toContain("text");
  });

  it("preserves single-line and multi-line plain text compatibility", () => {
    const single = renderPluginMarkdown("Counts and transforms words.");
    expect(single.trim()).toBe("<p>Counts and transforms words.</p>");

    const multi = renderPluginMarkdown("0.3.0 — tree view\n0.2.0 — edits\n0.1.0 — initial");
    const root = document.createElement("div");
    root.innerHTML = multi;
    expect(root.querySelectorAll("br")).toHaveLength(2);
    expect(root.textContent).toContain("0.3.0 — tree view");
    expect(root.textContent).toContain("0.1.0 — initial");
  });
});

describe("localizePluginText", () => {
  it("picks exact tag, language tag, and falls back to English base", () => {
    const locales = { "zh-CN": "简体", fr: "Français" };
    expect(localizePluginText("English", locales, "en")).toBe("English");
    expect(localizePluginText("English", locales, "zh")).toBe("简体");
    expect(localizePluginText("English", locales, "fr")).toBe("Français");
    expect(localizePluginText("English", locales, "ko")).toBe("English");
    expect(localizePluginText("English", {}, "zh")).toBe("English");
    expect(localizePluginText(null, locales, "ko")).toBeNull();
  });
});

describe("PluginsPage Markdown and locale switching", () => {
  beforeEach(async () => {
    openExternalMock.mockClear();
    await loadPluginMarkdown();
    await setLocale("en");
    usePlugins.setState({
      plugins: [],
      catalog: [],
      market: null,
      marketUrl: null,
      marketError: null,
      loaded: false,
      loading: false,
      installing: false,
      error: null,
      catalogError: null,
      busy: {},
      ui: [],
    });
  });

  afterEach(async () => {
    await setLocale("en");
  });

  it("renders Markdown Overview and What's New and switches with UI locale", async () => {
    const user = userEvent.setup();
    setPluginsBackend(
      createMemoryPluginsBackend([
        makePlugin({
          description: "## Features\n\n- **Fast** search\n- See [docs](https://example.com/en)",
          descriptionLocales: {
            "zh-CN": "## 功能\n\n- **快速** 搜索\n- 查看 [文档](https://example.com/zh)",
          },
          changeNotes: "### 1.0.0\n\n- Added `markdown` rendering",
          changeNotesLocales: {
            "zh-CN": "### 1.0.0\n\n- 支持 `markdown` 渲染",
          },
        }),
      ]),
    );
    render(<PluginsPage initialTab="installed" />);
    await screen.findByRole("heading", { level: 2, name: "Demo Plugin" });

    // Default English Markdown rendering in Overview
    expect(screen.getByRole("heading", { level: 2, name: "Features" })).toBeInTheDocument();
    const enLink = screen.getByRole("link", { name: "docs" });
    expect(enLink).toHaveAttribute("href", "https://example.com/en");
    await user.click(enLink);
    expect(openExternalMock).toHaveBeenCalledWith("https://example.com/en");

    // Switch UI language to Simplified Chinese
    await act(async () => {
      await setLocale("zh");
    });
    expect(screen.getByRole("heading", { level: 2, name: "功能" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "文档" })).toHaveAttribute("href", "https://example.com/zh");

    // Switch to What's New tab (localized to "新功能" in zh) — shows Chinese release notes
    await user.click(screen.getByRole("tab", { name: "新功能" }));
    expect(screen.getByText(/支持/)).toBeInTheDocument();
    expect(screen.getByText("markdown").tagName).toBe("CODE");

    // Unsupported language falls back to English
    await act(async () => {
      await setLocale("fr");
    });
    expect(screen.getByText(/Added/)).toBeInTheDocument();
  });

  it("renders localized Markdown for catalog and marketplace plugins too", async () => {
    const user = userEvent.setup();
    const backend = createMemoryPluginsBackend([], [makeCatalog()]);
    backend.marketUrl = async () => "https://example.com/index.json";
    backend.market = async () => [makeMarket()];
    setPluginsBackend(backend);

    render(<PluginsPage initialTab="marketplace" />);
    await screen.findByRole("heading", { level: 2, name: "Market Plugin" });

    expect(screen.getByRole("link", { name: "docs" })).toBeInTheDocument();
    await act(async () => {
      await setLocale("zh");
    });
    await waitFor(() => expect(screen.getByRole("link", { name: "文档" })).toBeInTheDocument());

    await user.click(screen.getByRole("tab", { name: "新功能" }));
    expect(screen.getByText("Markdown").tagName).toBe("STRONG");
    expect(screen.getByText(/新增/)).toBeInTheDocument();
  });

  it("renders localized Markdown for local catalog plugins", async () => {
    const user = userEvent.setup();
    setPluginsBackend(createMemoryPluginsBackend([], [makeCatalog()]));

    render(<PluginsPage initialTab="marketplace" />);
    await screen.findByRole("heading", { level: 2, name: "Catalog Plugin" });

    expect(screen.getByRole("heading", { level: 2, name: "Features" })).toBeInTheDocument();
    await act(async () => {
      await setLocale("zh");
    });
    expect(screen.getByRole("heading", { level: 2, name: "功能" })).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "新功能" }));
    expect(screen.getByText("首次发布")).toBeInTheDocument();
  });
});
