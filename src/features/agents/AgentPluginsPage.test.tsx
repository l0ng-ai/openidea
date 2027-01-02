import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  AgentPluginCatalog,
  AgentPluginPreview,
  AgentPluginSource,
  AgentPluginState,
  InstallAgentPluginRequest,
  McpScope,
  ProjectInfo,
} from "@/bindings";
import { closeSettings } from "@/features/settings/model/staging";
import * as actions from "@/platform/actions";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { SettingsFormContext, type SettingsForm } from "@/workbench/contributions";
import { AgentPluginsPage, type PluginsBackend } from "./AgentPluginsPage";

function makePlugin(
  id: string,
  source: AgentPluginSource,
  scope: McpScope,
  enabled = true,
  extraPlugin: Partial<AgentPluginState["plugin"]> = {},
  extraState: Partial<AgentPluginState> = {},
): AgentPluginState {
  return {
    plugin: {
      id: `${id}-${source}-${scope}`,
      name: id,
      displayName: id,
      version: "1.0.0",
      description: `${id} bundle`,
      source,
      scope,
      formats: ["claude"],
      rootPath: `/plugins/${source}/${scope}/${id}`,
      defaultEnabled: true,
      approxTokens: 480,
      capabilities: {
        skillCount: 2,
        skillNames: ["deploy", "diag"],
        mcpCount: 1,
        mcpNames: ["cloud-mcp"],
        ruleCount: 1,
        subagentCount: 0,
        commandCount: 0,
        requiresConsent: false,
      },
      valid: true,
      ...extraPlugin,
    },
    enabled,
    origin: "none",
    consentRequired: false,
    ...extraState,
  };
}

const SAMPLE_CATALOG: AgentPluginCatalog = {
  projectedSkills: 58,
  projectedMcpServers: 3,
  projectedRules: 2,
  marketplaces: [
    {
      id: "github/awesome-copilot",
      name: "awesome-copilot",
      source: "github/awesome-copilot",
      scope: "user",
      discovered: false,
    },
  ],
  plugins: [
    makePlugin("azure", "copilotUser", "user", true, {
      version: "1.2.106",
      formats: ["copilot", "claude"],
      capabilities: {
        skillCount: 28,
        skillNames: ["azure-ai"],
        mcpCount: 1,
        mcpNames: ["azure"],
        ruleCount: 0,
        subagentCount: 0,
        commandCount: 0,
        stdioCommands: ["azure: npx -y @azure/mcp server start"],
        requiresConsent: true,
      },
    }),
    makePlugin(
      "azure",
      "claudeUser",
      "workspace",
      false,
      {
        id: "azure-claude-workspace",
        formats: ["claude"],
        capabilities: {
          skillCount: 28,
          mcpCount: 1,
          ruleCount: 0,
          subagentCount: 0,
          commandCount: 0,
          hookFiles: ["hooks/hooks.json"],
          stdioCommands: ["azure: npx -y @azure/mcp server start"],
          lspCommands: ["go: gopls serve"],
          monitorCommands: ["status: tail -F app.log"],
          extensions: ["extensions/demo"],
          capabilityHash: "abc123",
          requiresConsent: true,
        },
      },
      { consentRequired: true, origin: "consent" },
    ),
  ],
};

