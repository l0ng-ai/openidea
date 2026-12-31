import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MarketPlugin, PluginFailure, PluginInfo } from "@/bindings";
import { openExternalUrl } from "@/platform/openUrl";
import { writeClipboardText } from "@/platform/clipboard";
import { provideNotificationService, type NotificationService } from "@/workbench/contributions";
import { buildGitHubIssueUrl, buildIssueBody, buildIssueTitle, resolveReportTarget } from "../reportIssue";
import { closePluginIssueReport, openPluginIssueReport, usePluginIssueReport } from "../reportIssueStore";
import { ReportPluginIssueDialogHost } from "../ReportPluginIssueDialog";
import { handlePluginEvent } from "../bridge";
import { PluginsPage } from "../PluginsPage";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { usePlugins } from "../store";

vi.mock("@/platform/openUrl", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/openUrl")>();
  return { ...actual, openExternalUrl: vi.fn().mockResolvedValue(undefined) };
});

vi.mock("@/platform/clipboard", () => ({
  readClipboardPlainText: vi.fn().mockResolvedValue(""),
  readClipboardPng: vi.fn().mockResolvedValue(null),
  writeClipboardText: vi.fn().mockResolvedValue(undefined),
}));

function makeFailure(overrides: Partial<PluginFailure> = {}): PluginFailure {
  return {
    kind: "crash",
    version: "0.2.1",
    summary: "crashed (panic / unreachable)",
    detail: "crashed (panic / unreachable)\npanicked at src/api.rs:42:13: status 502",
    reportable: true,
    ...overrides,
  };
}

function makePlugin(overrides: Partial<PluginInfo> = {}): PluginInfo {
  return {
    id: "guqihao.weread",
    name: "WeRead",
    version: "0.2.1",
    description: "WeRead reader",
    descriptionLocales: {},
    authors: ["guqihao"],
    homepage: "https://github.com/guqihao-7/openidea-weread",
    changeNotes: null,
    changeNotesLocales: {},
    icon: null,
    screenshots: 0,
    javaAgent: null,
    source: "installed",
    path: "/plugins/guqihao.weread",
    enabled: true,
    globalEnabled: true,
    projectOverride: null,
    status: "failed",
    error: "crashed (panic / unreachable)",
    lastFailure: makeFailure(),
    hasCode: true,
    capabilities: [],
    netHosts: [],
    netSettings: [],
    fsReadSettings: [],
    contributions: [],
    activation: [],
    warnings: [],
    stats: {
      activations: 1,
      activationMs: 12,
      calls: 3,
      errors: 3,
      maxCallMs: 5,
      p95CallMs: 4,
      slowCalls: 0,
      crashes: 3,
      reclaims: 0,
    },
    publisher: "guqihao",
    previousVersion: null,
    depends: [],
    dependents: [],
    extensionPoints: [],
    ...overrides,
  };
}

function makeMarketEntry(overrides: Partial<MarketPlugin> = {}): MarketPlugin {
  return {
    id: "guqihao.weread",
    name: "WeRead",
    version: "0.2.1",
    description: "",
    descriptionLocales: {},
    authors: ["guqihao"],
    publisher: "guqihao",
    download: "https://example.com/pkg.oiplugin",
    digest: "blake3:abc",
    capabilities: [],
    engine: "^1.0",
    categories: ["tools"],
    icon: null,
    homepage: "https://docs.weread.example.com",
    repository: "https://github.com/guqihao-7/openidea-weread",
    notes: null,
    notesLocales: {},
    downloads: null,
    rating: null,
    screenshots: null,
    publishedAt: null,
    updatedAt: null,
    featured: false,
    suggest: [],
    depends: [],
    installed: "0.2.1",
    compatible: true,
    publisherName: "guqihao",
    ...overrides,
  };
}

