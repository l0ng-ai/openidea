import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { emitLocalIdeEvent } from "@/platform/ipc";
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

// userEvent replaces `navigator.clipboard` on setup; route writes to `clipboard` directly.
const clipboardRef = vi.hoisted(() => ({ current: null as string | null }));
vi.mock("@/platform/clipboard", async (orig) => ({
  ...(await orig<typeof import("@/platform/clipboard")>()),
  writeClipboardText: async (text: string) => {
    clipboardRef.current = text;
  },
}));

type Note = Parameters<NotificationService["notify"]>[0];
const focusConsume = vi.fn();
const FOCUS_CONTEXT = { focus: "pyrefly", consume: focusConsume } as const;
let notes: Note[];
let backend: MemoryToolsBackend;
const clipboard = clipboardRef;

beforeEach(() => {
  notes = [];
  clipboardRef.current = null;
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
    await installTool("delve");
    expect(set).toHaveBeenCalledWith("openidea.tools.changed.v1", expect.any(String));
    set.mockClear();
    await uninstallTool("delve");
    expect(set).toHaveBeenCalledWith("openidea.tools.changed.v1", expect.any(String));
    set.mockRestore();
  });
});

describe("tools store", () => {
  it("installs, streams progress, restarts servers and notifies", async () => {
    await refreshTools();
    const seen: Array<number | null> = [];
    const unsub = useTools.subscribe((s) => {
      const j = s.jobs["delve"];
      if (j) seen.push(j.fraction);
    });
    const info = await installTool("delve");
    unsub();
    expect(info?.status).toBe("installed");
    expect(seen).toContain(0.5);
    expect(useTools.getState().jobs["delve"]).toBeUndefined();
    expect(useTools.getState().logs["delve"]?.lines.at(-1)).toContain("installed");
    expect(backend.restarted).toEqual(["delve"]);
    expect(notes.at(-1)).toMatchObject({
      level: "info",
      title: "Delve (Go debugger) installed",
    });
    expect(useTasks.getState().tasks.find((t) => t.id === "tools:delve")?.done ?? true).toBe(true);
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
    backend.failNext = "delve";
    expect(await installTool("delve")).toBeNull();
    expect(notes.at(-1)).toMatchObject({
      level: "error",
      title: "Failed to install Delve (Go debugger)",
    });
    expect(notes.at(-1)?.actions?.[0]?.label).toBe("Show details");
    expect(useTools.getState().logs["delve"]?.error).toContain("failed");
  });

  it("cancels quietly", async () => {
    backend.stepMs = 20;
    await refreshTools();
    const p = installTool("delve");
    cancelInstall("delve");
    expect(await p).toBeNull();
    expect(notes.filter((n) => n.level === "error")).toHaveLength(0);
    expect(useTools.getState().tools.find((t) => t.name === "delve")?.status).toBe("missing");
  });

  it("installs one at a time; one cancelled while it waits never starts", async () => {
    backend.stepMs = 10;
    await refreshTools();
    const install = vi.spyOn(backend, "install");
    const first = installTool("delve");
    const queued = installTool("vtsls");
    expect(useTasks.getState().tasks.find((t) => t.id === "tools:vtsls")).toMatchObject({ queued: true });
    cancelInstall("vtsls");
    expect(useTasks.getState().tasks.find((t) => t.id === "tools:vtsls")).toBeUndefined();
    expect(await queued).toBeNull();
    expect(useTools.getState().logs["vtsls"]?.error).toBe("Cancelled");
    expect((await first)?.status).toBe("installed");
    expect(install.mock.calls.map((c) => c[0])).toEqual(["delve"]);
    expect(notes.filter((n) => n.level === "error")).toHaveLength(0);
  });

  it("uninstalls", async () => {
    await refreshTools();
    expect(await uninstallTool("rust-analyzer")).toBe(true);
    expect(useTools.getState().tools.find((t) => t.name === "rust-analyzer")?.status).toBe("missing");
  });

  it("groups tools by language and filters by text and missing tools", () => {
    const langs = groupByLanguage(sampleTools());
    // Popular languages first, then by name.
    expect(langs.map((l) => l.name)).toEqual([
      "JavaScript",
      "TypeScript",
      "Python",
      "C++",
      "C",
      "Go",
      "Rust",
      "Kotlin",
      "Ruby",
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

    // Vue with standalone vue-language-server + vtsls carrying TypeScript alternatives.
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
    const vueReady = groupByLanguage([vuePrimary, vtslsShared]).find((e) => e.name === "Vue")!;
    expect(vueReady).toMatchObject({ state: "ready", missing: [] });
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

  it("offers the setup for non-installable servers, Install for the rest, once, replacing the generic notice", async () => {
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
    expect(n.body).toBe("Code insight for Go needs gopls, which the IDE does not install.");
    expect(n.actions!.map((a) => a.label)).toEqual(["Copy Setup Command", "Language Servers…"]);
    // The hint is on the clipboard.
    n.actions![0]!.run();
    await waitFor(() => expect(clipboard.current).toBe("go install golang.org/x/tools/gopls@latest"));
    // An installable debugger keeps its one-click install.
    await promptInstall("delve");
    expect(notes.at(-1)).toMatchObject({
      title: "Delve (Go debugger) is not installed",
      body: "Code insight for Go needs dlv. Install it via go install?",
    });
    expect(notes.at(-1)!.actions!.map((a) => a.label)).toEqual(["Install", "Language Servers…"]);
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

  it("prompts for the first server even when it can't be installed, keeping its fallbacks quiet", async () => {
    setToolsBackend(
      new MemoryToolsBackend(
        sampleTools().map((t) => (t.name === "basedpyright" || t.name === "pyright" ? { ...t, canInstall: false } : t)),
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
    expect(notes.map((n) => n.key)).toEqual([missingKey("basedpyright")]);
    expect(notes[0]!.body).toBe("Code insight for Python needs basedpyright, which the IDE does not install.");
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

  it("stays quiet about a server another one already serves", async () => {
    const off = installMissingServerPrompts();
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

  it("shows a language's tools and a missing server's setup", async () => {
    const user = userEvent.setup();
    renderPage();
    const go = await open(user, "Go");
    expect(within(go).getByText("Not set up")).toBeInTheDocument();
    expect(within(go).getByRole("list", { name: "Language Servers" })).toContainElement(toolItem("gopls"));
    expect(within(go).getByRole("list", { name: "Debuggers" })).toContainElement(toolItem("delve"));
    // The first tool is selected; a missing server says how to set it up.
    expect(toolItem("gopls")).toHaveAttribute("aria-current", "true");
    expect(toolItem("gopls")).toHaveTextContent("Missing");
    const details = screen.getByLabelText("gopls details");
    expect(details).toHaveTextContent("This tool is not installed by the IDE. Install it yourself:");
    expect(details).toHaveTextContent("go install golang.org/x/tools/gopls@latest");
    // The button copies the setup command.
    fireEvent.click(within(details).getByRole("button", { name: "Copy setup command" }));
    await waitFor(() => expect(clipboard.current).toBe("go install golang.org/x/tools/gopls@latest"));
    expect(within(details).queryByRole("button", { name: "Install gopls" })).toBeNull();
    // gopls can't be installed; the hint is the state, not a count.
    expect(language("Go")).toHaveTextContent("Not set up");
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
    const rust = await open(user, "Rust");
    // Only the debugger can be installed; the server's setup stays manual.
    await user.click(within(rust).getByRole("button", { name: "Install Missing (1)" }));
    await waitFor(() =>
      expect(within(screen.getByLabelText("Rust tools")).getByText("Partly set up")).toBeInTheDocument(),
    );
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
    expect(screen.getAllByText("gem install solargraph").length).toBeGreaterThan(0);
    await open(user, "Zig");
    expect(screen.getByText("curl is required to download tools")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Install Missing/ })).toBeNull();
  });

  it("offers an IDE copy only for a tool found on PATH", async () => {
    backend.tools.push({
      ...sampleTools().find((t) => t.name === "delve")!,
      name: "golangci-lint-langserver",
      displayName: "golangci-lint-langserver",
      kind: "languageServer",
      command: "golangci-lint-langserver",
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
    expect(screen.getByLabelText("Rust tools")).toBeInTheDocument();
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
      await executeAction("tools.install", "delve");
      expect(useTools.getState().tools.find((t) => t.name === "delve")?.status).toBe("installed");
      expect(opened).toEqual([]);
      await executeAction("tools.install", "gopls");
      // Opened on that tool, where its manual setup is.
      expect(opened).toEqual(["languages.servers#gopls"]);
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
});
