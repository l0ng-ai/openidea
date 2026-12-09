import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AgentMemoryCatalog, AgentMemoryOverrides, AgentTask } from "@/bindings";
import { MemoryPicker } from "./MemoryPicker";
import { resolveSessionMemory } from "./memoryModel";
import { ContextMeter } from "./session/ContextMeter";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      agentContextUsage: vi.fn(async () => ({
        status: "ok",
        data: {
          model: "claude-sonnet-5-5",
          totalTokens: 12_000,
          maxTokens: 200_000,
          reservedTokens: 8_000,
          isAutoCompactEnabled: true,
          autoCompactThreshold: 180_000,
          categories: [
            { name: "System prompt", tokens: 4_000, kind: "system" },
            { name: "Memory files", tokens: 1_200, kind: null },
            { name: "Messages", tokens: 6_800, kind: null },
          ],
        },
      })),
    },
  };
});

const CATALOG: AgentMemoryCatalog = {
  workspaceTrusted: true,
  providers: [
    {
      provider: "claude",
      label: "Claude Code",
      mode: "readWrite",
      origin: "none",
      supportedModes: ["inherit", "readWrite", "off"],
      nativeConfigOnly: false,
      noteCount: 1,
      rolloutCount: 0,
      approxTokens: 100,
      supportsReset: true,
    },
    {
      provider: "codex",
      label: "Codex",
      mode: "inherit",
      origin: "none",
      supportedModes: ["inherit", "readWrite", "readOnly", "off"],
      nativeConfigOnly: false,
      noteCount: 1,
      rolloutCount: 2,
      approxTokens: 150,
      supportsReset: true,
    },
    {
      provider: "hermes",
      label: "Hermes Agent",
      mode: "readWrite",
      origin: "native",
      supportedModes: ["readWrite", "off"],
      nativeConfigOnly: true,
      noteCount: 1,
      rolloutCount: 0,
      approxTokens: 60,
      supportsReset: true,
    },
  ],
  entries: [
    {
      id: "workspace::AGENTS.md",
      title: "AGENTS.md",
      description: "Shared repo rules",
      kind: "instruction",
      source: "workspace",
      path: "/repo/AGENTS.md",
      approxTokens: 400,
      lineCount: 80,
      byteLen: 1600,
      writable: false,
      valid: true,
    },
    {
      id: "claudeWorkspace::CLAUDE.local.md",
      title: "CLAUDE.local.md",
      description: "Local Claude notes",
      kind: "instruction",
      source: "claudeWorkspace",
      path: "/repo/CLAUDE.local.md",
      approxTokens: 120,
      lineCount: 25,
      byteLen: 480,
      writable: false,
      valid: true,
    },
    {
      id: "claudeAuto::MEMORY.md",
      title: "MEMORY.md",
      description: "Claude auto index",
      kind: "autoNote",
      source: "claudeAuto",
      path: "/home/.claude/projects/repo/memory/MEMORY.md",
      approxTokens: 100,
      lineCount: 20,
      byteLen: 400,
      writable: true,
      valid: true,
    },
    {
      id: "cursorWorkspace::react.mdc",
      title: "react.mdc",
      description: "Cursor TSX rules",
      kind: "rule",
      source: "cursorWorkspace",
      path: "/repo/.cursor/rules/react.mdc",
      paths: ["src/**/*.tsx"],
      approxTokens: 90,
      lineCount: 18,
      byteLen: 360,
      writable: false,
      valid: true,
    },
  ],
};

function Harness({
  provider,
  catalog = CATALOG,
  onOpenFile,
}: {
  provider: string;
  catalog?: AgentMemoryCatalog;
  onOpenFile?: (path: string) => void;
}) {
  const [overrides, setOverrides] = useState<AgentMemoryOverrides>({ autoMemory: null });
  return (
    <MemoryPicker
      provider={provider}
      overrides={overrides}
      onChange={setOverrides}
      onOpenFile={onOpenFile}
      testData={{ catalog }}
    />
  );
}