describe("resolveReportTarget", () => {
  it("normalizes GitHub repository URLs (including .git, subpaths, and /issues)", () => {
    for (const url of [
      "https://github.com/guqihao-7/openidea-weread",
      "https://github.com/guqihao-7/openidea-weread/",
      "https://github.com/guqihao-7/openidea-weread.git",
      "https://github.com/guqihao-7/openidea-weread/tree/main/plugin",
      "https://www.github.com/guqihao-7/openidea-weread/issues/new",
    ]) {
      const target = resolveReportTarget({ id: "guqihao.weread", source: "installed", homepage: url }, null);
      expect(target).toEqual({
        kind: "github",
        baseUrl: "https://github.com/guqihao-7/openidea-weread/issues/new",
        displayUrl: "github.com/guqihao-7/openidea-weread",
      });
    }
  });

  it("prefers marketplace repository over a non-GitHub homepage", () => {
    const target = resolveReportTarget(
      { id: "guqihao.weread", source: "installed", homepage: "https://docs.weread.example.com" },
      [makeMarketEntry()],
    );
    expect(target?.kind).toBe("github");
    expect(target?.displayUrl).toBe("github.com/guqihao-7/openidea-weread");
  });

  it("falls back to a generic https homepage when no GitHub repo is present", () => {
    const target = resolveReportTarget(
      { id: "acme.tool", source: "installed", homepage: "https://codeberg.org/acme/tool" },
      null,
    );
    expect(target).toEqual({
      kind: "generic",
      url: "https://codeberg.org/acme/tool",
      displayUrl: "codeberg.org/acme/tool",
    });
  });

  it("returns null for dev/linked plugins and non-https or malformed URLs", () => {
    expect(
      resolveReportTarget({ id: "acme.dev", source: "dev", homepage: "https://github.com/acme/dev" }, null),
    ).toBeNull();
    expect(
      resolveReportTarget({ id: "acme.linked", source: "linked", homepage: "https://github.com/acme/linked" }, null),
    ).toBeNull();
    for (const bad of [
      "http://github.com/a/b",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "mailto:a@b.com",
      " https://github.com/a/b ",
    ]) {
      expect(resolveReportTarget({ id: "acme.bad", source: "installed", homepage: bad }, null)).toBeNull();
    }
  });
});

describe("buildIssueTitle, buildIssueBody, and buildGitHubIssueUrl", () => {
  it("formats sanitized issue markdown without configDir and enforces URL length cap", () => {
    const failure = makeFailure();
    const title = buildIssueTitle("guqihao.weread", failure);
    expect(title).toBe("[Plugin Crash] guqihao.weread 0.2.1: crashed (panic / unreachable)");

    const body = buildIssueBody({
      pluginId: "guqihao.weread",
      failure,
      build: {
        version: "0.9.1",
        build: "abc1234",
        profile: "release",
        os: "macos",
        arch: "aarch64",
        tauri: "2.0",
        updates: true,
      },
      osFallback: "macos",
    });
    expect(body).toContain("0.9.1 (build abc1234, release)");
    expect(body).toContain("macOS aarch64");
    expect(body).toContain("`guqihao.weread` `0.2.1`");
    expect(body).toContain("panicked at src/api.rs:42:13: status 502");

    const hugeBody = buildIssueBody({
      pluginId: "guqihao.weread",
      failure: makeFailure({ detail: "line\n".repeat(1200) }),
      build: null,
      osFallback: "linux",
    });
    const { url, urlTruncated } = buildGitHubIssueUrl(
      "https://github.com/guqihao-7/openidea-weread/issues/new",
      title,
      hugeBody,
      2000,
    );
    expect(urlTruncated).toBe(true);
    expect(url.length).toBeLessThanOrEqual(2000);
    expect(url).toContain("https://github.com/guqihao-7/openidea-weread/issues/new?title=");
  });
});

