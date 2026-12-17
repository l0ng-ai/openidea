import { useMemo, type ReactNode } from "react";
import { create } from "zustand";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { buildPageTree } from "@/features/settings/model/pages";
import { stage, useSettingsDialog } from "@/features/settings/model/staging";
import { validateSettings } from "@/features/settings/model/schema";
import { SettingsFormContext, useSettingsPages, type SettingsForm } from "@/workbench/contributions";
import { AgentPolicyPage } from "./AgentPolicyPage";
import { activateSettingsPages } from "./index";
import { useAgents } from "./store";
import { AGENTS_GROUP, POLICY_PAGE } from "./model";

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      settingsProjectBlockedCommands: vi.fn(async () => ({ status: "ok", data: ["shutdown*", "npm publish*"] })),
    },
  };
});

const useFormStore = create<{
  agentSecurity?: unknown;
  approvals?: string;
  blocked?: string[];
  defaultAgent?: string;
  staged: Array<[string, unknown]>;
}>(() => ({
  agentSecurity: undefined,
  approvals: "bypass",
  staged: [],
}));

beforeEach(() => {
  useSettingsDialog.setState({
    base: validateSettings(undefined),
    globalBase: validateSettings(undefined),
    staged: {},
    error: null,
  });
});

function FormWrapper({ children }: { children: ReactNode }) {
  const form = useMemo<SettingsForm>(
    () => ({
      scope: "global",
      apply: async () => true,
      useValue: (key) =>
        useFormStore((s) =>
          key === "agentSecurity"
            ? s.agentSecurity
            : key === "agents.newTaskApprovals"
              ? s.approvals
              : key === "agents.defaultAgent"
                ? s.defaultAgent
                : undefined,
        ),
      set: (key, value) => {
        if (key === "agentSecurity") {
          useFormStore.setState((s) => ({
            agentSecurity: value,
            staged: [...s.staged, [key, value]],
          }));
        } else if (key === "agents.newTaskApprovals") {
          useFormStore.setState((s) => ({
            approvals: String(value),
            staged: [...s.staged, [key, value]],
          }));
        } else if (key === "agents.defaultAgent") {
          useFormStore.setState((s) => ({
            defaultAgent: String(value),
            staged: [...s.staged, [key, value]],
          }));
        }
      },
      setMapEntry: () => undefined,
      useExternal: (_key, base) => ({
        value: base,
        current: base,
        set: () => undefined,
        saving: false,
      }),
    }),
    [],
  );
  return <SettingsFormContext.Provider value={form}>{children}</SettingsFormContext.Provider>;
}

function ProjectFormWrapper({ children }: { children: ReactNode }) {
  const form = useMemo<SettingsForm>(
    () => ({
      scope: "project",
      apply: async () => true,
      // The real form's `useValue` falls back to the merged effective settings when nothing
      // is staged; a user-level block must not reach the project's own list through it.
      useValue: (key) =>
        useFormStore((s) =>
          key === "agentSecurity.blockedCommands"
            ? (s.blocked ?? ["rm -rf *", "shutdown*", "npm publish*"])
            : undefined,
        ),
      set: (key, value) => {
        if (key === "agentSecurity.blockedCommands") {
          useFormStore.setState((s) => ({
            blocked: value as string[],
            staged: [...s.staged, [key, value]],
          }));
          // The real form stages into the dialog store; the component reads its edits there.
          stage(POLICY_PAGE, "project", key, value);
        }
      },
      setMapEntry: () => undefined,
      useExternal: (_key, base) => ({
        value: base,
        current: base,
        set: () => undefined,
        saving: false,
      }),
    }),
    [],
  );
  return <SettingsFormContext.Provider value={form}>{children}</SettingsFormContext.Provider>;
}

