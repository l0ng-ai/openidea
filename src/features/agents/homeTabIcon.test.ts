import { afterEach, expect, it, vi } from "vitest";
import type { AgentProvider } from "@/bindings";
import type { EditorInput } from "@/workbench/contributions";
import { useContributions, useEditorTabTitles } from "@/workbench/contributions";
import { useProject } from "@/platform/project";
import { activate } from "./index";
import { HOME_KEY, HOME_KIND, providerLogo } from "./model";
import { disconnect, updateDraft, useAgents } from "./store";

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => false };
});

const homeInput: EditorInput = { kind: HOME_KIND, key: HOME_KEY, data: {} };

const provider = (id: string, base?: string): AgentProvider =>
  ({ id, name: id, installed: true, ...(base ? { base } : {}) }) as AgentProvider;

afterEach(() => {
  disconnect();
  useAgents.setState((s) => ({ providers: [], draft: { ...s.draft, provider: "claude" } }));
  useProject.setState({ project: null, settings: null });
});

it("follows the selected draft agent on the New Agent Task tab and notifies tabs when it changes", () => {
  useProject.setState({ project: null, settings: null });
  useAgents.setState((s) => ({ providers: [], draft: { ...s.draft, provider: "antigravity-acp" } }));
  const dispose = activate();
  try {
    const home = useContributions.getState().editorKinds.get(HOME_KIND)!;
    expect(home.icon?.(homeInput)).toBe("toolwindow-agents");

    const rev0 = useEditorTabTitles.getState().revision;
    useAgents.setState({
      providers: [
        provider("claude"),
        provider("codex"),
        provider("antigravity-acp"),
        provider("claude-work", "claude"),
      ],
    });
    expect(home.icon?.(homeInput)).toBe("agent-antigravity-acp");
    const rev1 = useEditorTabTitles.getState().revision;
    expect(rev1).toBeGreaterThan(rev0);

    // Switching agents updates both the resolved icon and the tab revision.
    updateDraft({ provider: "codex" });
    expect(home.icon?.(homeInput)).toBe("agent-codex");
    const rev2 = useEditorTabTitles.getState().revision;
    expect(rev2).toBeGreaterThan(rev1);

    // Duplicated agents inherit their base provider's logo.
    updateDraft({ provider: "claude-work" });
    expect(home.icon?.(homeInput)).toBe("agent-claude");
    const rev3 = useEditorTabTitles.getState().revision;
    expect(rev3).toBeGreaterThan(rev2);

    // A removed/unknown draft provider falls back to the first available provider.
    updateDraft({ provider: "removed-agent" });
    expect(home.icon?.(homeInput)).toBe("agent-claude");

    // Re-fetching the same provider list does not needlessly re-render tabs.
    const revBeforeSame = useEditorTabTitles.getState().revision;
    useAgents.setState({
      providers: [
        provider("claude"),
        provider("codex"),
        provider("antigravity-acp"),
        provider("claude-work", "claude"),
      ],
    });
    expect(useEditorTabTitles.getState().revision).toBe(revBeforeSame);

    // A custom icon from the agent file replaces the bundled logo.
    updateDraft({ provider: "codex" });
    const custom = { ...provider("codex"), icon: { url: "https://example.com/codex.svg" } } as AgentProvider;
    const revBeforeCustom = useEditorTabTitles.getState().revision;
    useAgents.setState({ providers: [provider("claude"), custom] });
    expect(home.icon?.(homeInput)).toBe(providerLogo(custom));
    expect(home.icon?.(homeInput)).not.toBe("agent-codex");
    expect(useEditorTabTitles.getState().revision).toBeGreaterThan(revBeforeCustom);
  } finally {
    dispose();
  }

  const revAfterDispose = useEditorTabTitles.getState().revision;
  updateDraft({ provider: "codex" });
  expect(useEditorTabTitles.getState().revision).toBe(revAfterDispose);
});
