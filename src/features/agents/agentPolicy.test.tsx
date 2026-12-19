import { useMemo, type ReactNode } from "react";
import { create } from "zustand";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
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
      // Both layers come back with the built-in defaults merged in; only the project's own
      // entry may differ, as `layer` fills defaults over the file.
      settingsGetLayer: vi.fn(
        (scope: "project" | "global") =>
          Promise.resolve({
            agentSecurity: {
              blockedCommands:
                scope === "project" ? ["rm -rf *", "shutdown*", "npm publish*"] : ["rm -rf *", "shutdown*"],
            },
          }) as never,
      ),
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
    // Only the project's own pattern shows; built-ins live at user level and stay hidden.
    expect(within(region).getByText("npm publish*")).toBeInTheDocument();
    expect(within(region).queryByText("rm -rf *")).toBeNull();

    fireEvent.click(within(region).getByRole("button", { name: "Add" }));
    const input = within(region).getByRole("textbox");
    fireEvent.change(input, { target: { value: "rm -rf *" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // The staged write copies no built-ins into the project's settings file.
    expect(useFormStore.getState().staged).toEqual([["agentSecurity.blockedCommands", ["npm publish*", "rm -rf *"]]]);
  });
});
