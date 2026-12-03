import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  AgentMemoryCatalog,
  AgentMemoryKind,
  AgentMemoryMode,
  AgentMemorySource,
  AgentMemoryState,
  AutoMemoryMode,
  CreateAgentMemoryInput,
  McpScope,
  ProjectInfo,
  PromoteAgentMemoryInput,
} from "@/bindings";
import { closeSettings } from "@/features/settings/model/staging";
import { useProject } from "@/platform/project";
import { SettingsFormContext, type SettingsForm } from "@/workbench/contributions";
import { MemoryPage, type MemoryBackend } from "./MemoryPage";

function makeEntry(
  id: string,
  title: string,
  source: AgentMemorySource,
  kind: AgentMemoryKind,
  mode: AgentMemoryMode = "auto",
  extra: Partial<AgentMemoryState["entry"]> = {},
  origin: AgentMemoryState["origin"] = "none",
): AgentMemoryState {
  return {
    entry: {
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
    },
    mode,
    origin,
  };
}

const INITIAL_CATALOG: AgentMemoryCatalog = {
  autoMemory: "inherit",
  autoMemoryOrigin: "none",
  providers: [
    {
      provider: "claude",
      label: "Claude Code",
      mode: "readWrite",
      origin: "none",
      noteCount: 2,
      rolloutCount: 0,
      approxTokens: 240,
      storagePath: "/home/.claude/projects/repo/memory",
      supportsAutoControl: true,
      supportsFileExclusion: true,
      supportsReset: true,
    },
    {
      provider: "codex",
      label: "Codex",
      mode: "readOnly",
      origin: "workspace",
      noteCount: 1,
      rolloutCount: 3,
      approxTokens: 120,
      storagePath: "/home/.codex/memories",
      supportsAutoControl: true,
      supportsFileExclusion: false,
      supportsReset: true,
    },
  ],
  entries: [
    makeEntry("workspace::AGENTS.md", "AGENTS.md", "workspace", "instruction", "auto", {
      alsoIn: ["claudeWorkspace"],
    }),
    makeEntry("claudeAuto::feedback_tests.md", "feedback_tests.md", "claudeAuto", "autoNote", "auto", {
      category: "feedback",
    }),
    makeEntry("claudeAuto::MEMORY.md", "MEMORY.md", "claudeAuto", "autoNote", "auto", {
      valid: false,
      warnings: ["`MEMORY.md` exceeds Claude Code's startup limit"],
    }),
    makeEntry("cursorWorkspace::react.mdc", "react.mdc", "cursorWorkspace", "rule", "auto", {
      paths: ["src/**/*.tsx"],
    }),
    makeEntry(
      "copilotUser::legacy.instructions.md",
      "legacy.instructions.md",
      "copilotUser",
      "rule",
      "off",
      {},
      "user",
    ),
  ],
};

function createBackend() {
  let state: AgentMemoryCatalog = structuredClone(INITIAL_CATALOG);
  const setModeCalls: Array<{ id: string; scope: McpScope; mode: AgentMemoryMode }> = [];
  const setAutoCalls: Array<{ scope: McpScope; provider: string | null; mode: AutoMemoryMode }> = [];
  const createCalls: CreateAgentMemoryInput[] = [];
  const promoteCalls: PromoteAgentMemoryInput[] = [];
  const resetCalls: string[] = [];

  const backend: MemoryBackend = {
    list: vi.fn(async () => state),
    setMode: vi.fn(async (id, scope, mode) => {
      setModeCalls.push({ id, scope, mode });
      state = {
        ...state,
        entries: state.entries.map((e) => (e.entry.id === id ? { ...e, mode } : e)),
      };
      return state;
    }),
    setAuto: vi.fn(async (scope, provider, mode) => {
      setAutoCalls.push({ scope, provider, mode });
      state = { ...state, autoMemory: mode };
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
        entries: input.removeSource ? state.entries.filter((e) => e.entry.id !== input.sourceId) : state.entries,
      };
      return state;
    }),
    remove: vi.fn(async (id) => {
      state = { ...state, entries: state.entries.filter((e) => e.entry.id !== id) };
      return state;
    }),
    resetProvider: vi.fn(async (provider) => {
      resetCalls.push(provider);
      return state;
    }),
  };

  return { backend, setModeCalls, setAutoCalls, createCalls, promoteCalls, resetCalls };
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
  it("splits Rules & Instructions and Auto-Memory into header tabs with Master-Detail search", async () => {
    const { backend } = createBackend();
    render(<MemoryPage backend={backend} />);

    // Default tab is Rules & Instructions
    expect(await screen.findByRole("region", { name: "Workspace" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Cursor" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "GitHub Copilot (User)" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Claude Code (Auto Memory)" })).toBeNull();
    expect(screen.getByRole("heading", { name: "AGENTS.md" })).toBeInTheDocument();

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

  it("updates auto-memory policy, provider reset, and entry modes using active Settings scope", async () => {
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
    pick("Mode for AGENTS.md", "Off");
    await waitFor(() =>
      expect(spy.setModeCalls).toEqual([{ id: "workspace::AGENTS.md", scope: "workspace", mode: "off" }]),
    );

    fireEvent.click(screen.getByRole("tab", { name: /Auto-Memory/ }));
    pick("Auto-memory mode", "Read Only");
    await waitFor(() => expect(spy.setAutoCalls).toEqual([{ scope: "workspace", provider: null, mode: "readOnly" }]));

    const resetButtons = screen.getAllByRole("button", { name: "Reset" });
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
});