function createMockBackend(initial: AgentPluginCatalog = SAMPLE_CATALOG) {
  let state = structuredClone(initial);
  const calls = {
    setEnabled: [] as Array<{ id: string; scope: McpScope; enabled: boolean; approve: boolean }>,
    install: [] as InstallAgentPluginRequest[],
    addMarketplace: [] as Array<{ scope: McpScope; source: string }>,
    browsed: [] as string[],
  };

  const backend: PluginsBackend = {
    list: async () => structuredClone(state),
    addMarketplace: async (scope, source) => {
      calls.addMarketplace.push({ scope, source });
      state = {
        ...state,
        marketplaces: [
          ...state.marketplaces,
          { id: source, name: source.split("/").pop() ?? source, source, scope, discovered: false },
        ],
      };
      return structuredClone(state);
    },
    removeMarketplace: async (_scope, source) => {
      state = { ...state, marketplaces: state.marketplaces.filter((m) => m.source !== source) };
      return structuredClone(state);
    },
    setEnabled: async (id, scope, enabled, approveCapabilities = false) => {
      calls.setEnabled.push({ id, scope, enabled, approve: approveCapabilities });
      state = {
        ...state,
        plugins: state.plugins.map((p) =>
          p.plugin.id === id
            ? {
                ...p,
                enabled,
                consentRequired: approveCapabilities ? false : p.consentRequired,
                origin: approveCapabilities ? "none" : p.origin,
              }
            : p,
        ),
      };
      return structuredClone(state);
    },
    browseMarketplace: async (source) => {
      calls.browsed.push(source);
      return {
        source,
        marketplaceName: "acme-mkt",
        owner: "acme",
        repo: "plugins",
        gitRef: "main",
        treeSha: "1111111111111111111111111111111111111111",
        candidates: [
          {
            name: "k8s-ops",
            displayName: "k8s-ops",
            version: "2.1.0",
            description: "Kubernetes cluster diagnostics",
            marketplace: "acme-mkt",
            iconUrl: "https://github.com/acme.png?size=64",
            iconDarkUrl: null,
            sourceSpec: "acme/plugins/k8s-ops#main",
            subpath: "k8s-ops",
            alreadyInstalledUser: false,
            alreadyInstalledWorkspace: false,
          },
        ],
      };
    },
    preview: async (): Promise<AgentPluginPreview> => ({
      sourceKind: "github",
      owner: "acme",
      repo: "plugins",
      gitRef: "main",
      treeSha: "1111111111111111111111111111111111111111",
      subpath: "k8s-ops",
      marketplace: "acme-mkt",
      name: "k8s-ops",
      displayName: "k8s-ops",
      version: "2.1.0",
      description: "Kubernetes cluster diagnostics",
      iconUrl: "https://github.com/acme.png?size=64",
      iconDarkUrl: null,
      formats: ["claude", "copilot", "codex"],
      capabilities: {
        skillCount: 3,
        mcpCount: 1,
        ruleCount: 0,
        subagentCount: 0,
        commandCount: 0,
        stdioCommands: ["k8s: npx -y k8s-mcp"],
        hookFiles: ["hooks/hooks.json"],
        capabilityHash: "hash-k8s",
        requiresConsent: true,
      },
      files: [{ path: "SKILL.md", size: 120, executable: false, symlink: false }],
      scanWarnings: [{ kind: "executableScript", file: "scripts/run.sh", message: "Contains executable script" }],
      targets: [
        {
          harness: "claude",
          supported: true,
          workspaceSupported: true,
          installedUser: false,
          installedWorkspace: false,
          overwriteRequired: false,
        },
        {
          harness: "copilot",
          supported: true,
          workspaceSupported: true,
          installedUser: true,
          installedWorkspace: false,
          overwriteRequired: true,
        },
        {
          harness: "codex",
          supported: false,
          reason: "Codex installs only from marketplaces it knows",
          workspaceSupported: true,
          installedUser: false,
          installedWorkspace: false,
          overwriteRequired: false,
        },
        {
          harness: "gemini",
          supported: false,
          reason: "Gemini CLI reads `gemini-extension.json`",
          workspaceSupported: true,
          installedUser: false,
          installedWorkspace: false,
          overwriteRequired: false,
        },
      ],
    }),
    install: async (req) => {
      calls.install.push(req);
      state = {
        ...state,
        plugins: [...state.plugins, makePlugin("k8s-ops", `${req.harness}User` as AgentPluginSource, req.scope)],
      };
      return structuredClone(state);
    },
  };
  return { backend, calls };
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

describe("AgentPluginsPage", () => {
  afterEach(() => {
    closeSettings();
    useProject.setState({ project: null });
    vi.restoreAllMocks();
  });

  it("groups by agent and scope in Master-Detail, deep-links included items, and approves capabilities", async () => {
    useProject.setState({
      project: { root: "/repo", name: "repo", trusted: true, isGit: true } as ProjectInfo,
    });
    const execSpy = vi.spyOn(actions, "executeAction").mockResolvedValue(true);
    const { backend, calls } = createMockBackend();
    render(<AgentPluginsPage backend={backend} />);

    expect(await screen.findByRole("region", { name: "GitHub Copilot · User" })).toBeInTheDocument();
    const claudeRegion = screen.getByRole("region", { name: "Claude Code · Workspace" });
    expect(claudeRegion).toBeInTheDocument();

    // First selected plugin's detail pane links to Skills.
    fireEvent.click(screen.getByRole("button", { name: "View in Skills →" }));
    expect(execSpy).toHaveBeenCalledWith("file.settings", "agents.skills");

    // Select the plugin requiring approval and approve via Consent Dialog.
    fireEvent.click(within(claudeRegion).getByRole("button", { name: /azure/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Review & Enable…" }));
    const dialog = await screen.findByRole("dialog", { name: /Approve Plugin Capabilities/ });
    expect(within(dialog).getByText("azure: npx -y @azure/mcp server start")).toBeInTheDocument();
    expect(within(dialog).getByText("Language Server Process")).toBeInTheDocument();
    expect(within(dialog).getByText("Background Monitor")).toBeInTheDocument();
    expect(within(dialog).getByText("status: tail -F app.log")).toBeInTheDocument();
    expect(within(dialog).getByText("Copilot Extension")).toBeInTheDocument();
    expect(within(dialog).getByText("extensions/demo")).toBeInTheDocument();
    expect(within(dialog).getByText("go: gopls serve")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Trust & Enable Plugin" }));

    await waitFor(() =>
      expect(calls.setEnabled).toContainEqual({
        id: "azure-claude-workspace",
        scope: "workspace",
        enabled: true,
        approve: true,
      }),
    );
  });

  it("browses Marketplace tab and enforces target agent, capability, and scan consent on install", async () => {
    useProject.setState({
      project: { root: "/repo", name: "repo", trusted: true, isGit: true } as ProjectInfo,
    });
    const { backend, calls } = createMockBackend();
    render(
      <SettingsFormContext.Provider value={PROJECT_FORM}>
        <AgentPluginsPage backend={backend} />
      </SettingsFormContext.Provider>,
    );

    fireEvent.click(await screen.findByRole("tab", { name: "Marketplace" }));
    expect(await screen.findByRole("heading", { name: "k8s-ops" })).toBeInTheDocument();
    // Marketplace list row renders its resolved plugin icon with `no-referrer` and falls back cleanly on error.
    const marketImgs = document.querySelectorAll("img");
    expect(marketImgs.length).toBeGreaterThanOrEqual(1);
    expect(marketImgs[0]).toHaveAttribute("src", "https://github.com/acme.png?size=64");
    expect(marketImgs[0]).toHaveAttribute("referrerpolicy", "no-referrer");
    fireEvent.error(marketImgs[0]!);
    expect(marketImgs[0]).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Preview & Install…" }));

    const installDlg = await screen.findByRole("dialog", { name: "Install Agent Plugin" });
    await within(installDlg).findByLabelText("Target agent");
    // Preview header renders its resolved plugin icon too.
    expect(installDlg.querySelector("img")).toHaveAttribute("src", "https://github.com/acme.png?size=64");

    expect(within(installDlg).queryByLabelText("Replace the existing plugin directory")).toBeNull();
    const targetAgent = within(installDlg).getByLabelText("Target agent");
    fireEvent.click(targetAgent);
    const agentList = await screen.findByRole("listbox", { name: "Target agent" });
    expect(within(agentList).getByText(/Gemini CLI.*gemini-extension\.json/)).toBeInTheDocument();
    expect(within(agentList).getByText(/Codex.*marketplaces it knows/)).toBeInTheDocument();
    fireEvent.click(within(agentList).getByText("GitHub Copilot"));

    const install = within(installDlg).getByRole("button", { name: "Trust & Install Plugin" });
    expect(install).toBeDisabled();
    fireEvent.click(
      within(installDlg).getByLabelText(
        "Approve bundled MCP server, language server, monitor, extension and lifecycle hook execution",
      ),
    );
    fireEvent.click(within(installDlg).getByLabelText("Confirm static security scan warnings"));
    expect(install).toBeDisabled();
    fireEvent.click(within(installDlg).getByLabelText("Replace the existing plugin directory"));
    fireEvent.click(install);

    await waitFor(() => expect(calls.install).toHaveLength(1));
    expect(calls.install[0]).toMatchObject({
      sourceKind: "github",
      owner: "acme",
      repo: "plugins",
      treeSha: "1111111111111111111111111111111111111111",
      subpath: "k8s-ops",
      scope: "workspace",
      harness: "copilot",
      approveCapabilities: true,
      confirmWarnings: true,
    });
  });

  it("manages suggested marketplaces from the gear menu", async () => {
    const { backend, calls } = createMockBackend();
    render(<AgentPluginsPage backend={backend} />);

    await screen.findByRole("region", { name: "GitHub Copilot · User" });
    fireEvent.click(screen.getByRole("button", { name: "Plugin options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Manage Marketplaces…" }));

    const dialog = await screen.findByRole("dialog", { name: "Plugin Marketplaces" });
    expect(within(dialog).getByText("Suggested Marketplaces")).toBeInTheDocument();
    const suggestedRow = within(dialog).getByText("Claude Official Plugins").closest("div")?.parentElement;
    expect(suggestedRow).not.toBeNull();
    fireEvent.click(within(suggestedRow!).getByRole("button", { name: "Add" }));

    await waitFor(() =>
      expect(calls.addMarketplace).toEqual([{ scope: "user", source: "anthropics/claude-plugins-official" }]),
    );
    await waitFor(() => expect(within(dialog).queryByText("Suggested Marketplaces")).toBeNull());
  });

  describe("in another language", () => {
    beforeEach(async () => {
      await act(() => setLocale("ru"));
    });
    afterEach(() => act(() => _resetI18nForTests()));

    it("translates why a marketplace did not open", async () => {
      const { backend } = createMockBackend();
      backend.browseMarketplace = vi.fn(async () =>
        Promise.reject(new Error("No marketplace.json or agent plugin found at /tmp/none")),
      );
      render(<AgentPluginsPage backend={backend} />);
      fireEvent.click(await screen.findByRole("tab", { name: "Маркетплейс" }));
      expect(await screen.findByText("В /tmp/none нет ни marketplace.json, ни плагина агента")).toBeInTheDocument();
    });

    it("translates why an agent can't take the plugin", async () => {
      const { backend } = createMockBackend();
      render(<AgentPluginsPage backend={backend} />);
      fireEvent.click(await screen.findByRole("tab", { name: "Маркетплейс" }));
      fireEvent.click(await screen.findByRole("button", { name: "Просмотреть и установить…" }));
      fireEvent.click(await screen.findByLabelText("Целевой агент"));
      const agents = await screen.findByRole("listbox", { name: "Целевой агент" });
      expect(within(agents).getByText(/Gemini CLI читает `gemini-extension\.json`/)).toBeInTheDocument();
    });
  });
});
