import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ToolInfo } from "@/bindings";
import * as messages from "@/workbench/messages";
import { useFormFactor } from "@/platform/formFactor";
import { SheetNavContext, type SheetNav } from "@/ui";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  provideNotificationService,
  SettingsPageFocusContext,
  type NotificationService,
} from "@/workbench/contributions";
import { useTasks } from "@/workbench/tasks";
import { MemoryToolsBackend, sampleTools, setToolsBackend } from "../backend";
import {
  cancelInstall,
  installTool,
  loadToolUpdates,
  publishToolUpdates,
  refreshTools,
  syncToolsAcrossWindows,
  uninstallTool,
  UPDATES_EVERY_MS,
  useTools,
} from "../store";
import { useToolUpdates } from "@/workbench/contributions";
import { filterLanguages, groupByLanguage, LanguageServersPage } from "../LanguageServersPage";
import { installMissingServerPrompts, installServerWarningPrompts, missingKey, promptInstall } from "../missing";
import { resetTestForm, stagedFor, TestSettingsForm } from "./settingsForm";

type Note = Parameters<NotificationService["notify"]>[0];
const focusConsume = vi.fn();
const FOCUS_CONTEXT = { focus: "pyrefly", consume: focusConsume } as const;
let notes: Note[];
let backend: MemoryToolsBackend;

beforeEach(() => {
  notes = [];
  focusConsume.mockClear();
  provideNotificationService({ notify: (n) => void notes.push(n) });
  backend = new MemoryToolsBackend(sampleTools(), 1);
  setToolsBackend(backend);
  useTools.setState({
    tools: [],
    loaded: false,
    loading: false,
    error: null,
    jobs: {},
    logs: {},
    updates: {},
    checkingUpdates: false,
    updatesChecked: false,
  });
});

afterEach(() => setToolsBackend(null));

describe("tool updates (#7365)", () => {
  afterEach(() => localStorage.removeItem("openidea.tools.updates.v1"));

  it("looks once a day, shows the last lookup meanwhile, and publishes it to the workbench", async () => {
    let stop = publishToolUpdates();
    backend.available = [{ name: "rust-analyzer", current: "1.0", latest: "1.1" }];
    const updates = vi.spyOn(backend, "updates");
    await loadToolUpdates(1_000);
    expect(updates).toHaveBeenCalledTimes(1);
    expect(useToolUpdates.getState().latest).toEqual({ "rust-analyzer": "1.1" });

    // Another window starting within the day: the stored result, no lookup.
    stop();
    useTools.setState({ updates: {} });
    useToolUpdates.setState({ latest: {} });
    stop = publishToolUpdates();
    const at = JSON.parse(localStorage.getItem("openidea.tools.updates.v1")!).at as number;
    await loadToolUpdates(at + UPDATES_EVERY_MS - 1);
    expect(updates).toHaveBeenCalledTimes(1);
    expect(useToolUpdates.getState().latest).toEqual({ "rust-analyzer": "1.1" });

    // Installing the update drops it, from the stored copy too.
    await refreshTools();
    expect(useToolUpdates.getState().canInstall["rust-analyzer"]).toBe(true);
    expect(useToolUpdates.getState().canInstall["solargraph"]).toBe(false);
    await installTool("rust-analyzer");
    expect(useToolUpdates.getState().latest).toEqual({});
    expect(JSON.parse(localStorage.getItem("openidea.tools.updates.v1")!).updates).toEqual([]);

    await loadToolUpdates(at + UPDATES_EVERY_MS);
    expect(updates).toHaveBeenCalledTimes(2);
    stop();
  });
});

describe("tools across windows (#7742)", () => {
  afterEach(() => {
    localStorage.removeItem("openidea.tools.updates.v1");
    localStorage.removeItem("openidea.tools.changed.v1");
  });

  it("clears only the installed update in the shared cache from standalone Settings", async () => {
    const updated = { name: "rust-analyzer", current: "0.9", latest: "1.0.0" };
    const other = { name: "gopls", current: "1.0", latest: "1.1" };
    const key = "openidea.tools.updates.v1";
    // Settings has no workbench publisher. Another window has also found an update for gopls.
    useTools.setState({ updates: { [updated.name]: updated } });
    localStorage.setItem(key, JSON.stringify({ at: 123, updates: [updated, other] }));

    expect(await installTool(updated.name)).toMatchObject({ version: updated.latest });
    expect(useTools.getState().updates[updated.name]).toBeUndefined();
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ at: 123, updates: [other] });
  });

  it("reads the tools and updates again after another window installed one", async () => {
    const stop = syncToolsAcrossWindows();
    useTools.setState({ updates: { gopls: { name: "gopls", current: "1.0", latest: "1.1" } } });
    const list = vi.spyOn(backend, "list");
    // The other window stored its updates without gopls and announced the install.
    localStorage.setItem("openidea.tools.updates.v1", JSON.stringify({ at: 1, updates: [] }));
    window.dispatchEvent(new StorageEvent("storage", { key: "openidea.tools.updates.v1" }));
    window.dispatchEvent(new StorageEvent("storage", { key: "openidea.tools.changed.v1" }));
    expect(useTools.getState().updates).toEqual({});
    await waitFor(() => expect(list).toHaveBeenCalled());
    stop();
  });

  it("tells the other windows when a tool is installed or uninstalled", async () => {
    await refreshTools();
    const set = vi.spyOn(Storage.prototype, "setItem");
    await installTool("gopls");
    expect(set).toHaveBeenCalledWith("openidea.tools.changed.v1", expect.any(String));
    set.mockClear();
    await uninstallTool("gopls");
    expect(set).toHaveBeenCalledWith("openidea.tools.changed.v1", expect.any(String));
    set.mockRestore();
  });
});

