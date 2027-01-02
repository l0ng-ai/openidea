import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  AgentMemoryCatalog,
  AgentMemoryEntry,
  AgentMemoryKind,
  AgentMemorySource,
  AutoMemoryMode,
  CreateAgentMemoryInput,
  McpScope,
  ProjectInfo,
  PromoteAgentMemoryInput,
} from "@/bindings";
import { closeSettings } from "@/features/settings/model/staging";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { SettingsFormContext, type SettingsForm } from "@/workbench/contributions";
import { MemoryPage, type MemoryBackend } from "./MemoryPage";

function makeEntry(
  id: string,
  title: string,
  source: AgentMemorySource,
  kind: AgentMemoryKind,
  extra: Partial<AgentMemoryEntry> = {},
): AgentMemoryEntry {
  return {
    id,
    title,
    description: `${title} guidance`,
    kind,
    source,
    path: `/repo/${title}`,
    approxTokens: 120,
    lineCount: 40,
    byteLen: 480,
    writable: kind === "autoNote",
    valid: true,
    ...extra,
  };
}

const INITIAL_CATALOG: AgentMemoryCatalog = {
  workspaceTrusted: true,
  providers: [
    {
      provider: "claude",
      label: "Claude Code",
      mode: "inherit",
      origin: "none",
      supportedModes: ["inherit", "readWrite", "off"],
      nativeConfigOnly: false,
      noteCount: 2,
      rolloutCount: 0,
      approxTokens: 240,
      storagePath: "/home/.claude/projects/repo/memory",
      supportsReset: true,
    },
    {
      provider: "codex",
      label: "Codex",
      mode: "readOnly",
      origin: "workspace",
      supportedModes: ["inherit", "readWrite", "readOnly", "off"],
      nativeConfigOnly: false,
      noteCount: 1,
      rolloutCount: 3,
      approxTokens: 120,
      storagePath: "/home/.codex/memories",
      supportsReset: true,
    },
    {
      provider: "hermes",
      label: "Hermes Agent",
      mode: "readWrite",
      origin: "native",
      supportedModes: ["readWrite", "off"],
      nativeConfigOnly: true,
      noteCount: 0,
      rolloutCount: 0,
      approxTokens: 0,
      storagePath: "/home/.hermes/memories",
      supportsReset: true,
    },
  ],
  entries: [
    makeEntry("workspace::AGENTS.md", "AGENTS.md", "workspace", "instruction", {
      alsoIn: ["claudeWorkspace"],
    }),
    makeEntry("claudeAuto::feedback_tests.md", "feedback_tests.md", "claudeAuto", "autoNote", {
      category: "feedback",
    }),
    makeEntry("claudeAuto::MEMORY.md", "MEMORY.md", "claudeAuto", "autoNote", {
      valid: false,
      warnings: ["`MEMORY.md` exceeds Claude Code's startup limit"],
    }),
    makeEntry("cursorWorkspace::react.mdc", "react.mdc", "cursorWorkspace", "rule", {
      paths: ["src/**/*.tsx"],
    }),
    makeEntry("copilotUser::legacy.instructions.md", "legacy.instructions.md", "copilotUser", "rule"),
  ],
};

function createBackend() {
  let state: AgentMemoryCatalog = structuredClone(INITIAL_CATALOG);
  const setAutoCalls: Array<{ scope: McpScope; provider: string; mode: AutoMemoryMode }> = [];
  const createCalls: CreateAgentMemoryInput[] = [];
  const promoteCalls: PromoteAgentMemoryInput[] = [];
  const resetCalls: string[] = [];

  const backend: MemoryBackend = {
    list: vi.fn(async () => state),
    setAuto: vi.fn(async (scope, provider, mode) => {
      setAutoCalls.push({ scope, provider, mode });
      state = {
        ...state,
        providers: state.providers.map((p) => (p.provider === provider ? { ...p, mode } : p)),
      };
      return state;
    }),
    create: vi.fn(async (input) => {
      createCalls.push(input);
      state = {
        ...state,
        entries: [...state.entries, makeEntry(`workspace::${input.name}.md`, `${input.name}.md`, "workspace", "rule")],
      };
      return state;
    }),
    promote: vi.fn(async (input) => {
      promoteCalls.push(input);
      state = {
        ...state,
        entries: input.removeSource ? state.entries.filter((e) => e.id !== input.sourceId) : state.entries,
      };
      return state;
    }),
    remove: vi.fn(async (id) => {
      state = { ...state, entries: state.entries.filter((e) => e.id !== id) };
      return state;
    }),
    resetProvider: vi.fn(async (provider) => {
      resetCalls.push(provider);
      return state;
    }),
  };

  return { backend, setAutoCalls, createCalls, promoteCalls, resetCalls };
}