describe("Permissions sub-page", () => {
  it("registers under Agents group in settings", () => {
    const dispose = activateSettingsPages();
    try {
      const tree = buildPageTree(useSettingsPages.getState().pages.values());
      const agentsGroup = tree.find((n) => n.title === AGENTS_GROUP);
      expect(agentsGroup).toBeDefined();
      const policyNode = agentsGroup?.children.find((n) => n.key === POLICY_PAGE);
      expect(policyNode?.title).toBe("Permissions");
      // A project only adds blocked commands on top of the user's rules.
      expect(policyNode?.page?.projectScope).toBe(true);
    } finally {
      dispose();
    }
  });

  it("pins the default agent from the installed providers", () => {
    useFormStore.setState({ agentSecurity: undefined, approvals: "bypass", defaultAgent: undefined, staged: [] });
    useAgents.setState({
      providers: [
        { id: "claude", name: "Claude Code", installed: true },
        { id: "codex", name: "Codex", installed: true },
        { id: "gemini", name: "Gemini", installed: false },
      ] as never,
    });
    render(
      <FormWrapper>
        <AgentPolicyPage />
      </FormWrapper>,
    );

    const policy = screen.getByRole("region", { name: "Permissions" });
    const select = within(policy).getByRole("button", { name: "Default agent" });
    fireEvent.click(select);
    const menu = screen.getByRole("listbox", { name: "Default agent" });
    expect(within(menu).getByText("Claude Code")).toBeInTheDocument();
    expect(within(menu).getByText("Codex")).toBeInTheDocument();
    // Uninstalled providers never show as choices.
    expect(within(menu).queryByText("Gemini")).toBeNull();

    // The menu is still open from the trigger click; pick Codex from it.
    fireEvent.click(within(menu).getByText("Codex"));
    expect(useFormStore.getState().staged).toEqual([["agents.defaultAgent", "codex"]]);
  });

  it("links default approval mode with command rules and stages edits via SettingsForm", () => {
    useFormStore.setState({
      agentSecurity: undefined,
      approvals: "bypass",
      staged: [],
    });
    render(
      <FormWrapper>
        <AgentPolicyPage />
      </FormWrapper>,
    );

    const policy = screen.getByRole("region", { name: "Permissions" });
    expect(within(policy).getByRole("status")).toHaveTextContent(/Command rules are skipped/);
    expect(within(policy).getByText("rm -rf *")).toBeInTheDocument();

    // Switching to Asking for approval removes the bypass notice.
    fireEvent.click(within(policy).getByRole("button", { name: "New tasks start" }));
    fireEvent.click(within(screen.getByRole("listbox", { name: "New tasks start" })).getByText("Asking for approval"));
    expect(within(policy).queryByRole("status")).toBeNull();

    const addPattern = (section: string, pattern: string) => {
      const region = within(policy).getByRole("region", { name: section });
      fireEvent.click(within(region).getByRole("button", { name: "Add" }));
      const input = within(region).getByRole("textbox");
      fireEvent.change(input, { target: { value: pattern } });
      fireEvent.keyDown(input, { key: "Enter" });
    };
    const removePattern = (section: string, pattern: string) => {
      const region = within(policy).getByRole("region", { name: section });
      fireEvent.mouseDown(within(region).getByRole("option", { name: pattern }));
      fireEvent.click(within(region).getByRole("button", { name: "Remove" }));
    };

    addPattern("Allowed Commands", "cargo test*");
    expect(within(policy).getByText("cargo test*")).toBeInTheDocument();
    removePattern("Allowed Commands", "cargo test*");
    expect(within(policy).queryByText("cargo test*")).toBeNull();

    addPattern("Blocked Commands", "git push --force*");
    expect(within(policy).getByText("git push --force*")).toBeInTheDocument();
    removePattern("Blocked Commands", "git push --force*");
    expect(within(policy).queryByText("git push --force*")).toBeNull();
    expect(useFormStore.getState().staged).toHaveLength(5);
  });

  it("project scope edits only this project's blocked commands", async () => {
    useFormStore.setState({
      agentSecurity: undefined,
      approvals: "bypass",
      blocked: ["npm publish*"],
      staged: [],
    });
    render(
      <ProjectFormWrapper>
        <AgentPolicyPage />
      </ProjectFormWrapper>,
    );

    // The layer load resolves before the editor appears.
    const policy = await screen.findByRole("region", { name: "Permissions" });
    expect(within(policy).queryByRole("button", { name: "New tasks start" })).toBeNull();
    expect(within(policy).getByText(/These add to your user-level blocked commands/)).toBeInTheDocument();

    const region = within(policy)
      .getAllByRole("region", { name: "Blocked Commands" })
      .find((r) => within(r).queryByRole("button", { name: "Add" })) as HTMLElement;
    // The file's own patterns show, one it repeats from the built-in list included.
    expect(within(region).getByText("npm publish*")).toBeInTheDocument();
    expect(within(region).getByText("shutdown*")).toBeInTheDocument();
    expect(within(region).queryByText("rm -rf *")).toBeNull();

    fireEvent.click(within(region).getByRole("button", { name: "Add" }));
    const input = within(region).getByRole("textbox");
    fireEvent.change(input, { target: { value: "rm -rf *" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // The write keeps the file's patterns and copies none of the others into it.
    expect(useFormStore.getState().staged).toEqual([
      ["agentSecurity.blockedCommands", ["shutdown*", "npm publish*", "rm -rf *"]],
    ]);

    // Applied: the file is read again rather than showing the list from before the edit.
    const ipc = await import("@/platform/ipc");
    vi.mocked(ipc.commands.settingsProjectBlockedCommands).mockResolvedValueOnce({ status: "ok", data: ["curl*"] });
    act(() => useSettingsDialog.setState({ base: validateSettings(undefined), staged: {} }));
    expect(await within(region).findByText("curl*")).toBeInTheDocument();
    expect(within(region).queryByText("npm publish*")).toBeNull();

    // Reset removes the key: nothing of the project's own is left.
    act(() => stage(POLICY_PAGE, "project", "agentSecurity.blockedCommands", null));
    expect(within(region).queryByText("curl*")).toBeNull();
  });

  it("keeps editing off after a failed layer read and retries on demand", async () => {
    const ipc = await import("@/platform/ipc");
    vi.mocked(ipc.commands.settingsProjectBlockedCommands).mockRejectedValueOnce(new Error("read failed"));
    useFormStore.setState({ agentSecurity: undefined, approvals: "bypass", blocked: undefined, staged: [] });
    render(
      <ProjectFormWrapper>
        <AgentPolicyPage />
      </ProjectFormWrapper>,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Could not read this project's blocked commands/);
    // No editor while the list is unknown, so an empty list cannot be edited and saved over it.
    expect(screen.queryByRole("textbox")).toBeNull();

    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    const region = (await screen.findAllByRole("region", { name: "Blocked Commands" })).find((r) =>
      within(r).queryByRole("button", { name: "Add" }),
    ) as HTMLElement;
    expect(within(region).getByText("npm publish*")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
