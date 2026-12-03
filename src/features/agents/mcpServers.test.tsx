import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  McpExternalSource,
  McpImportSelection,
  McpProbeResult,
  McpRegistryPage,
  McpScope,
  McpServer,
  McpServerInput,
  ProjectInfo,
} from "@/bindings";
import { closeSettings, openSettings, splitPageTarget, useSettingsDialog } from "@/features/settings/model/staging";
import { useProject } from "@/platform/project";
import { SettingsFormContext, type SettingsForm } from "@/workbench/contributions";
import { IdeMcpServerPage, McpServersPage, type McpBackend } from "./McpServersPage";
import { resolveRegistryInstallInput, type McpRegistrySearchParams } from "./mcpModel";

const server = (partial: Partial<McpServer> & Pick<McpServer, "id" | "name" | "scope">): McpServer => ({
  enabled: true,
  transport: "http",
  command: null,
  args: [],
  url: "https://example.com/mcp",
  env: [],
  headers: [],
  agents: [],
  unapproved: false,
  ...partial,
});

const INITIAL_SERVERS: McpServer[] = [
  server({ id: "user::slack-official", name: "slack-official", scope: "user" }),
  server({ id: "user::linear", name: "linear", scope: "user", agents: ["claude"] }),
  server({
    id: "workspace::azure",
    name: "azure",
    scope: "workspace",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@azure/mcp@latest", "server", "start"],
    url: null,
  }),
];

const INITIAL_SOURCES: McpExternalSource[] = [
  {
    id: "copilot-cli",
    label: "GitHub Copilot CLI",
    path: "/Users/dev/.copilot/mcp-config.json",
    suggestedScope: "user",
    nativeProvider: "copilot",
    servers: [
      {
        name: "github-mcp-server",
        transport: "http",
        enabled: true,
        command: null,
        args: [],
        url: "https://api.githubcopilot.com/mcp/",
        envKeys: [],
        headerKeys: ["Authorization"],
      },
    ],
  },
];

const SAMPLE_REGISTRY_PAGE_1: McpRegistryPage = {
  registryUrl: "https://api.mcp.github.com",
  total: 2,
  nextCursor: "cursor-2",
  servers: [
    {
      name: "microsoft/playwright-mcp",
      displayName: "Playwright MCP",
      suggestedName: "playwright-mcp",
      description: "Automate web browsers using accessibility trees.",
      version: "0.0.1-seed",
      publisher: "microsoft",
      iconUrl: null,
      iconDarkUrl: null,
      repositoryUrl: "https://github.com/microsoft/playwright-mcp",
      websiteUrl: null,
      license: "Apache-2.0",
      stars: 40441,
      installOptions: [
        {
          id: "pkg:0",
          label: "npm (npx)",
          transport: "stdio",
          registryType: "npm",
          packageIdentifier: "@playwright/mcp",
          command: "npx",
          args: ["-y", "@playwright/mcp"],
          url: null,
          headers: [],
          inputs: [],
          runtimeAvailable: true,
        },
      ],
    },
    {
      name: "io.github.netdata/mcp-server",
      displayName: "Netdata",
      suggestedName: "netdata",
      description: "Real-time infrastructure monitoring.",
      version: "2.13.0",
      publisher: "netdata",
      iconUrl: null,
      iconDarkUrl: null,
      repositoryUrl: "https://github.com/netdata/netdata",
      websiteUrl: null,
      license: "GPL-3.0",
      stars: 74200,
      installOptions: [
        {
          id: "remote:0",
          label: "Streamable HTTP",
          transport: "http",
          registryType: "streamable-http",
          packageIdentifier: null,
          command: null,
          args: [],
          url: "https://app.netdata.cloud/api/v1/mcp",
          headers: [{ name: "Authorization", value: "Bearer {NETDATA_CLOUD_API_TOKEN}" }],
          inputs: [
            {
              key: "header:Authorization:NETDATA_CLOUD_API_TOKEN",
              label: "NETDATA_CLOUD_API_TOKEN",
              kind: "header",
              description: "Netdata Cloud API token",
              required: true,
              secret: true,
              defaultValue: null,
              placeholder: null,
              choices: [],
              headerName: "Authorization",
              flag: null,
              templateToken: "{NETDATA_CLOUD_API_TOKEN}",
            },
          ],
          runtimeAvailable: true,
        },
      ],
    },
  ],
};