function makeForm(scope: "global" | "project"): SettingsForm {
  return {
    scope,
    apply: async () => true,
    useValue: () => undefined,
    set: () => undefined,
    setMapEntry: () => undefined,
    useExternal: (_k, base) => ({ value: base, current: base, set: () => undefined, saving: false }),
  };
}

const PROJECT_FORM = makeForm("project");

function pick(triggerLabel: string, option: string) {
  fireEvent.click(screen.getByRole("button", { name: triggerLabel }));
  fireEvent.click(within(screen.getByRole("listbox", { name: triggerLabel })).getByText(option));
}

afterEach(() => {
  useProject.setState({ project: null, lightEdit: false });
  closeSettings();
});

describe("MemoryPage (Rules & Memory)", () => {
  it("splits Rules & Instructions and Auto-Memory into header tabs with Master-Detail search and no fake entry modes", async () => {
    const { backend } = createBackend();
    render(<MemoryPage backend={backend} />);

    // Default tab is Rules & Instructions
    expect(await screen.findByRole("region", { name: "Workspace" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Cursor" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "GitHub Copilot (User)" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Claude Code (Auto Memory)" })).toBeNull();
    expect(screen.getByRole("heading", { name: "AGENTS.md" })).toBeInTheDocument();
    expect(screen.getByText("All coding agents")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Mode for/ })).toBeNull();

    // Search filters rules by path glob
    fireEvent.change(screen.getByPlaceholderText("Search rules & instructions..."), { target: { value: "tsx" } });
    expect(screen.getByRole("heading", { name: "react.mdc" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Workspace" })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("Search rules & instructions..."), { target: { value: "" } });

    // Switch to Auto-Memory tab
    fireEvent.click(screen.getByRole("tab", { name: /Auto-Memory/ }));
    expect(screen.getByRole("region", { name: "Claude Code (Auto Memory)" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "feedback_tests.md" })).toBeInTheDocument();
  });

  it("exposes per-provider auto-memory controls tailored to each driver and provider reset", async () => {
    useProject.setState({
      project: { name: "openidea", root: "/repo", trusted: true, workspace: false } as unknown as ProjectInfo,
    });
    const spy = createBackend();
    render(
      <SettingsFormContext.Provider value={PROJECT_FORM}>
        <MemoryPage backend={spy.backend} />
      </SettingsFormContext.Provider>,
    );

    await screen.findByRole("heading", { name: "AGENTS.md" });
    fireEvent.click(screen.getByRole("tab", { name: /Auto-Memory/ }));

    // Claude offers Default / On / Off (no Read Only)
    fireEvent.click(screen.getByRole("button", { name: "Auto-memory mode for Claude Code" }));
    const claudeListbox = screen.getByRole("listbox", { name: "Auto-memory mode for Claude Code" });
    expect(within(claudeListbox).queryByText("Read Only")).toBeNull();
    fireEvent.click(within(claudeListbox).getByText("Off"));
    await waitFor(() => expect(spy.setAutoCalls).toEqual([{ scope: "workspace", provider: "claude", mode: "off" }]));

    // Codex offers Read & Write / Read Only / Off / Default
    pick("Auto-memory mode for Codex", "Read & Write");
    await waitFor(() =>
      expect(spy.setAutoCalls).toEqual([
        { scope: "workspace", provider: "claude", mode: "off" },
        { scope: "workspace", provider: "codex", mode: "readWrite" },
      ]),
    );

    // Hermes displays Native config badge and toggles On / Off
    expect(screen.getByText("Native config")).toBeInTheDocument();
    pick("Auto-memory mode for Hermes Agent", "Off");
    await waitFor(() => expect(spy.setAutoCalls[2]).toEqual({ scope: "workspace", provider: "hermes", mode: "off" }));

    const resetButtons = screen.getAllByRole("button", { name: "Reset" });
    expect(resetButtons).toHaveLength(3);
    expect(resetButtons[2]).toBeDisabled();
    fireEvent.click(resetButtons[0]!);
    await waitFor(() => expect(spy.resetCalls).toEqual(["claude"]));
  });

  it("creates new rules and promotes auto-memory notes into AGENTS.md", async () => {
    useProject.setState({
      project: { name: "openidea", root: "/repo", trusted: true, workspace: false } as unknown as ProjectInfo,
    });
    const spy = createBackend();
    render(
      <SettingsFormContext.Provider value={PROJECT_FORM}>
        <MemoryPage backend={spy.backend} />
      </SettingsFormContext.Provider>,
    );

    await screen.findByRole("heading", { name: "AGENTS.md" });

    // 1. Add Rule dialog
    fireEvent.click(screen.getByRole("button", { name: "Add Rule or Instruction…" }));
    pick("Format", "Claude Rule (.claude/rules)");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "ipc-rules" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Paths" }), { target: { value: "crates/**/*.rs" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Content" }), { target: { value: "Keep disk I/O async." } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(spy.createCalls).toHaveLength(1));
    expect(spy.createCalls[0]).toMatchObject({
      scope: "workspace",
      target: "claudeRule",
      name: "ipc-rules",
      paths: ["crates/**/*.rs"],
      content: "Keep disk I/O async.",
    });
    expect(await screen.findByText("ipc-rules.md")).toBeInTheDocument();

    // 2. Switch to Auto-Memory tab and promote feedback_tests.md
    fireEvent.click(screen.getByRole("tab", { name: /Auto-Memory/ }));
    expect(await screen.findByRole("heading", { name: "feedback_tests.md" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Promote to AGENTS.md…" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Section heading (optional)" }), {
      target: { value: "Testing" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Promote" }));

    await waitFor(() => expect(spy.promoteCalls).toHaveLength(1));
    expect(spy.promoteCalls[0]).toMatchObject({
      sourceId: "claudeAuto::feedback_tests.md",
      heading: "Testing",
      removeSource: true,
    });
    await waitFor(() => expect(screen.queryByRole("heading", { name: "feedback_tests.md" })).toBeNull());
  });

  it("shows rollout count without '0 notes' when a provider has rollouts but no notes", async () => {
    const rolloutOnly: AgentMemoryCatalog = {
      ...INITIAL_CATALOG,
      providers: [
        {
          ...INITIAL_CATALOG.providers[1]!,
          noteCount: 0,
          rolloutCount: 3,
        },
      ],
    };
    const backend: MemoryBackend = {
      list: vi.fn(async () => rolloutOnly),
      setAuto: vi.fn(async () => rolloutOnly),
    };
    render(<MemoryPage backend={backend} />);
    await screen.findByRole("heading", { name: "AGENTS.md" });
    fireEvent.click(screen.getByRole("tab", { name: /Auto-Memory/ }));

    expect(screen.getByText("3 rollouts")).toBeInTheDocument();
    expect(screen.queryByText("0 notes")).toBeNull();
  });

  describe("in another language", () => {
    beforeEach(async () => {
      await act(() => setLocale("ru"));
    });
    afterEach(() => act(() => _resetI18nForTests()));

    it("translates why a rule was not created", async () => {
      const { backend } = createBackend();
      backend.create = vi.fn(async () =>
        Promise.reject(new Error("Memory name must not contain path separators or `..`")),
      );
      render(<MemoryPage backend={backend} />);
      fireEvent.click(await screen.findByRole("button", { name: "Добавить правило или инструкцию…" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Содержимое" }), { target: { value: "x" } });
      fireEvent.click(screen.getByRole("button", { name: "Создать" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("В имени не должно быть разделителей пути и `..`");
    });
  });
});