describe("ReportPluginIssueDialog and failure entry points", () => {
  let notes: Array<Parameters<NotificationService["notify"]>[0]>;

  beforeEach(() => {
    notes = [];
    provideNotificationService({
      notify: (n) => {
        notes.push(n);
      },
      expire: () => {},
    });
    vi.mocked(openExternalUrl).mockClear();
    vi.mocked(writeClipboardText).mockClear();
    closePluginIssueReport();
    usePlugins.setState({ plugins: [], market: [], catalog: [], busy: {}, error: null, loading: false });
  });

  afterEach(() => {
    closePluginIssueReport();
  });

  it("delivers failureNotice even after the plugin status is already failed and opens the confirmation dialog", async () => {
    const user = userEvent.setup();
    const plugin = makePlugin();
    usePlugins.setState({ plugins: [plugin], market: [makeMarketEntry()] });

    handlePluginEvent({
      type: "failureNotice",
      pluginId: plugin.id,
      pluginName: plugin.name,
      disabled: true,
      restoredVersion: null,
      failure: makeFailure(),
    });

    expect(notes).toHaveLength(1);
    expect(notes[0]?.level).toBe("error");
    const reportAction = notes[0]?.actions?.find((a) => a.label === "Report to Author…");
    expect(reportAction).toBeDefined();

    render(<ReportPluginIssueDialogHost />);
    act(() => {
      reportAction!.run();
    });

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("github.com/guqihao-7/openidea-weread")).toBeInTheDocument();

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(textarea.value).toContain("panicked at src/api.rs:42:13: status 502");

    await user.click(screen.getByRole("button", { name: "Copy diagnostic report" }));
    expect(writeClipboardText).toHaveBeenCalledWith(textarea.value);

    await user.click(screen.getByRole("button", { name: "Open on GitHub…" }));
    expect(openExternalUrl).toHaveBeenCalledTimes(1);
    const openedUrl = vi.mocked(openExternalUrl).mock.calls[0]?.[0] ?? "";
    expect(openedUrl.startsWith("https://github.com/guqihao-7/openidea-weread/issues/new?title=")).toBe(true);
    expect(vi.mocked(openExternalUrl).mock.calls[0]?.[1]).toBeUndefined();
    expect(usePluginIssueReport.getState().draft).toBeNull();
  });

  it("shows Report to Author in PluginsPage only for reportable installed plugins with a valid URL", async () => {
    const user = userEvent.setup();
    const reportable = makePlugin();
    const revoked = makePlugin({
      id: "acme.revoked",
      name: "Revoked",
      error: "revoked: malicious",
      lastFailure: null,
    });
    const devPlugin = makePlugin({
      id: "acme.dev",
      name: "Dev Plugin",
      source: "dev",
      lastFailure: makeFailure(),
    });
    const list = [reportable, revoked, devPlugin];
    setPluginsBackend({
      ...createMemoryPluginsBackend(),
      list: async () => ({ plugins: list, activeTheme: null, ui: [] }),
      market: async () => [],
      catalog: async () => [],
    });
    usePlugins.setState({ plugins: list, market: [] });

    render(
      <>
        <PluginsPage />
        <ReportPluginIssueDialogHost />
      </>,
    );

    // Switch to Installed tab and select reportable plugin
    await user.click(screen.getByRole("tab", { name: /Installed/ }));
    const listPane = screen.getByTestId("plugin-list");
    await user.click(await within(listPane).findByText("WeRead"));
    const btn = await screen.findByRole("button", { name: "Report to Author…" });
    await user.click(btn);
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    // Revoked plugin must not show the button
    await user.click(within(listPane).getByText("Revoked"));
    expect(screen.queryByRole("button", { name: "Report to Author…" })).not.toBeInTheDocument();

    // Dev plugin must not show the button
    await user.click(within(listPane).getByText("Dev Plugin"));
    expect(screen.queryByRole("button", { name: "Report to Author…" })).not.toBeInTheDocument();
  });

  it("uses Open Homepage… without query params for non-GitHub destinations", async () => {
    const user = userEvent.setup();
    render(<ReportPluginIssueDialogHost />);
    act(() => {
      openPluginIssueReport({
        pluginId: "acme.tool",
        pluginName: "Acme Tool",
        failure: makeFailure({ kind: "load" }),
        target: { kind: "generic", url: "https://example.org/acme-tool", displayUrl: "example.org/acme-tool" },
      });
    });
    await user.click(screen.getByRole("button", { name: "Open Homepage…" }));
    expect(openExternalUrl).toHaveBeenCalledWith("https://example.org/acme-tool");
  });
});
