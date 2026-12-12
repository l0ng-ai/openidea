import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { EnvSyncPlan, EnvSyncPlanItem } from "@/platform/ipc";
import { useRemote } from "@/platform/remote";
import { EnvSyncDialog } from "./EnvSyncDialog";
import {
  buildInitialSelections,
  filterPlanItems,
  hasSelectedExecutablePull,
  triStateForItems,
  useEnvSync,
} from "./store";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    call: vi.fn(),
  };
});

function makeItem(overrides: Partial<EnvSyncPlanItem> = {}): EnvSyncPlanItem {
  return {
    id: "claude.user.instructions::.claude/CLAUDE.md",
    adapterId: "claude.user.instructions",
    adapterVersion: 1,
    scope: "user",
    category: "instructions",
    agent: "claude",
    trust: "safeText",
    mergeStrategy: "wholeTextFile",
    label: "CLAUDE.md",
    displayPath: "~/.claude/CLAUDE.md",
    relativePath: ".claude/CLAUDE.md",
    status: "new",
    hasPathRewrite: false,
    defaultSelected: true,
    gitIgnored: false,
    executable: false,
    caseCollision: false,
    localSizeBytes: 120,
    remoteSizeBytes: null,
    localRawHash: "aaa",
    remoteRawHash: null,
    normalizedLocalHash: "aaa",
    normalizedRemoteHash: null,
    baselineHash: null,
    portabilityHints: [],
    warnings: [],
    pluginMeta: null,
    conflictDefault: "useSource",
    ...overrides,
  };
}

function makePlan(items: EnvSyncPlanItem[], remoteRebuilt = false): EnvSyncPlan {
  return {
    hostKey: "ssh://devbox",
    remoteHostId: "host-uuid-1",
    remoteRebuilt,
    remoteOs: "linux",
    remoteArch: "x86_64",
    localOs: "macos",
    localHome: "/Users/alice",
    remoteHome: "/home/coder",
    localWorkspace: null,
    remoteWorkspace: "/home/coder/app",
    adapterSchemaVersion: 1,
    items,
    counts: {
      total: items.length,
      newCount: items.filter((i) => i.status === "new").length,
      modifiedCount: items.filter((i) => i.status === "modified").length,
      identicalCount: items.filter((i) => i.status === "identical").length,
      remoteNewerCount: items.filter((i) => i.status === "remoteNewer").length,
      conflictCount: items.filter((i) => i.status === "conflict").length,
      remoteOnlyCount: items.filter((i) => i.status === "remoteOnly").length,
      executableCount: items.filter((i) => i.trust === "executable").length,
      warningCount: 0,
    },
  };
}

describe("envSync pure helpers", () => {
  it("computes tri-state checkboxes accurately", () => {
    const a = makeItem({ id: "a" });
    const b = makeItem({ id: "b" });
    expect(triStateForItems([a, b], {})).toBe("unchecked");
    expect(triStateForItems([a, b], { a: true })).toBe("indeterminate");
    expect(triStateForItems([a, b], { a: true, b: true })).toBe("checked");
  });

  it("filters by agent, status, and search", () => {
    const items = [
      makeItem({
        id: "1",
        agent: "claude",
        category: "instructions",
        status: "new",
        displayPath: "~/.claude/CLAUDE.md",
      }),
      makeItem({
        id: "2",
        agent: "copilot",
        category: "mcpConfig",
        status: "conflict",
        displayPath: "~/.copilot/mcp-config.json",
      }),
      makeItem({
        id: "3",
        agent: "codex",
        category: "skills",
        status: "identical",
        displayPath: "~/.codex/skills/x/SKILL.md",
      }),
    ];
    expect(
      filterPlanItems(items, { agentFilter: "copilot", statusFilter: "all", search: "" }).map((i) => i.id),
    ).toEqual(["2"]);
    expect(
      filterPlanItems(items, { agentFilter: "all", statusFilter: "changed", search: "" }).map((i) => i.id),
    ).toEqual(["1", "2"]);
    expect(
      filterPlanItems(items, { agentFilter: "all", statusFilter: "conflicts", search: "" }).map((i) => i.id),
    ).toEqual(["2"]);
  });

  it("never auto-selects executable items on Pull and flags executable Pull confirmation", () => {
    const safeRemote = makeItem({
      id: "safe-remote",
      status: "remoteOnly",
      trust: "safeText",
      defaultSelected: false,
    });
    const hookRemote = makeItem({
      id: "hook-remote",
      category: "hooks",
      status: "remoteOnly",
      trust: "executable",
      defaultSelected: false,
    });
    const plan = makePlan([safeRemote, hookRemote]);

    const { selected } = buildInitialSelections(plan, "pull");
    expect(selected["safe-remote"]).toBe(true);
    expect(selected["hook-remote"]).toBe(false);
    expect(hasSelectedExecutablePull(plan, "pull", selected)).toBe(false);
    expect(hasSelectedExecutablePull(plan, "pull", { ...selected, "hook-remote": true })).toBe(true);
    expect(hasSelectedExecutablePull(plan, "push", { "hook-remote": true })).toBe(false);
  });
});

describe("EnvSyncDialog", () => {
  beforeEach(() => {
    useEnvSync.setState({
      open: true,
      loading: false,
      applying: false,
      error: null,
      direction: "push",
      allowExecutablePull: false,
      lastResult: null,
      backups: [],
      activeTab: "sync",
    });
    useRemote.setState({
      session: {
        target: { kind: "ssh", config: "devbox" },
        root: "/home/coder/app",
        host: "devbox",
        os: "linux",
        commands: ["env_sync_remote_manifest"],
        idlePolicy: null,
        takenOver: false,
      },
      lost: null,
      takenOver: false,
      reconnecting: false,
    });
  });

  it("shows rebuilt-remote banner and enforces executable pull confirmation before Pull is enabled", () => {
    const hookItem = makeItem({
      id: "hook-1",
      category: "hooks",
      trust: "executable",
      status: "remoteOnly",
      label: "Claude Hooks",
      defaultSelected: false,
    });
    const plan = makePlan([hookItem], true);
    useEnvSync.setState({
      plan,
      direction: "pull",
      selectedIds: { "hook-1": true },
      conflictActions: { "hook-1": "useSource" },
      activeItemId: "hook-1",
      allowExecutablePull: false,
    });

    render(<EnvSyncDialog />);
    expect(screen.getByText(/Remote host or Dev Container was rebuilt/i)).toBeTruthy();

    const pullBtn = screen.getByRole("button", { name: "Pull (1)" }) as HTMLButtonElement;
    expect(pullBtn.disabled).toBe(true);

    const confirmBox = screen.getByLabelText(/reviewed the selected executable remote items/i);
    fireEvent.click(confirmBox);
    expect((screen.getByRole("button", { name: "Pull (1)" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
