import { expect, it, vi } from "vitest";
import { openHome, refreshProviders, resolveDefaultProvider, savedDraft, startNewTask, useAgents } from "./store";
import { useProject } from "@/platform/project";

const p = (id: string, installed = true) => ({ id, installed }) as never;
const providers = [p("claude"), p("codex"), p("gemini", false)];

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: {
    agentProviders: async () => ({
      status: "ok",
      data: [
        { id: "claude", name: "Claude Code", installed: true },
        { id: "codex", name: "Codex", installed: true },
        { id: "gemini", name: "Gemini", installed: false },
      ],
    }),
  },
}));

it("runs tasks in the local checkout unless the user picked a worktree", () => {
  expect(savedDraft({}).isolation).toBe("local");
  // Saved before the choice was recorded: `worktree` was only the old default.
  expect(savedDraft({ provider: "codex", isolation: "worktree" })).toMatchObject({
    provider: "codex",
    isolation: "local",
  });
  expect(savedDraft({ isolation: "worktree", isolationChosen: true }).isolation).toBe("worktree");
  expect(savedDraft({ isolation: "local", isolationChosen: true }).isolation).toBe("local");
});

it("keeps a model comparison in worktrees across a reload", () => {
  const targets = [
    { id: "a", provider: "claude", config: {} },
    { id: "b", provider: "codex", config: {} },
  ];
  expect(savedDraft({ isolation: "worktree", compareTargets: targets }).isolation).toBe("worktree");
  expect(savedDraft({ isolation: "local", compareTargets: targets, compareIsolationChosen: true }).isolation).toBe(
    "local",
  );
  expect(savedDraft({ isolation: "worktree", compareTargets: targets.slice(0, 1) }).isolation).toBe("local");
});

it("resolves the default provider by pin, last used, then installation", () => {
  // A pinned settings id wins when installed.
  expect(resolveDefaultProvider(providers, "codex", "claude")).toBe("claude");
  // An uninstalled pin falls back to the last used one.
  expect(resolveDefaultProvider(providers, "codex", "gemini")).toBe("codex");
  // Empty pin: last used wins.
  expect(resolveDefaultProvider(providers, "codex", "")).toBe("codex");
  expect(resolveDefaultProvider(providers, "codex", undefined)).toBe("codex");
  // Neither candidate installed: first installed provider.
  expect(resolveDefaultProvider(providers, "gemini", "gemini")).toBe("claude");
  // Nothing installed at all: first known provider.
  expect(resolveDefaultProvider([p("claude", false), p("codex", false)], "gone", "gone")).toBe("claude");
  // No providers at all: the built-in claude.
  expect(resolveDefaultProvider([], "gone", "gone")).toBe("claude");
});

it("heals the draft's provider when the provider list arrives", async () => {
  useProject.setState({ project: { root: "/demo", trusted: true } as never });
  useAgents.setState((s) => ({ draft: { ...s.draft, provider: "gone" } }));

  await vi.waitFor(async () => {
    await refreshProviders();
    expect(useAgents.getState().draft.provider).toBe("claude");
  });

  // The settings pin wins over claude.
  useProject.setState({ settings: { agents: { defaultAgent: "codex" } } as never });
  useAgents.setState((s) => ({ draft: { ...s.draft, provider: "gone" } }));
  await vi.waitFor(async () => {
    await refreshProviders();
    expect(useAgents.getState().draft.provider).toBe("codex");
  });

  // An already-installed draft provider is left alone.
  useAgents.setState((s) => ({ draft: { ...s.draft, provider: "codex" } }));
  await refreshProviders();
  expect(useAgents.getState().draft.provider).toBe("codex");
});

it("applies the settings pin only when a brand-new task starts", () => {
  // The editor service this test env lacks is only needed past the pin-apply; ignore it.
  const attempt = (fn: () => void) => {
    try {
      fn();
    } catch {
      /* editor service not provided in this test */
    }
  };
  useProject.setState({ project: { root: "/demo", trusted: true } as never });
  useProject.setState({ settings: { agents: { defaultAgent: "claude" } } as never });
  useAgents.setState((s) => ({ draft: { ...s.draft, provider: "codex" } }));

  // The installed pin overrides the last-used agent on a new task.
  attempt(() => startNewTask());
  expect(useAgents.getState().draft.provider).toBe("claude");

  // Relocation mid-composition never re-applies the pin: openHome leaves the draft alone.
  useAgents.setState((s) => ({ draft: { ...s.draft, provider: "codex" } }));
  attempt(() => openHome());
  expect(useAgents.getState().draft.provider).toBe("codex");

  // An empty pin means last-used wins: the draft keeps its provider.
  useProject.setState({ settings: { agents: { defaultAgent: "" } } as never });
  useAgents.setState((s) => ({ draft: { ...s.draft, provider: "codex" } }));
  attempt(() => startNewTask());
  expect(useAgents.getState().draft.provider).toBe("codex");

  // An uninstalled pin is ignored.
  useProject.setState({ settings: { agents: { defaultAgent: "gemini" } } as never });
  useAgents.setState((s) => ({ draft: { ...s.draft, provider: "codex" } }));
  attempt(() => startNewTask());
  expect(useAgents.getState().draft.provider).toBe("codex");
});