describe("Node.js for IDE tools", () => {
  beforeEach(async () => {
    const base = backend.tools.find((t) => t.name === "vtsls")!;
    backend.tools = [
      { ...base, name: "pyright", displayName: "Pyright", languages: ["python"], nodeDownload: { reason: "missing" } },
      {
        ...base,
        name: "yaml-language-server",
        displayName: "YAML",
        languages: ["yaml"],
        nodeDownload: { reason: "missing" },
      },
      { ...base, name: "node-runtime", displayName: "Node.js (IDE tools)", kind: "cli", languages: [] },
    ];
    await refreshTools();
  });

  afterEach(() => {
    if (vi.isMockFunction(messages.ask)) vi.mocked(messages.ask).mockRestore();
    if (vi.isMockFunction(messages.confirm)) vi.mocked(messages.confirm).mockRestore();
  });

  it("keeps the current Node available when installing a newer package", async () => {
    backend.tools[1]!.nodeDownload = { reason: "upgrade", found: "20.19.0", required: ">=22.13" };
    const ask = vi.spyOn(messages, "ask").mockResolvedValue({ button: "current", checked: false });
    const install = vi.spyOn(backend, "install");
    await installTool("yaml-language-server");
    expect(ask.mock.calls[0]?.[0].body).toContain("YAML needs Node.js 22.13+. Found 20.19.0.");
    expect(install.mock.calls.map(([name]) => name)).toEqual(["yaml-language-server"]);
  });

  it("offers a removed runtime without matching the language server diagnostic", async () => {
    backend.tools[0]!.status = "installed";
    const off = installMissingServerPrompts();
    try {
      emitLocalIdeEvent({
        type: "languageServer",
        name: "pyright",
        server: 1,
        status: "misconfigured",
        message: "runtime unavailable",
      });
      await waitFor(() => expect(notes.at(-1)?.key).toBe(missingKey("node-runtime")));
    } finally {
      off();
    }
  });

  it("asks once and continues both waiting installs with the same download", async () => {
    const confirm = vi.spyOn(messages, "confirm").mockResolvedValue(true);
    const install = backend.install.bind(backend);
    const calls = vi.spyOn(backend, "install").mockImplementation(async (...args) => {
      const result = await install(...args);
      if (args[0] === "node-runtime") {
        for (const tool of backend.tools) delete tool.nodeDownload;
      }
      return result;
    });
    const results = await Promise.all([installTool("pyright"), installTool("yaml-language-server")]);
    expect(results.map((tool) => tool?.status)).toEqual(["installed", "installed"]);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringContaining("Pyright") }),
    );
    expect(calls.mock.calls.map(([name]) => name)).toEqual(["node-runtime", "pyright", "yaml-language-server"]);
  });

  it("does not download again what another window downloaded during the question", async () => {
    vi.spyOn(messages, "confirm").mockImplementation(async () => {
      for (const tool of backend.tools) delete tool.nodeDownload;
      return true;
    });
    const install = vi.spyOn(backend, "install");
    await installTool("pyright");
    expect(install.mock.calls.map(([name]) => name)).toEqual(["pyright"]);
  });

  it("explains the download in the missing server notice and respects a refusal", async () => {
    vi.spyOn(messages, "confirm").mockResolvedValue(false);
    const install = vi.spyOn(backend, "install");
    expect(await promptInstall("pyright")).toBe(true);
    expect(notes.at(-1)?.body).toContain("Node.js");
    expect(await installTool("pyright")).toBeNull();
    expect(install).not.toHaveBeenCalled();
    expect(useTools.getState().jobs).toEqual({});
  });

  it("does not start npm after a download failure", async () => {
    vi.spyOn(messages, "confirm").mockResolvedValue(true);
    backend.failNext = "node-runtime";
    const install = vi.spyOn(backend, "install");
    expect(await installTool("pyright")).toBeNull();
    expect(install.mock.calls.map(([name]) => name)).toEqual(["node-runtime"]);
    expect(notes.at(-1)?.level).toBe("error");
  });
});