describe("MemoryPicker", () => {
  it("lists natively loaded files read-only (with Open) and lets native Claude override Auto Memory", async () => {
    const opened: string[] = [];
    render(<Harness provider="claude" onOpenFile={(p) => opened.push(p)} />);

    const trigger = screen.getByRole("button", { name: "Memory" });
    expect(trigger).toHaveTextContent("Memory3");

    fireEvent.click(trigger);
    expect(await screen.findByText("Session Memory")).toBeInTheDocument();
    expect(screen.getByText("AGENTS.md")).toBeInTheDocument();
    expect(screen.getByText("CLAUDE.local.md")).toBeInTheDocument();
    expect(screen.getByText("MEMORY.md")).toBeInTheDocument();
    expect(screen.queryByText("react.mdc")).not.toBeInTheDocument();
    // No fake per-file switches
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();

    // Override Auto Memory to Off (Claude exposes Default / On / Off, not Read Only)
    const autoSelect = screen.getByRole("button", { name: "Session auto-memory mode" });
    fireEvent.click(autoSelect);
    const listbox = screen.getByRole("listbox", { name: "Session auto-memory mode" });
    expect(within(listbox).queryByText("Read Only")).not.toBeInTheDocument();
    fireEvent.click(within(listbox).getByText("Off"));
    expect(screen.getByText("Session")).toBeInTheDocument();

    // Reset clears auto-memory override
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(screen.queryByText("Session")).not.toBeInTheDocument());

    // Clicking Open opens the file directly
    const openLinks = screen.getAllByRole("button", { name: "Open" });
    fireEvent.click(openLinks[0]!);
    expect(opened).toEqual(["/repo/AGENTS.md"]);
  });

  it("shows Cursor rules without auto-memory dropdown and with an honest footer note", async () => {
    render(<Harness provider="cursor" />);

    fireEvent.click(screen.getByRole("button", { name: "Memory" }));
    expect(await screen.findByText("Session Memory")).toBeInTheDocument();
    expect(screen.getByText("AGENTS.md")).toBeInTheDocument();
    expect(screen.getByText("react.mdc")).toBeInTheDocument();
    expect(screen.queryByText("CLAUDE.local.md")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Session auto-memory mode" })).not.toBeInTheDocument();
    expect(screen.getByText("Instruction files are loaded directly by this agent.")).toBeInTheDocument();
  });

  it("marks workspace files as Untrusted workspace when the project is untrusted", async () => {
    render(<Harness provider="claude" catalog={{ ...CATALOG, workspaceTrusted: false }} />);

    fireEvent.click(screen.getByRole("button", { name: "Memory" }));
    expect(await screen.findAllByText("Untrusted workspace")).toHaveLength(2);
  });

  it("enables per-session auto-memory control only for native claude and codex (not ACP adapters, copilot, or hermes)", () => {
    const extended: AgentMemoryCatalog = {
      ...CATALOG,
      entries: [
        ...CATALOG.entries,
        {
          id: "codexAuto::memory_summary.md",
          title: "memory_summary.md",
          description: "Codex summary",
          kind: "autoNote",
          source: "codexAuto",
          path: "/home/.codex/memories/memory_summary.md",
          approxTokens: 150,
          lineCount: 30,
          byteLen: 600,
          writable: true,
          valid: true,
        },
        {
          id: "geminiWorkspace::GEMINI.md",
          title: "GEMINI.md",
          description: "Gemini workspace rules",
          kind: "instruction",
          source: "geminiWorkspace",
          path: "/repo/GEMINI.md",
          approxTokens: 70,
          lineCount: 15,
          byteLen: 280,
          writable: false,
          valid: true,
        },
        {
          id: "hermesAuto::work/USER.md",
          title: "work/USER.md",
          description: "Hermes profile note",
          kind: "autoNote",
          source: "hermesAuto",
          path: "/home/.hermes/profiles/work/memories/USER.md",
          approxTokens: 60,
          lineCount: 12,
          byteLen: 240,
          writable: true,
          valid: true,
        },
      ],
    };

    // Native Codex has per-session Read & Write / Read Only / Off control.
    const codex = resolveSessionMemory(extended, "codex");
    expect(codex.supportsSessionAutoControl).toBe(true);
    expect(codex.supportedModes).toEqual(["inherit", "readWrite", "readOnly", "off"]);
    expect(codex.groups.flatMap((g) => g.items.map((i) => i.id))).toContain("codexAuto::memory_summary.md");

    // External ACP adapters (`codex-acp`, `claude-acp`) still see their native files, but have NO fake session control.
    const codexAcp = resolveSessionMemory(extended, "codex-acp");
    expect(codexAcp.supportsSessionAutoControl).toBe(false);
    expect(codexAcp.groups.flatMap((g) => g.items.map((i) => i.id))).toContain("codexAuto::memory_summary.md");

    const claudeAcp = resolveSessionMemory(extended, "claude-acp");
    expect(claudeAcp.supportsSessionAutoControl).toBe(false);
    expect(claudeAcp.groups.flatMap((g) => g.items.map((i) => i.id))).toContain("claudeWorkspace::CLAUDE.local.md");

    // Copilot sees `CLAUDE.local.md` + `AGENTS.md`, without fake session auto-memory control.
    const copilot = resolveSessionMemory(extended, "copilot");
    expect(copilot.supportsSessionAutoControl).toBe(false);
    const copilotIds = copilot.groups.flatMap((g) => g.items.map((i) => i.id));
    expect(copilotIds).toContain("workspace::AGENTS.md");
    expect(copilotIds).toContain("claudeWorkspace::CLAUDE.local.md");
    expect(copilotIds).not.toContain("codexAuto::memory_summary.md");

    // Gemini sees `GEMINI.md` without session auto-memory control.
    const gemini = resolveSessionMemory(extended, "gemini");
    expect(gemini.supportsSessionAutoControl).toBe(false);
    expect(gemini.groups.flatMap((g) => g.items.map((i) => i.id))).toContain("geminiWorkspace::GEMINI.md");

    // Hermes (`hermes-work`) sees `hermesAuto`, marked nativeConfigOnly (no session override).
    const hermes = resolveSessionMemory(extended, "hermes-work");
    expect(hermes.supportsSessionAutoControl).toBe(false);
    expect(hermes.nativeConfigOnly).toBe(true);
    expect(hermes.groups.flatMap((g) => g.items.map((i) => i.id))).toContain("hermesAuto::work/USER.md");
  });

  it("opens Session Memory when clicking 'Memory files' in the ContextMeter breakdown", async () => {
    const onOpenMemory = vi.fn();
    const task: AgentTask = {
      id: "task-1",
      title: "Refactor",
      provider: "claude",
      model: "claude-sonnet-5-5",
      status: "ready",
      isolation: "local",
      cwd: "/repo",
      branch: "main",
      base: null,
      baseCommit: null,
      error: null,
      createdMs: 1,
      updatedMs: 1,
      config: [],
      commands: [],
      usage: { used: 12_000, size: 200_000, cost: null },
      queue: [],
      capabilities: {
        images: true,
        fork: true,
        rollback: true,
        steer: true,
        backgroundTasks: true,
        contextUsage: true,
      },
      resetsMs: null,
      retry: null,
      background: [],
      stats: { tokens: null, compressions: 0 },
    };

    render(
      <ContextMeter
        task={task}
        usage={task.usage}
        limits={[]}
        cost={null}
        turnTokens={null}
        now={Date.now()}
        onOpenMemory={onOpenMemory}
      />,
    );

    const meter = screen.getByRole("button", { name: /Context window/ });
    fireEvent.click(meter);
    const memBtn = await screen.findByRole("button", { name: "Memory files" });
    fireEvent.click(memBtn);
    expect(onOpenMemory).toHaveBeenCalledWith({ current: meter });
  });
});
