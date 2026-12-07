import { useMemo, type ReactNode } from "react";
import { create } from "zustand";
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { buildPageTree } from "@/features/settings/model/pages";
import { SettingsFormContext, useSettingsPages, type SettingsForm } from "@/workbench/contributions";
import { AgentPolicyPage } from "./AgentPolicyPage";
import { activateSettingsPages } from "./index";
import { AGENTS_GROUP, POLICY_PAGE } from "./model";

const useFormStore = create<{ agentSecurity?: unknown; approvals?: string; staged: Array<[string, unknown]> }>(() => ({
  agentSecurity: undefined,
  approvals: "bypass",
  staged: [],
}));

function FormWrapper({ children }: { children: ReactNode }) {
  const form = useMemo<SettingsForm>(
    () => ({
      scope: "global",
      apply: async () => true,
      useValue: (key) =>
        useFormStore((s) =>
          key === "agentSecurity" ? s.agentSecurity : key === "agents.newTaskApprovals" ? s.approvals : undefined,
        ),
      set: (key, value) => {
        if (key === "agentSecurity") {
          useFormStore.setState((s) => ({ agentSecurity: value, staged: [...s.staged, [key, value]] }));
        } else if (key === "agents.newTaskApprovals") {
          useFormStore.setState((s) => ({ approvals: String(value), staged: [...s.staged, [key, value]] }));
        }
      },
      setMapEntry: () => undefined,
      useExternal: (_key, base) => ({ value: base, current: base, set: () => undefined, saving: false }),
    }),
    [],
  );
  return <SettingsFormContext.Provider value={form}>{children}</SettingsFormContext.Provider>;
}

describe("Permissions sub-page", () => {
  it("registers under Agents group in settings without project scope", () => {
    const dispose = activateSettingsPages();
    try {
      const tree = buildPageTree(useSettingsPages.getState().pages.values());
      const agentsGroup = tree.find((n) => n.title === AGENTS_GROUP);
      expect(agentsGroup).toBeDefined();
      const policyNode = agentsGroup?.children.find((n) => n.key === POLICY_PAGE);
      expect(policyNode?.title).toBe("Permissions");
      // A project's settings file can't decide what agents run without asking.
      expect(policyNode?.page?.projectScope).not.toBe(true);
    } finally {
      dispose();
    }
  });

  it("links default approval mode with command rules and stages edits via SettingsForm", () => {
    useFormStore.setState({ agentSecurity: undefined, approvals: "bypass", staged: [] });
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
});