describe("tools store", () => {
  it("installs, streams progress, restarts servers and notifies", async () => {
    await refreshTools();
    const seen: Array<number | null> = [];
    const unsub = useTools.subscribe((s) => {
      const j = s.jobs["gopls"];
      if (j) seen.push(j.fraction);
    });
    const info = await installTool("gopls");
    unsub();
    expect(info?.status).toBe("installed");
    expect(seen).toContain(0.5);
    expect(useTools.getState().jobs["gopls"]).toBeUndefined();
    expect(useTools.getState().logs["gopls"]?.lines.at(-1)).toContain("installed");
    expect(backend.restarted).toEqual(["gopls"]);
    expect(notes.at(-1)).toMatchObject({
      level: "info",
      title: "gopls installed",
    });
    expect(useTasks.getState().tasks.find((t) => t.id === "tools:gopls")?.done ?? true).toBe(true);
  });

  it("deduplicates concurrent installs of one tool", async () => {
    await refreshTools();
    const a = installTool("vtsls");
    const b = installTool("vtsls");
    expect(a).toBe(b);
    await a;
  });

  it("reports failures with a details action", async () => {
    await refreshTools();
    backend.failNext = "gopls";
    expect(await installTool("gopls")).toBeNull();
    expect(notes.at(-1)).toMatchObject({
      level: "error",
      title: "Failed to install gopls",
    });
    expect(notes.at(-1)?.actions?.[0]?.label).toBe("Show details");
    expect(useTools.getState().logs["gopls"]?.error).toContain("failed");
  });

  it("cancels quietly", async () => {
    backend.stepMs = 20;
    await refreshTools();
    const p = installTool("gopls");
    cancelInstall("gopls");
    expect(await p).toBeNull();
    expect(notes.filter((n) => n.level === "error")).toHaveLength(0);
    expect(useTools.getState().tools.find((t) => t.name === "gopls")?.status).toBe("missing");
  });

  it("installs one at a time; one cancelled while it waits never starts", async () => {
    backend.stepMs = 10;
    await refreshTools();
    const install = vi.spyOn(backend, "install");
    const first = installTool("gopls");
    const queued = installTool("vtsls");
    expect(useTasks.getState().tasks.find((t) => t.id === "tools:vtsls")).toMatchObject({ queued: true });
    cancelInstall("vtsls");
    expect(useTasks.getState().tasks.find((t) => t.id === "tools:vtsls")).toBeUndefined();
    expect(await queued).toBeNull();
    expect(useTools.getState().logs["vtsls"]?.error).toBe("Cancelled");
    expect((await first)?.status).toBe("installed");
    expect(install.mock.calls.map((c) => c[0])).toEqual(["gopls"]);
    expect(notes.filter((n) => n.level === "error")).toHaveLength(0);
  });

  it("uninstalls", async () => {
    await refreshTools();
    expect(await uninstallTool("rust-analyzer")).toBe(true);
    expect(useTools.getState().tools.find((t) => t.name === "rust-analyzer")?.status).toBe("missing");
  });

  it("groups tools by language and filters by text and missing tools", () => {
    const langs = groupByLanguage(sampleTools());
    expect(langs.map((l) => l.name)).toEqual([
      "C",
      "C++",
      "Go",
      "JavaScript",
      "Kotlin",
      "Python",
      "Ruby",
      "Rust",
      "TypeScript",
      "Zig",
    ]);
    const go = langs.find((l) => l.name === "Go")!;
    expect(go.tools.map((t) => t.name)).toEqual(["gopls", "delve"]);
    expect(go.state).toBe("none");
    expect(go.missing.map((t) => t.name)).toEqual(["gopls", "delve"]);
    // One installed server is enough; the missing alternative isn't offered.
    expect(langs.find((l) => l.name === "TypeScript")).toMatchObject({
      state: "ready",
      missing: [],
    });
    // Rust has its server; only the debugger is missing.
    expect(langs.find((l) => l.name === "Rust")!.missing.map((t) => t.name)).toEqual(["codelldb"]);
    // The first installable of interchangeable servers.
    expect(langs.find((l) => l.name === "Python")!.missing.map((t) => t.name)).toEqual(["basedpyright"]);

    expect(filterLanguages(langs, "dlv", false).map((l) => l.name)).toEqual(["Go"]);
    expect(filterLanguages(langs, "codelldb", false).map((l) => l.name)).toEqual(["C++", "C", "Rust"]);
    expect(filterLanguages(langs, "", true).map((l) => l.name)).not.toContain("TypeScript");
  });

  it("sorts language labels using the supplied locale", () => {
    const tools = [{ ...sampleTools()[0]!, languages: ["Ö Language", "Z Language"] }];
    expect(groupByLanguage(tools, "en-US").map((language) => language.name)).toEqual(["Ö Language", "Z Language"]);
    expect(groupByLanguage(tools, "sv-SE").map((language) => language.name)).toEqual(["Z Language", "Ö Language"]);
  });

  it("still reports a missing Python analyzer when Ruff and refactorings are installed", () => {
    const python = sampleTools().filter((t) => t.languages.includes("Python"));
    const template = python[0]!;
    const supplemental = [
      { ...template, name: "ruff", alternatives: [], status: "onPath" as const },
      { ...template, name: "pylsp", alternatives: [], companion: true, status: "installed" as const },
    ];
    const entry = groupByLanguage([...python, ...supplemental])[0]!;
    expect(entry.missing.map((t) => t.name)).toEqual(["basedpyright"]);
    expect(
      groupByLanguage([
        ...python.map((t) => (t.name === "pyright" ? { ...t, status: "onPath" as const } : t)),
        ...supplemental,
      ])[0]!.missing,
    ).toEqual([]);
  });

  it("keeps a language's standalone primary server when a shared server has alternatives from another language", () => {
    const template = sampleTools().find((t) => t.name === "vtsls")!;
    const yamlPrimary = {
      ...template,
      name: "yaml-language-server",
      displayName: "yaml-language-server",
      command: "yaml-language-server",
      languages: ["YAML"],
      alternatives: [],
      status: "installed" as const,
    };
    const phpShared = {
      ...template,
      name: "phpantom",
      displayName: "PHPantom",
      command: "phpantom",
      languages: ["PHP", "YAML"],
      alternatives: ["intelephense", "phpactor", "phpantom"],
      status: "missing" as const,
    };
    const yamlReady = groupByLanguage([yamlPrimary, phpShared]).find((e) => e.name === "YAML")!;
    expect(yamlReady).toMatchObject({ state: "ready", missing: [] });

    const yamlMissing = groupByLanguage([{ ...yamlPrimary, status: "missing" as const }, phpShared]).find(
      (e) => e.name === "YAML",
    )!;
    expect(yamlMissing.state).toBe("none");
    expect(yamlMissing.missing.map((t) => t.name)).toEqual(["yaml-language-server"]);
  });

  it("requires both Vue servers even with an installed linter", () => {
    const template = sampleTools().find((t) => t.name === "vtsls")!;
    const vuePrimary = {
      ...template,
      name: "vue-language-server",
      displayName: "Vue Language Server",
      command: "vue-language-server",
      languages: ["Vue"],
      alternatives: [],
      status: "installed" as const,
    };
    const vtslsShared = {
      ...template,
      name: "vtsls",
      languages: ["TypeScript", "Vue"],
      alternatives: ["vtsls", "typescript-language-server"],
      status: "missing" as const,
    };
    const vue = (server: typeof template, ts: typeof template) =>
      groupByLanguage([server, ts, { ...vuePrimary, name: "eslint" }]).find((e) => e.name === "Vue")!;
    const installed = { ...vtslsShared, status: "installed" as const };
    const missing = { ...vuePrimary, status: "missing" as const };
    expect(vue(vuePrimary, vtslsShared)).toMatchObject({ state: "partial", missing: [vtslsShared] });
    expect(vue(missing, installed)).toMatchObject({ state: "partial", missing: [missing] });
    expect(vue(missing, vtslsShared)).toMatchObject({ state: "none", missing: [missing, vtslsShared] });
    expect(vue(vuePrimary, installed)).toMatchObject({ state: "ready", missing: [] });
  });

  it("needs neither Vue server while the fallback serves Vue", () => {
    const template = { ...sampleTools().find((t) => t.name === "vtsls")!, status: "missing" as const };
    const chain = ["vue-language-server", "web-ls"];
    const volar = { ...template, name: "vue-language-server", languages: ["Vue"], alternatives: chain };
    const vtsls = {
      ...template,
      languages: ["TypeScript", "Vue"],
      alternatives: ["vtsls", "web-ls", "typescript-language-server"],
    };
    const webLs = {
      ...template,
      name: "web-ls",
      languages: ["Astro", "TypeScript", "Vue"],
      alternatives: ["astro-ls", "web-ls"],
    };
    const vue = (...tools: ReturnType<typeof sampleTools>) => groupByLanguage(tools).find((e) => e.name === "Vue")!;
    const installed = { ...webLs, status: "installed" as const };
    expect(vue(volar, vtsls, installed)).toMatchObject({ state: "ready", missing: [] });
    expect(vue(volar, vtsls, webLs)).toMatchObject({ state: "none", missing: [volar, vtsls] });
    // The Vue server runs, so web-ls does not: it still needs vtsls.
    expect(vue({ ...volar, status: "installed" }, vtsls, installed)).toMatchObject({ missing: [vtsls] });
  });

  it("counts a fallback several languages share, and suggests the server before it", () => {
    const template = { ...sampleTools().find((t) => t.name === "vtsls")!, status: "missing" as const };
    const scripts = ["vtsls", "web-ls", "typescript-language-server"];
    const styles = ["vscode-css-language-server", "web-ls"];
    const missing = [
      { ...template, name: "web-ls", languages: ["Astro", "CSS", "TypeScript"], alternatives: ["astro-ls", "web-ls"] },
      { ...template, languages: ["CSS", "TypeScript"], alternatives: scripts },
      { ...template, name: scripts[2]!, languages: ["TypeScript"], alternatives: scripts },
      { ...template, name: styles[0]!, languages: ["CSS"], alternatives: styles },
    ];
    const entries = (installed?: string) => {
      const tools = missing.map((t) => (t.name === installed ? { ...t, status: "installed" as const } : t));
      return Object.fromEntries(groupByLanguage(tools).map((e) => [e.name, e.missing.map((t) => t.name)]));
    };
    expect(entries()).toMatchObject({ TypeScript: ["vtsls"], CSS: [styles[0]] });
    expect(entries("web-ls")).toMatchObject({ TypeScript: [], CSS: [] });
    // vtsls only adds CSS Modules to the CSS server.
    expect(entries("vtsls")).toMatchObject({ TypeScript: [], CSS: [styles[0]] });
  });

  it("lists tools serving no language under Other Tools, last", () => {
    const cli = {
      ...sampleTools()[0]!,
      name: "devcontainer",
      kind: "cli" as const,
      languages: [],
    };
    expect(groupByLanguage([cli, ...sampleTools()]).at(-1)).toMatchObject({
      name: "Other Tools",
    });
  });
});