class FakeMcpBackend implements McpBackend {
  servers: McpServer[] = [...INITIAL_SERVERS];
  sources: McpExternalSource[] = [...INITIAL_SOURCES];
  toggled: Array<{ id: string; enabled: boolean }> = [];
  saved: McpServerInput[] = [];
  savedJson: Array<{ scope: McpScope; rawJson: string; agents: string[] }> = [];
  importedSelected: Array<{ scope: McpScope; selections: McpImportSelection[]; overwrite: boolean }> = [];
  removed: string[] = [];
  imported = 0;

  list = vi.fn(async () => this.servers);
  discoverSources = vi.fn(async () => this.sources);
  setEnabled = vi.fn(async (id: string, enabled: boolean) => {
    this.toggled.push({ id, enabled });
    this.servers = this.servers.map((s) => (s.id === id ? { ...s, enabled, unapproved: false } : s));
    return this.servers;
  });
  save = vi.fn(async (input: McpServerInput) => {
    this.saved.push(input);
    const id = `${input.scope}::${input.name}`;
    const next = server({
      id,
      name: input.name,
      scope: input.scope,
      transport: input.transport,
      command: input.command ?? null,
      args: input.args ?? [],
      url: input.url ?? null,
      env: input.env ?? [],
      headers: input.headers ?? [],
      agents: input.agents ?? [],
    });
    this.servers = [...this.servers.filter((s) => s.id !== (input.id ?? id)), next];
    return this.servers;
  });
  saveJson = vi.fn(async (scope: McpScope, rawJson: string, _fallback: string | null, agents: string[]) => {
    this.savedJson.push({ scope, rawJson, agents });
    return this.servers;
  });
  remove = vi.fn(async (id: string) => {
    this.removed.push(id);
    this.servers = this.servers.filter((s) => s.id !== id);
    return this.servers;
  });
  importWorkspace = vi.fn(async () => {
    this.imported += 1;
    return this.servers;
  });
  importSelected = vi.fn(async (scope: McpScope, selections: McpImportSelection[], overwrite: boolean) => {
    this.importedSelected.push({ scope, selections, overwrite });
    for (const sel of selections) {
      const src = this.sources.find((s) => s.id === sel.sourceId);
      const found = src?.servers.find((s) => s.name === sel.name);
      if (!found) continue;
      this.servers = [
        ...this.servers.filter((s) => s.id !== `${scope}::${found.name}`),
        server({ id: `${scope}::${found.name}`, name: found.name, scope, transport: found.transport, url: found.url }),
      ];
    }
    return this.servers;
  });
  testServer = vi.fn(async (): Promise<McpProbeResult> => ({
    ok: true,
    serverName: "mock-mcp",
    serverVersion: "1.2.0",
    protocolVersion: "2024-11-05",
    durationMs: 42,
    error: null,
    tools: [{ name: "list_channels", description: "Lists Slack channels." }],
  }));
  listBuiltinTools = vi.fn(async (): Promise<McpProbeResult> => ({
    ok: true,
    serverName: "OpenIDEA",
    serverVersion: "0.1.0",
    protocolVersion: "2024-11-05",
    durationMs: 5,
    error: null,
    tools: [{ name: "get_diagnostics", description: "Reads IDE diagnostics." }],
  }));
  searchRegistry = vi.fn(async (params: McpRegistrySearchParams): Promise<McpRegistryPage> => ({
    ...SAMPLE_REGISTRY_PAGE_1,
    registryUrl: params.registryUrl ?? "https://api.mcp.github.com",
  }));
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

afterEach(() => {
  useProject.setState({ project: null });
  closeSettings();
});

describe("McpServersPage & IdeMcpServerPage (Agents › MCP)", () => {
  it("aliases legacy agents.mcpServers and agents.mcpServer to the split MCP sub-pages", () => {
    expect(splitPageTarget("agents.mcpServers")).toEqual({ pageId: "agents.mcp.servers", focus: null });
    expect(splitPageTarget("agents.mcpServer")).toEqual({ pageId: "agents.mcp.server", focus: null });
    openSettings("agents.mcpServer");
    expect(useSettingsDialog.getState().pageId).toBe("agents.mcp.server");
  });

  it("renders External Servers in Master-Detail, toggles, probes tools, and edits servers", async () => {
    const backend = new FakeMcpBackend();
    render(<McpServersPage backend={backend} />);

    expect(await screen.findByRole("heading", { name: "slack-official" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Global" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "This project" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Detected from Agents" })).toBeInTheDocument();

    // Probe tools in the detail panel
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    expect(await screen.findByText("list_channels")).toBeInTheDocument();

    // Toggle server off
    fireEvent.click(screen.getByRole("switch", { name: "Enable slack-official" }));
    await waitFor(() => expect(backend.toggled).toEqual([{ id: "user::slack-official", enabled: false }]));

    // Delete server
    fireEvent.click(screen.getByRole("button", { name: "Delete Server" }));
    await waitFor(() => expect(backend.removed).toEqual(["user::slack-official"]));
  });

  it("imports a detected external server into the active Settings scope", async () => {
    useProject.setState({ project: { root: "/repo", name: "repo", trusted: true, isGit: true } as ProjectInfo });
    const backend = new FakeMcpBackend();
    render(
      <SettingsFormContext.Provider value={PROJECT_FORM}>
        <McpServersPage backend={backend} />
      </SettingsFormContext.Provider>,
    );

    const detected = await screen.findByRole("region", { name: "Detected from Agents" });
    fireEvent.click(within(detected).getByRole("button", { name: /github-mcp-server/ }));
    expect(await screen.findByRole("heading", { name: "github-mcp-server" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Import to Project" }));
    await waitFor(() =>
      expect(backend.importedSelected).toEqual([
        { scope: "workspace", selections: [{ sourceId: "copilot-cli", name: "github-mcp-server" }], overwrite: true },
      ]),
    );
  });

  it("switches to the Registry tab and supports one-click install", async () => {
    const backend = new FakeMcpBackend();
    render(<McpServersPage backend={backend} />);

    await screen.findByRole("heading", { name: "slack-official" });
    fireEvent.click(screen.getByRole("tab", { name: "Registry" }));

    const registry = await screen.findByTestId("mcp-registry-tab");
    expect(await within(registry).findByText("Playwright MCP")).toBeInTheDocument();

    const pwRow = within(registry).getByText("Playwright MCP").closest("[role='listitem']")!;
    fireEvent.click(within(pwRow as HTMLElement).getByRole("button", { name: "Install" }));
    await waitFor(() => expect(backend.saved.some((s) => s.name === "playwright-mcp")).toBe(true));
  });

  it("renders the dedicated IDE Server page and inspects exposed IDE tools", async () => {
    const backend = new FakeMcpBackend();
    render(<IdeMcpServerPage backend={backend} />);

    expect(await screen.findByTestId("mcp-ide-server-page")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Inspect Tools" }));
    expect(await screen.findByText("get_diagnostics")).toBeInTheDocument();
  });

  it("resolves registry install inputs with secret headers", () => {
    const netdata = SAMPLE_REGISTRY_PAGE_1.servers[1]!;
    const opt = netdata.installOptions[0]!;
    const resolved = resolveRegistryInstallInput(
      netdata,
      opt,
      { "header:Authorization:NETDATA_CLOUD_API_TOKEN": "tok-123" },
      { scope: "user", name: "netdata", agents: [], registryUrl: "https://api.mcp.github.com" },
    );
    expect(resolved.headers).toEqual([{ name: "Authorization", value: "Bearer tok-123" }]);
  });
});