describe("missing language server prompt", () => {
  it("uses the same install prompt for Prettier with a Reformat Code explanation", async () => {
    const template = sampleTools()[0]!;
    backend.tools.push({
      ...template,
      name: "prettier",
      displayName: "Prettier",
      command: "prettier",
      kind: "formatter",
      status: "missing",
      installMethod: "npm",
      languages: ["Markdown"],
    });
    await promptInstall("prettier");
    expect(notes[0]).toMatchObject({
      title: "Prettier is not installed",
      key: missingKey("prettier"),
      sticky: true,
      body: "Reformat Code needs Prettier. Install it via npm?",
    });
    expect(notes[0]!.actions!.map((a) => a.label)).toEqual(["Install", "Language Servers…"]);
    await promptInstall("prettier", false);
    expect(notes.at(-1)).toMatchObject({
      key: missingKey("prettier"),
      sticky: false,
    });
    notes[0]!.actions![0]!.run();
    await waitFor(() =>
      expect(notes.at(-1)).toMatchObject({
        title: "Prettier installed",
        key: missingKey("prettier"),
      }),
    );
  });

  it("offers Install for installable servers, once, replacing the generic notice", async () => {
    const off = installMissingServerPrompts();
    const ev = {
      type: "languageServer",
      server: 1,
      name: "gopls",
      status: "missing",
      message: null,
    } as const;
    emitLocalIdeEvent(ev);
    emitLocalIdeEvent(ev);
    await waitFor(() => expect(notes).toHaveLength(1));
    const n = notes[0]!;
    expect(n.title).toBe("gopls is not installed");
    expect(n.key).toBe(missingKey("gopls"));
    n.actions![0]!.run();
    await waitFor(() => expect(backend.restarted).toEqual(["gopls"]));
    await waitFor(() =>
      expect(notes.at(-1)).toMatchObject({
        title: "gopls installed",
        key: missingKey("gopls"),
      }),
    );
    off();
  });

  it("offers Ruff formatting even when another Python server is installed", async () => {
    const installed = sampleTools().find((t) => t.name === "basedpyright")!;
    backend.tools.push({
      ...installed,
      name: "ruff",
      displayName: "Ruff",
      command: "ruff",
      installMethod: "uv (virtualenv)",
      languages: ["Python"],
      alternatives: [],
      companion: false,
    });
    await promptInstall("ruff", true, new Set(), "formatter");
    expect(notes.at(-1)).toMatchObject({
      title: "Ruff is not installed",
      body: "Reformat Code needs Ruff. Install it via uv (virtualenv)?",
      key: missingKey("ruff"),
    });
  });

  it("doesn't offer a companion server (refactorings only) when it is missing", async () => {
    const template = sampleTools()[0]!;
    backend.tools.push({
      ...template,
      name: "pylsp",
      displayName: "pylsp-rope (Python refactorings)",
      command: "pylsp",
      status: "missing",
      languages: ["Rope Only"],
      alternatives: [],
      companion: true,
    });
    expect(await promptInstall("pylsp")).toBe(false);
    expect(notes).toEqual([]);
  });

  it("offers a companion server when one of its refactorings is invoked", async () => {
    const installed = sampleTools().find((t) => t.name === "basedpyright")!;
    backend.tools.push({
      ...installed,
      name: "pylsp",
      displayName: "pylsp-rope (Python refactorings)",
      command: "pylsp",
      status: "missing",
      installMethod: "uv (virtualenv)",
      alternatives: [],
      companion: true,
    });
    // basedpyright (installed) serves Python: the refactoring still needs pylsp-rope.
    expect(await promptInstall("pylsp", true, new Set(), { refactoring: "Extract Method" })).toBe(true);
    expect(notes.at(-1)).toMatchObject({
      title: "pylsp-rope (Python refactorings) is not installed",
      body: "Extract Method needs pylsp-rope (Python refactorings). Install it via uv (virtualenv)?",
      key: missingKey("pylsp"),
    });
  });

  it("says why an invoked action can't run when its tool can't be installed here", async () => {
    const template = sampleTools()[0]!;
    backend.tools.push({
      ...template,
      name: "t4",
      displayName: "T4 (dotnet-t4)",
      command: "t4",
      kind: "cli",
      languages: ["T4 Template"],
      status: "missing",
      installMethod: "dotnet tool",
      canInstall: false,
      unavailableReason: ".NET SDK is required",
      alternatives: [],
    });
    // Opening files stays quiet: only an action the user invoked explains itself.
    expect(await promptInstall("t4")).toBe(false);
    expect(await promptInstall("t4", true, new Set(), { refactoring: "Run T4 Template" })).toBe(true);
    expect(notes.at(-1)).toMatchObject({
      title: "T4 (dotnet-t4) is not installed",
      body: "Run T4 Template needs T4 (dotnet-t4): .NET SDK is required",
      key: missingKey("t4"),
    });
    expect(notes.at(-1)!.actions!.map((a) => a.label)).toEqual(["Language Servers…"]);
  });

  it("offers a primary analyzer despite installed Python supplemental servers", async () => {
    const template = sampleTools().find((t) => t.name === "basedpyright")!;
    backend.tools.push(
      { ...template, name: "ruff", alternatives: [], status: "onPath" },
      { ...template, name: "pylsp", alternatives: [], companion: true, status: "installed" },
    );
    expect(await promptInstall("basedpyright")).toBe(true);
    expect(notes.map((n) => n.key)).toEqual([missingKey("basedpyright")]);
  });

  it("stays silent when a genuine Python analyzer fallback is available", async () => {
    backend.tools = backend.tools.map((t) => (t.name === "pyright" ? { ...t, status: "onPath" } : t));
    expect(await promptInstall("basedpyright")).toBe(false);
    expect(notes).toEqual([]);
  });

  it("offers the missing Vue server even when vtsls and ESLint are installed", async () => {
    const template = backend.tools.find((t) => t.name === "vtsls")!;
    backend.tools = [
      { ...template, languages: ["TypeScript", "Vue"], status: "installed" },
      { ...template, name: "eslint", languages: ["Vue"], status: "onPath" },
      { ...template, name: "vue-language-server", languages: ["Vue"] },
    ];
    expect(await promptInstall("vue-language-server")).toBe(true);
    expect(notes.map((n) => n.key)).toEqual([missingKey("vue-language-server")]);
  });

  it("counts a server the user added for a main server without fallbacks, unless it is off", async () => {
    const yaml = { ...backend.tools.find((t) => t.name === "vtsls")!, languages: ["YAML"] };
    backend.tools = [
      { ...yaml, name: "yaml-language-server", alternatives: ["yaml-language-server"] },
      { ...yaml, name: "my-yaml", alternatives: [], status: "onPath" },
    ];
    const settings = (enabled: boolean) =>
      useProject.setState({
        settings: { languageServers: { "my-yaml": { command: "my-yaml", languages: ["yaml"], enabled } } } as never,
      });
    try {
      settings(true);
      expect(await promptInstall("yaml-language-server")).toBe(false);
      settings(false);
      expect(await promptInstall("yaml-language-server")).toBe(true);
    } finally {
      useProject.setState({ settings: null });
    }
  });

  it("stays silent when an installed alternative serves the same languages", async () => {
    const alternatives = ["vtsls", "typescript-language-server"];
    backend.tools = backend.tools.map((t) => (alternatives.includes(t.name) ? { ...t, alternatives } : t));
    const off = installMissingServerPrompts();
    // typescript-language-server (on PATH) covers vtsls' languages.
    emitLocalIdeEvent({
      type: "languageServer",
      server: 4,
      name: "vtsls",
      status: "missing",
      message: null,
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(notes).toHaveLength(0);
    off();
  });

  describe("with a fallback several languages share", () => {
    const scripts = ["vtsls", "web-ls", "typescript-language-server"];
    const setup = (installed: string[]) => {
      const template = backend.tools.find((t) => t.name === "vtsls")!;
      const server = (name: string, languages: string[], alternatives: string[]) => ({
        ...template,
        name,
        languages,
        alternatives,
        status: installed.includes(name) ? ("installed" as const) : ("missing" as const),
      });
      backend.tools = [
        server("vtsls", ["TypeScript", "Vue"], scripts),
        server("typescript-language-server", ["TypeScript"], scripts),
        server("vue-language-server", ["Vue"], ["vue-language-server", "web-ls"]),
        // Its own list is the chain of the first language that has it.
        server("web-ls", ["Astro", "TypeScript", "Vue"], ["astro-ls", "web-ls"]),
        server("my-vue", ["Vue"], []),
      ];
    };
    const report = async (...names: string[]) => {
      const off = installMissingServerPrompts();
      names.forEach((name, i) =>
        emitLocalIdeEvent({ type: "languageServer", server: 40 + i, name, status: "missing", message: null }),
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      off();
      return notes.map((n) => n.key);
    };

    it("offers only the server before it", async () => {
      setup([]);
      expect(await report("vtsls", "web-ls", "typescript-language-server")).toEqual([missingKey("vtsls")]);
    });

    it("stays silent while the fallback after it serves", async () => {
      setup(["typescript-language-server"]);
      expect(await report("vtsls", "web-ls")).toEqual([]);
    });

    it("stays silent about the Vue server while it serves Vue", async () => {
      setup(["web-ls"]);
      expect(await report("vue-language-server")).toEqual([]);
    });
  });

  it("does not treat an installed TypeScript linter as a primary server", async () => {
    const alternatives = ["vtsls", "typescript-language-server"];
    backend.tools = backend.tools.map((t) =>
      alternatives.includes(t.name) ? { ...t, alternatives, status: "missing" } : t,
    );
    backend.tools.push({
      ...backend.tools.find((t) => t.name === "vtsls")!,
      name: "eslint",
      alternatives: [],
      status: "onPath",
    });
    expect(
      groupByLanguage(backend.tools)
        .find((entry) => entry.name === "TypeScript")!
        .missing.map((t) => t.name),
    ).toEqual(["vtsls"]);
    expect(await promptInstall("vtsls")).toBe(true);
    expect(notes.map((n) => n.key)).toEqual([missingKey("vtsls")]);
  });

  it("offers only the first missing server of interchangeable ones", async () => {
    const off = installMissingServerPrompts();
    // basedpyright is missing, so its fallbacks start and turn out missing too; gopls isn't one of them.
    ["basedpyright", "pyright", "ty", "pyrefly", "gopls"].forEach((name, i) =>
      emitLocalIdeEvent({
        type: "languageServer",
        server: 10 + i,
        name,
        status: "missing",
        message: null,
      }),
    );
    await waitFor(() => expect(notes).toHaveLength(2));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(notes.map((n) => n.key)).toEqual([missingKey("basedpyright"), missingKey("gopls")]);
    off();
  });

  it("offers a fallback when the servers before it can't be installed", async () => {
    setToolsBackend(
      new MemoryToolsBackend(
        sampleTools().map((t) => (t.name === "basedpyright" ? { ...t, canInstall: false } : t)),
        1,
      ),
    );
    const off = installMissingServerPrompts();
    for (const [i, name] of ["basedpyright", "pyright", "ty"].entries()) {
      emitLocalIdeEvent({
        type: "languageServer",
        server: 20 + i,
        name,
        status: "missing",
        message: null,
      });
    }
    await waitFor(() => expect(notes).toHaveLength(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(notes.map((n) => n.key)).toEqual([missingKey("pyright")]);
    off();
  });

  it("offers the first server that reports missing when earlier ones are off from the start", async () => {
    const off = installMissingServerPrompts();
    // basedpyright turned off in settings never starts, so never reports.
    for (const [i, name] of ["pyright", "ty"].entries()) {
      emitLocalIdeEvent({
        type: "languageServer",
        server: 40 + i,
        name,
        status: "missing",
        message: null,
      });
    }
    await waitFor(() => expect(notes).toHaveLength(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(notes.map((n) => n.key)).toEqual([missingKey("pyright")]);
    off();
  });

  it("stays silent for tools without an installer", async () => {
    const off = installMissingServerPrompts();
    emitLocalIdeEvent({
      type: "languageServer",
      server: 2,
      name: "solargraph",
      status: "missing",
      message: null,
    });
    emitLocalIdeEvent({
      type: "languageServer",
      server: 3,
      name: "rust-analyzer",
      status: "ready",
      message: null,
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(notes).toHaveLength(0);
    off();
  });

  it("offers only primary co-server when both Dockerfile servers are missing and falls back when primary cannot be installed", async () => {
    const template = sampleTools().find((t) => t.name === "gopls")!;
    const legacy = {
      ...template,
      name: "dockerfile-language-server",
      displayName: "Dockerfile Language Server",
      command: "docker-langserver",
      languages: ["Dockerfile"],
      alternatives: [],
      status: "missing" as const,
      canInstall: true,
    };
    const modern = {
      ...template,
      name: "docker-language-server",
      displayName: "Docker Language Server",
      command: "docker-language-server",
      languages: ["Dockerfile"],
      alternatives: [],
      status: "missing" as const,
      canInstall: true,
    };

    // 1. Both missing & installable -> only 1 notification (primary).
    setToolsBackend(new MemoryToolsBackend([legacy, modern], 1));
    let off = installMissingServerPrompts();
    emitLocalIdeEvent({ type: "languageServer", server: 50, name: legacy.name, status: "missing", message: null });
    emitLocalIdeEvent({ type: "languageServer", server: 51, name: modern.name, status: "missing", message: null });
    await waitFor(() => expect(notes).toHaveLength(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(notes.map((n) => n.key)).toEqual([missingKey(legacy.name)]);
    off();

    // 2. Primary cannot be installed (e.g. no Node.js) -> falls through to Docker Language Server.
    notes = [];
    useTools.setState({ tools: [], loaded: false });
    setToolsBackend(new MemoryToolsBackend([{ ...legacy, canInstall: false }, modern], 1));
    off = installMissingServerPrompts();
    emitLocalIdeEvent({ type: "languageServer", server: 52, name: legacy.name, status: "missing", message: null });
    emitLocalIdeEvent({ type: "languageServer", server: 53, name: modern.name, status: "missing", message: null });
    await waitFor(() => expect(notes).toHaveLength(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(notes.map((n) => n.key)).toEqual([missingKey(modern.name)]);
    off();

    // 3. Existing user with legacy already installed -> silent (0 notifications).
    notes = [];
    useTools.setState({ tools: [], loaded: false });
    setToolsBackend(new MemoryToolsBackend([{ ...legacy, status: "installed" }, modern], 1));
    off = installMissingServerPrompts();
    emitLocalIdeEvent({ type: "languageServer", server: 54, name: modern.name, status: "missing", message: null });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(notes).toHaveLength(0);
    off();
  });
});

describe("LanguageServersPage", () => {
  beforeEach(() => resetTestForm());
  const renderPage = () =>
    render(
      <TestSettingsForm>
        <LanguageServersPage />
      </TestSettingsForm>,
    );
  const languages = () => screen.getByRole("list", { name: "Languages" });
  const language = (name: string) => languages().querySelector<HTMLElement>(`[data-language="${name}"]`);
  const toolItem = (name: string) => document.querySelector<HTMLElement>(`[data-tool="${name}"]`)!;
  const open = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await waitFor(() => expect(language(name)).not.toBeNull());
    await user.click(language(name)!);
    return screen.getByLabelText(`${name} tools`);
  };

  it("defaults to a compatible system Node.js and stages the preference for IDE tools only", async () => {
    backend.tools.push({
      ...sampleTools().find((t) => t.name === "vtsls")!,
      name: "node-runtime",
      displayName: "Node.js (IDE tools)",
      kind: "cli",
      languages: [],
    });
    const user = userEvent.setup();
    renderPage();
    await open(user, "Other Tools");
    await user.click(toolItem("node-runtime"));
    expect(screen.queryByRole("checkbox", { name: /Prefer this copy/ })).toBeNull();
    await user.click(
      within(screen.getByLabelText("Node.js (IDE tools) details")).getByRole("button", {
        name: "Install Node.js (IDE tools)",
      }),
    );
    const prefer = await screen.findByRole("checkbox", { name: /Prefer this copy/ });
    expect(prefer).not.toBeChecked();
    await user.click(prefer);
    expect(stagedFor("toolDownloads.preferManagedNode")).toBe(true);
  });

  it("opens one language on a phone and returns to the filtered list", async () => {
    const user = userEvent.setup();
    const previous = useFormFactor.getState();
    useFormFactor.setState({ formFactor: "phone", touch: true });
    const setNav = vi.fn<(nav: SheetNav | null) => void>();
    try {
      render(
        <SheetNavContext.Provider value={setNav}>
          <TestSettingsForm>
            <LanguageServersPage />
          </TestSettingsForm>
        </SheetNavContext.Provider>,
      );
      await user.type(screen.getByRole("textbox", { name: "Filter languages" }), "gopls");
      await waitFor(() => expect(language("Go")).not.toBeNull());
      expect(screen.queryByLabelText("Go tools")).toBeNull();
      await open(user, "Go");
      expect(screen.queryByRole("list", { name: "Languages" })).toBeNull();
      const nav = setNav.mock.calls.at(-1)?.[0];
      expect(nav?.title).toBe("Go");
      act(() => nav!.back());
      expect(screen.queryByLabelText("Go tools")).toBeNull();
      expect(screen.getByRole("textbox", { name: "Filter languages" })).toHaveValue("gopls");
      await waitFor(() => expect(language("Go")).toHaveFocus());
    } finally {
      useFormFactor.setState(previous);
    }
  });

  it("shows a language's tools and installs from the details", async () => {
    const user = userEvent.setup();
    renderPage();
    const go = await open(user, "Go");
    expect(within(go).getByText("Not set up")).toBeInTheDocument();
    expect(within(go).getByRole("list", { name: "Language Servers" })).toContainElement(toolItem("gopls"));
    expect(within(go).getByRole("list", { name: "Debuggers" })).toContainElement(toolItem("delve"));
    // The first tool is selected.
    expect(toolItem("gopls")).toHaveAttribute("aria-current", "true");
    expect(toolItem("gopls")).toHaveTextContent("Missing");
    const details = screen.getByLabelText("gopls details");
    await user.click(within(details).getByRole("button", { name: "Install gopls" }));
    await waitFor(() => expect(toolItem("gopls")).toHaveTextContent("1.0.0 · Installed"));
    expect(toolItem("gopls")).toHaveAttribute("aria-current", "true");
    expect(language("Go")).toHaveTextContent("1 missing");
    // The install log can be shown afterwards.
    await user.click(screen.getByRole("button", { name: "Show install log" }));
    expect(screen.getByLabelText("gopls install log")).toHaveTextContent("Installing gopls");
  });

  it("cancels an install from its progress row when the display name differs from the tool name", async () => {
    const user = userEvent.setup();
    backend.stepMs = 50;
    renderPage();
    await open(user, "Go");
    await user.click(toolItem("delve"));
    const details = screen.getByLabelText("Delve (Go debugger) details");
    await user.click(
      within(details).getByRole("button", {
        name: "Install Delve (Go debugger)",
      }),
    );
    await user.click(within(details).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(useTools.getState().logs["delve"]?.error).toBe("Cancelled"));
    expect(toolItem("delve")).toHaveTextContent("Missing");
  });

  it("offers an update when a newer version of an installed tool is out", async () => {
    const user = userEvent.setup();
    backend.available = [{ name: "rust-analyzer", current: "1.85.0", latest: "1.86.0" }];
    renderPage();
    const rust = await open(user, "Rust");
    await waitFor(() => expect(toolItem("rust-analyzer")).toHaveTextContent("Update"));
    await user.click(toolItem("rust-analyzer"));
    const details = screen.getByLabelText("rust-analyzer details");
    expect(details).toHaveTextContent("Version 1.86.0 is available.");
    await user.click(within(details).getByRole("button", { name: "Update rust-analyzer" }));
    await waitFor(() => expect(toolItem("rust-analyzer")).not.toHaveTextContent("Update"));
    expect(within(rust).getByRole("button", { name: "Reinstall rust-analyzer" })).toBeInTheDocument();
    await open(user, "Go");
    expect(toolItem("gopls")).not.toHaveTextContent("Update");
  });

  it("installs what a language is missing in one go", async () => {
    const user = userEvent.setup();
    renderPage();
    const go = await open(user, "Go");
    await user.click(within(go).getByRole("button", { name: "Install Missing (2)" }));
    await waitFor(() => expect(within(screen.getByLabelText("Go tools")).getByText("Ready")).toBeInTheDocument());
    expect(language("Go")).not.toHaveTextContent("missing");
  });

  it("lists interchangeable servers in their radio group, in preference order", async () => {
    const user = userEvent.setup();
    renderPage();
    const python = await open(user, "Python");
    const group = within(python).getByRole("radiogroup", {
      name: "Language server for Python",
    });
    const rows = [...group.querySelectorAll<HTMLElement>("[data-tool]")];
    expect(rows.map((r) => r.dataset.tool)).toEqual(["basedpyright", "pyright", "ty", "pyrefly"]);
    await user.click(toolItem("ty"));
    expect(within(screen.getByLabelText("ty (Python) details")).queryByRole("radio")).toBeNull();
  });

  it("opens on the tool it was asked to show (languages.servers#<tool>)", async () => {
    render(
      <SettingsPageFocusContext.Provider value={FOCUS_CONTEXT}>
        <TestSettingsForm>
          <LanguageServersPage />
        </TestSettingsForm>
      </SettingsPageFocusContext.Provider>,
    );
    await waitFor(() => expect(toolItem("pyrefly")).toHaveAttribute("aria-current", "true"));
    expect(language("Python")).toHaveAttribute("aria-current", "true");
    expect(screen.getByLabelText("Python tools")).toContainElement(toolItem("pyrefly"));
    expect(focusConsume).toHaveBeenCalled();
  });

  it("jumps to a missing tool from the language's banner", async () => {
    const user = userEvent.setup();
    renderPage();
    const rust = await open(user, "Rust");
    await user.click(
      within(within(rust).getByRole("note")).getByRole("button", {
        name: /CodeLLDB/i,
      }),
    );
    expect(toolItem("codelldb")).toHaveAttribute("aria-current", "true");
  });

  it("explains why a tool cannot be installed", async () => {
    const user = userEvent.setup();
    renderPage();
    await open(user, "Ruby");
    expect(screen.getByText("gem install solargraph")).toBeInTheDocument();
    await open(user, "Zig");
    expect(screen.getByText("curl is required to download tools")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Install Missing/ })).toBeNull();
  });

  it("offers an IDE copy only for a tool found on PATH", async () => {
    backend.tools.push({
      ...sampleTools().find((t) => t.name === "gopls")!,
      name: "golangci-lint-langserver",
      displayName: "golangci-lint-langserver",
      status: "custom",
      path: "/opt/bin/golangci-lint-langserver",
    });
    const user = userEvent.setup();
    renderPage();
    await open(user, "TypeScript");
    await user.click(toolItem("typescript-language-server"));
    const onPath = within(screen.getByLabelText("typescript-language-server details")).getByRole("button", {
      name: "Install typescript-language-server",
    });
    expect(onPath).toHaveTextContent("Install IDE Copy");
    expect(onPath).toHaveAttribute("title", expect.stringContaining("/opt/homebrew/bin/typescript-language-server"));
    // The executable chosen in settings wins over an IDE copy, so it is a plain Install.
    await open(user, "Go");
    await user.click(toolItem("golangci-lint-langserver"));
    expect(
      within(screen.getByLabelText("golangci-lint-langserver details")).getByRole("button", {
        name: "Install golangci-lint-langserver",
      }),
    ).toHaveTextContent(/^Install$/);
  });

  it("notes the other languages a shared tool serves", async () => {
    const user = userEvent.setup();
    renderPage();
    await open(user, "Rust");
    await user.click(toolItem("codelldb"));
    expect(screen.getByLabelText("CodeLLDB details")).toHaveTextContent("Also used for C, C++");
  });

  it("stages and clears a custom path", async () => {
    const user = userEvent.setup();
    renderPage();
    await open(user, "Go");
    const path = within(screen.getByLabelText("gopls details")).getByRole("textbox", { name: "Path" });
    await user.type(path, "/opt/go/bin/gopls");
    expect(stagedFor("tools.gopls.path")).toBe("/opt/go/bin/gopls");
    await user.clear(path);
    expect(stagedFor("tools.gopls.path")).toBeNull();
    // Picked with the file chooser.
    backend.chosen = "/usr/local/bin/gopls";
    await user.click(
      within(screen.getByLabelText("gopls details")).getByRole("button", {
        name: "Browse…",
      }),
    );
    expect(stagedFor("tools.gopls.path")).toBe("/usr/local/bin/gopls");
    expect(path).toHaveValue("/usr/local/bin/gopls");
  });

  it("moves the selection with the arrow keys", async () => {
    const user = userEvent.setup();
    renderPage();
    await open(user, "Go");
    await user.keyboard("{ArrowDown}");
    expect(screen.getByLabelText("JavaScript tools")).toBeInTheDocument();
  });

  it("filters to languages missing tools and by tool name", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(language("TypeScript")).not.toBeNull());
    await user.click(screen.getByRole("button", { name: "Show Only Languages Missing Tools" }));
    expect(language("TypeScript")).toBeNull();
    expect(language("Go")).not.toBeNull();
    await user.type(screen.getByRole("textbox", { name: "Filter languages" }), "zls");
    expect(language("Go")).toBeNull();
    expect(language("Zig")).toHaveAttribute("aria-current", "true");
  });

  it("shows backend errors", async () => {
    vi.spyOn(backend, "list").mockRejectedValueOnce(new Error("boom"));
    renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent("boom");
  });

  it("shows the language list before the tool status list finishes, then loads details", async () => {
    let resolveList!: (tools: ToolInfo[]) => void;
    vi.spyOn(backend, "list").mockImplementationOnce(
      () =>
        new Promise<ToolInfo[]>((resolve) => {
          resolveList = resolve;
        }),
    );
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(language("Go")).not.toBeNull());
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show Only Languages Missing Tools" })).toBeDisabled();
    await user.click(language("Go")!);
    expect(language("Go")).toHaveAttribute("aria-current", "true");
    await act(async () => {
      resolveList(sampleTools());
    });
    await waitFor(() => expect(toolItem("gopls")).toHaveAttribute("aria-current", "true"));
    expect(screen.getByLabelText("Go tools")).toContainElement(toolItem("gopls"));
  });

  it("shows the selected language's tools without waiting for the whole list", async () => {
    const real = backend.list.bind(backend);
    let finish!: () => void;
    const whole = new Promise<ToolInfo[]>((resolve) => (finish = () => resolve(sampleTools())));
    const list = vi.spyOn(backend, "list").mockImplementation((names) => (names ? real(names) : whole));
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(language("Go")).not.toBeNull());
    await user.click(language("Go")!);
    await waitFor(() => expect(toolItem("gopls")).toBeInTheDocument());
    expect(screen.queryByText("Loading…")).toBeNull();
    const named = list.mock.calls.map(([names]) => names).filter((names) => names !== undefined);
    expect(named.at(-1)).toContain("gopls");
    expect(named.flat()).not.toContain("zls");
    const missingOnly = screen.getByRole("button", { name: "Show Only Languages Missing Tools" });
    expect(missingOnly).toBeDisabled();
    await act(async () => finish());
    await waitFor(() => expect(missingOnly).toBeEnabled());
  });
});

describe("tools.install action", () => {
  it("installs installable tools and opens the page on the rest", async () => {
    const { executeAction, registerAction } = await import("@/platform/actions");
    const { activate } = await import("../index");
    const opened: unknown[] = [];
    const disposers = [
      registerAction({
        id: "file.settings",
        title: "Settings",
        run: ({ arg }) => void opened.push(arg),
      }),
      activate(),
    ];
    try {
      await executeAction("tools.install", "gopls");
      expect(useTools.getState().tools.find((t) => t.name === "gopls")?.status).toBe("installed");
      expect(opened).toEqual([]);
      await executeAction("tools.install", "solargraph");
      // Opened on that tool, where its manual install hint is.
      expect(opened).toEqual(["languages.servers#solargraph"]);
    } finally {
      disposers.reverse().forEach((d) => d());
    }
  });
});

describe("language server capability warning", () => {
  const event = {
    type: "languageServerWarning",
    name: "clangd",
    message:
      "Apple's clangd does not run clang-tidy, so checks from .clang-tidy are not shown. Install clangd (LLVM) to get them.",
    installTool: "clangd",
  } as const;

  it("offers a managed replacement for system clangd once and restarts it after installation", async () => {
    backend.tools.push({
      ...sampleTools()[0]!,
      name: "clangd",
      displayName: "clangd",
      command: "clangd",
      status: "onPath",
      path: "/usr/bin/clangd",
      languages: ["C", "C++", "Objective-C", "Objective-C++"],
    });
    const off = installServerWarningPrompts();
    try {
      emitLocalIdeEvent(event);
      emitLocalIdeEvent(event);
      await waitFor(() => expect(notes).toHaveLength(1));
      expect(notes[0]).toMatchObject({
        title: "clangd",
        level: "warning",
        sticky: true,
        body: event.message,
      });
      expect(notes[0]!.actions!.map((a) => a.label)).toEqual(["Install", "Language Servers…"]);
      notes[0]!.actions![0]!.run();
      await waitFor(() => expect(backend.restarted).toEqual(["clangd"]));
      expect(notes.at(-1)).toMatchObject({
        title: "clangd installed",
        key: notes[0]!.key,
      });
    } finally {
      off();
    }
  });

  it("keeps the Settings action when the tool cannot be installed", async () => {
    const off = installServerWarningPrompts();
    try {
      emitLocalIdeEvent(event);
      await waitFor(() => expect(notes).toHaveLength(1));
      expect(notes[0]!.actions!.map((a) => a.label)).toEqual(["Language Servers…"]);
    } finally {
      off();
    }
  });

  it("deduplicates warnings without installTool by message", async () => {
    const off = installServerWarningPrompts();
    const first = {
      type: "languageServerWarning" as const,
      name: "vtsls",
      message:
        "Found node_modules in an ancestor directory outside this project (/Users/demo/node_modules). TypeScript's language server indexes ancestor node_modules, which can cause high memory usage and unrelated auto-imports. Move or remove it if it is not needed, then restart the language server.",
      installTool: "",
    };
    const second = { ...first, message: first.message.replace("/Users/demo", "/opt/demo") };
    try {
      emitLocalIdeEvent(first);
      emitLocalIdeEvent(first);
      emitLocalIdeEvent(second);
      await waitFor(() => expect(notes).toHaveLength(2));
      expect(notes[0]!.body).toContain("/Users/demo/node_modules");
      expect(notes[1]!.body).toContain("/opt/demo/node_modules");
      expect(notes[0]!.actions!.map((a) => a.label)).toEqual(["Language Servers…"]);
    } finally {
      off();
    }
  });
});
