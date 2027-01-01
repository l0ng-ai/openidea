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
  McpServerStatus,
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
      iconUrl: "https://avatars.githubusercontent.com/u/6154722?v=4",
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
      iconUrl: "https://cdn.example.com/netdata-light.png",
      iconDarkUrl: "https://cdn.example.com/netdata-dark.png",
      repositoryUrl: "https://github.com/netdata/netdata",
      websiteUrl: "https://www.netdata.cloud",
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

const SAMPLE_REGISTRY_PAGE_2: McpRegistryPage = {
  registryUrl: "https://api.mcp.github.com",
  total: 3,
  nextCursor: null,
  servers: [
    {
      name: "microsoft/markitdown",
      displayName: "MarkItDown",
      suggestedName: "markitdown",
      description: "Convert files and office documents to Markdown.",
      version: "1.0.0",
      publisher: "microsoft",
      iconUrl: null,
      iconDarkUrl: null,
      repositoryUrl: "https://github.com/microsoft/markitdown",
      websiteUrl: null,
      license: "MIT",
      stars: 199509,
      installOptions: [
        {
          id: "pkg:0",
          label: "PyPI (uvx)",
          transport: "stdio",
          registryType: "pypi",
          packageIdentifier: "markitdown-mcp",
          command: "uvx",
          args: ["markitdown-mcp==0.0.1a4"],
          url: null,
          headers: [],
          inputs: [],
          runtimeAvailable: false,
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
  registrySearches: McpRegistrySearchParams[] = [];
  savedRegistryUrls: string[] = [];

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
      registryName: input.registryName ?? null,
      registryUrl: input.registryUrl ?? null,
    });
    this.servers = [...this.servers.filter((s) => s.id !== (input.id ?? id)), next];
    return this.servers;
  });

  searchRegistry = vi.fn(async (params: McpRegistrySearchParams): Promise<McpRegistryPage> => {
    this.registrySearches.push(params);
    const registryUrl = params.registryUrl ?? "https://api.mcp.github.com";
    if (params.cursor === "cursor-2") {
      return { ...SAMPLE_REGISTRY_PAGE_2, registryUrl };
    }
    const q = (params.query ?? "").trim().toLowerCase();
    const servers = q
      ? SAMPLE_REGISTRY_PAGE_1.servers.filter(
          (s) => s.name.toLowerCase().includes(q) || s.displayName.toLowerCase().includes(q),
        )
      : SAMPLE_REGISTRY_PAGE_1.servers;
    return {
      ...SAMPLE_REGISTRY_PAGE_1,
      registryUrl,
      servers,
      nextCursor: q ? null : SAMPLE_REGISTRY_PAGE_1.nextCursor,
    };
  });

  saveRegistryUrl = vi.fn(async (url: string) => {
    this.savedRegistryUrls.push(url);
  });

  saveJson = vi.fn(async (scope: McpScope, rawJson: string, _fallback: string | null, agents: string[]) => {
    this.savedJson.push({ scope, rawJson, agents });
    const parsed = JSON.parse(rawJson) as { mcpServers?: Record<string, { command?: string; args?: string[] }> };
    for (const [name, cfg] of Object.entries(parsed.mcpServers ?? {})) {
      this.servers = [
        ...this.servers.filter((s) => s.id !== `${scope}::${name}`),
        server({
          id: `${scope}::${name}`,
          name,
          scope,
          transport: "stdio",
          command: cfg.command ?? "npx",
          args: cfg.args ?? [],
          url: null,
          agents,
        }),
      ];
    }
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
        server({
          id: `${scope}::${found.name}`,
          name: found.name,
          scope,
          transport: found.transport,
          command: found.command,
          args: found.args,
          url: found.url,
        }),
      ];
    }
    return this.servers;
  });

  testServer = vi.fn(async (_id: string): Promise<McpProbeResult> => ({
    ok: true,
    serverName: "mock-mcp",
    serverVersion: "1.2.0",
    protocolVersion: "2024-11-05",
    durationMs: 42,
    error: null,
    tools: [
      { name: "search_issues", description: "Search issues across repositories" },
      { name: "create_pr", description: "Open a pull request" },
    ],
  }));

  listBuiltinTools = vi.fn(async (): Promise<McpProbeResult> => ({
    ok: true,
    serverName: "OpenIDEA",
    serverVersion: "0.1.55",
    protocolVersion: "2025-06-18",
    durationMs: 1,
    error: null,
    tools: [
      { name: "check_files", description: "Checks files with language servers", category: "Code Insight" },
      {
        name: "search_text",
        description: "Searches for a text substring within project files",
        category: "Search",
      },
      {
        name: "dengliu_kubernetes__get_pod_logs",
        description: "Fetch pod logs (plugin: Kubernetes [dengliu.kubernetes])",
      },
      {
        name: "list_database_connections",
        description: "Lists the configured database data sources",
        category: "Database",
      },
      {
        name: "list_database_schemas",
        description: "Lists the schemas visible to a data source",
        category: "Database",
      },
      { name: "list_schema_objects", description: "Lists tables, views, routines and sequences", category: "Database" },
      {
        name: "get_database_object_description",
        description: "Describes a table's columns, keys and indexes",
        category: "Database",
      },
      {
        name: "execute_sql_query",
        description: "Runs one SELECT, WITH or EXPLAIN statement after confirmation",
        category: "Database",
      },
    ],
  }));

  builtinStatus = vi.fn(async (): Promise<McpServerStatus> => ({
    running: true,
    error: null,
    address: "127.0.0.1",
    port: 26371,
    portUnavailable: null,
    project: "/workspace/demo",
    url: "http://127.0.0.1:26371/mcp?project=%2Fworkspace%2Fdemo",
    token: "secret-token",
    stdioCommand: ["/Applications/OpenIDEA.app/Contents/MacOS/openidea", "--mcp-stdio", "--project", "/workspace/demo"],
  }));

  remove = vi.fn(async (id: string) => {
    this.removed.push(id);
    this.servers = this.servers.filter((s) => s.id !== id);
    return this.servers;
  });

  importWorkspace = vi.fn(async () => {
    this.imported += 1;
    const importedServer = server({
      id: "workspace::imported-fs",
      name: "imported-fs",
      scope: "workspace",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
      url: null,
    });
    if (!this.servers.some((s) => s.id === importedServer.id)) this.servers = [...this.servers, importedServer];
    return this.servers;
  });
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
    expect(await screen.findByText("search_issues")).toBeInTheDocument();

    // Toggle server off
    fireEvent.click(screen.getByRole("switch", { name: "Enable slack-official" }));
    await waitFor(() => expect(backend.toggled).toEqual([{ id: "user::slack-official", enabled: false }]));

    // Delete server
    fireEvent.click(screen.getByRole("button", { name: "Delete Server" }));
    await waitFor(() => expect(backend.removed).toEqual(["user::slack-official"]));
  });

  const configure = async (partial: Partial<McpServer>) => {
    const backend = new FakeMcpBackend();
    backend.servers = [
      server({
        id: "user::files",
        name: "files",
        scope: "user",
        transport: "stdio",
        command: "npx",
        url: null,
        ...partial,
      }),
    ];
    render(<McpServersPage backend={backend} />);
    fireEvent.click(await screen.findByRole("button", { name: "Configure…" }));
    const dialog = screen.getByRole("dialog", { name: "Configure MCP Server" });
    return { backend, dialog, save: () => fireEvent.click(within(dialog).getByRole("button", { name: "Save" })) };
  };

  it("keeps the arguments and environment of a server saved without editing them", async () => {
    const args = ["-y", "server", "/Users/dev/My Projects", '{"readOnly": true}', "it's", "", "C:\\data\\"];
    const env = [
      { name: "KEY", value: "-----BEGIN KEY-----\nabc=\n-----END KEY-----\n" },
      { name: "SEP", value: " " },
      { name: "MODE", value: "a;b" },
    ];
    const { backend, save } = await configure({ args, env });
    save();
    await waitFor(() => expect(backend.saved).toHaveLength(1));
    expect(backend.saved[0]).toMatchObject({ args, env });
  });

  it("does not save arguments with an unclosed quote", async () => {
    const { backend, dialog, save } = await configure({ args: ["server"] });
    fireEvent.change(within(dialog).getByLabelText("Arguments:"), { target: { value: "server 'My Projects" } });
    save();
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Close the quoted argument");
    expect(backend.saved).toEqual([]);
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

  it("lists the exposed IDE tools by group as the page opens, each one able to be turned off", async () => {
    const backend = new FakeMcpBackend();
    openSettings("agents.mcp.server");
    render(<IdeMcpServerPage backend={backend} />);

    expect(await screen.findByTestId("mcp-ide-server-page")).toBeInTheDocument();
    const search = await screen.findByRole("group", { name: "Search" });
    const tool = within(search).getByRole("checkbox", { name: "search_text" });
    expect(tool).toBeChecked();
    expect(screen.getByRole("group", { name: "Database" })).toHaveTextContent("Database (5/5)");
    fireEvent.click(tool);
    expect(within(search).getByRole("checkbox", { name: "search_text" })).not.toBeChecked();
    expect(search).toHaveTextContent("Search (0/1)");
    // The group's checkbox turns all of its tools back on.
    fireEvent.click(within(search).getByRole("checkbox", { name: /^Search/ }));
    expect(within(search).getByRole("checkbox", { name: "search_text" })).toBeChecked();
    closeSettings();
  });

  it("lists the database tools under Exposed IDE Tools", async () => {
    const backend = new FakeMcpBackend();
    render(<IdeMcpServerPage backend={backend} />);

    expect(await screen.findByTestId("mcp-ide-server-page")).toBeInTheDocument();
    expect(await screen.findByText("list_database_connections")).toBeInTheDocument();
    for (const name of [
      "list_database_schemas",
      "list_schema_objects",
      "get_database_object_description",
      "execute_sql_query",
    ]) {
      expect(screen.getByText(name)).toBeInTheDocument();
    }
  });

  it("labels MCP servers contributed by a plugin", async () => {
    const backend = new FakeMcpBackend();
    backend.servers = [server({ id: "plugin:slack", name: "slack", scope: "user", pluginId: "slack" })];
    render(<McpServersPage backend={backend} />);

    expect(await screen.findByRole("heading", { name: "slack" })).toBeInTheDocument();
    expect(screen.getByText("From plugin slack")).toBeInTheDocument();
  });

  it("filters servers by search query", async () => {
    const backend = new FakeMcpBackend();
    render(<McpServersPage backend={backend} />);

    await screen.findByRole("heading", { name: "slack-official" });
    fireEvent.change(screen.getByRole("textbox", { name: "Search MCP servers" }), { target: { value: "azure" } });

    const list = screen.getByRole("region", { name: "This project" });
    expect(within(list).getByText("azure")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Global" })).not.toBeInTheDocument();
  });

  it("saves servers from pasted mcpServers JSON with selected agent chips", async () => {
    const backend = new FakeMcpBackend();
    render(<McpServersPage backend={backend} />);

    await screen.findByRole("heading", { name: "slack-official" });
    fireEvent.click(screen.getAllByRole("button", { name: "More Actions" })[0]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add from JSON…" }));

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("JSON:"), {
      target: {
        value: JSON.stringify({ mcpServers: { playwright: { command: "npx", args: ["@playwright/mcp@latest"] } } }),
      },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "GitHub Copilot" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));

    await waitFor(() => expect(backend.savedJson).toHaveLength(1));
    expect(backend.savedJson[0]).toMatchObject({ scope: "user", agents: ["copilot"] });
    expect(await screen.findByText("playwright")).toBeInTheDocument();
  });

  it("adds a project MCP server with an agent filter", async () => {
    useProject.setState({ project: { root: "/repo", name: "repo", trusted: true, isGit: true } as ProjectInfo });
    const backend = new FakeMcpBackend();
    render(
      <SettingsFormContext.Provider value={PROJECT_FORM}>
        <McpServersPage backend={backend} />
      </SettingsFormContext.Provider>,
    );

    await screen.findByRole("heading", { name: "slack-official" });
    fireEvent.click(screen.getByRole("button", { name: "Add Server…" }));

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText("my-mcp-server"), { target: { value: "filesystem" } });
    fireEvent.change(within(dialog).getByPlaceholderText("npx"), { target: { value: "npx" } });
    fireEvent.change(within(dialog).getByPlaceholderText("-y @modelcontextprotocol/server-filesystem /path"), {
      target: { value: "-y @modelcontextprotocol/server-filesystem ." },
    });
    fireEvent.change(within(dialog).getByPlaceholderText("claude, codex"), { target: { value: "claude, codex" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));

    await waitFor(() => expect(backend.saved).toHaveLength(1));
    expect(backend.saved[0]).toMatchObject({
      scope: "workspace",
      name: "filesystem",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
      agents: ["claude", "codex"],
    });
  });

  it("imports MCP servers from project files and says how many were added", async () => {
    const backend = new FakeMcpBackend();
    render(<McpServersPage backend={backend} />);

    await screen.findByRole("heading", { name: "slack-official" });
    fireEvent.click(screen.getAllByRole("button", { name: "More Actions" })[0]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Import from Project Files" }));

    await waitFor(() => expect(backend.imported).toBe(1));
    expect(await screen.findByText("imported-fs")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Imported 1 MCP server(s) from project files.");

    fireEvent.click(screen.getAllByRole("button", { name: "More Actions" })[0]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Import from Project Files" }));
    await waitFor(() => expect(backend.imported).toBe(2));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "No new MCP servers found in .mcp.json or .vscode/mcp.json.",
      ),
    );
  });

  async function openRegistry(backend: FakeMcpBackend) {
    render(<McpServersPage backend={backend} />);
    await screen.findByRole("heading", { name: "slack-official" });
    fireEvent.click(screen.getByRole("tab", { name: "Registry" }));
    return screen.findByTestId("mcp-registry-tab");
  }

  it("prompts for required secret headers before installing a remote registry server", async () => {
    const backend = new FakeMcpBackend();
    const registry = await openRegistry(backend);

    const row = (await within(registry).findByText("Netdata")).closest("[role='listitem']") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Install…" }));

    const dialog = await screen.findByRole("dialog", { name: "Install MCP Server — Netdata" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Install" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Required field missing: NETDATA_CLOUD_API_TOKEN",
    );
    expect(backend.saved).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText(/NETDATA_CLOUD_API_TOKEN/), { target: { value: "nd-secret-123" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Install" }));

    await waitFor(() => expect(backend.saved).toHaveLength(1));
    expect(backend.saved[0]).toMatchObject({
      name: "netdata",
      transport: "http",
      url: "https://app.netdata.cloud/api/v1/mcp",
      headers: [{ name: "Authorization", value: "Bearer nd-secret-123" }],
      registryName: "io.github.netdata/mcp-server",
    });
  });

  function stubIntersectionObserver() {
    const observers: Array<{ callback: IntersectionObserverCallback; targets: Set<Element> }> = [];
    class FakeIntersectionObserver {
      readonly targets = new Set<Element>();
      constructor(callback: IntersectionObserverCallback) {
        observers.push({ callback, targets: this.targets });
      }
      observe(target: Element) {
        this.targets.add(target);
      }
      unobserve(target: Element) {
        this.targets.delete(target);
      }
      disconnect() {
        this.targets.clear();
      }
    }
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    return {
      trigger(target: Element) {
        for (const observer of observers) {
          if (observer.targets.has(target)) {
            observer.callback(
              [{ target, isIntersecting: true } as unknown as IntersectionObserverEntry],
              {} as IntersectionObserver,
            );
          }
        }
      },
      isObserving(target: Element) {
        return observers.some((o) => o.targets.has(target));
      },
    };
  }

  it("loads more registry results on scroll and confirms installs whose runtime is missing", async () => {
    const io = stubIntersectionObserver();
    try {
      const backend = new FakeMcpBackend();
      const registry = await openRegistry(backend);
      await within(registry).findByText("Playwright MCP");

      const sentinel = screen.getByTestId("mcp-registry-sentinel");
      await waitFor(() => expect(io.isObserving(sentinel)).toBe(true));
      io.trigger(sentinel);

      expect(await within(registry).findByText("MarkItDown")).toBeInTheDocument();
      expect(screen.queryByTestId("mcp-registry-sentinel")).not.toBeInTheDocument();

      const row = within(registry).getByText("MarkItDown").closest("[role='listitem']") as HTMLElement;
      fireEvent.click(within(row).getByRole("button", { name: "Install…" }));
      const dialog = await screen.findByRole("dialog", { name: "Install MCP Server — MarkItDown" });
      expect(within(dialog).getByText(/`uvx` was not found on PATH/)).toBeInTheDocument();
      expect(backend.saved).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("pauses infinite scroll on append error and recovers via Retry", async () => {
    const io = stubIntersectionObserver();
    try {
      const backend = new FakeMcpBackend();
      const baseSearch = backend.searchRegistry;
      let failOnce = true;
      backend.searchRegistry = vi.fn(async (params: McpRegistrySearchParams) => {
        if (params.cursor === "cursor-2" && failOnce) {
          failOnce = false;
          throw new Error("Registry temporarily unavailable");
        }
        return baseSearch(params);
      });
      const registry = await openRegistry(backend);
      await within(registry).findByText("Playwright MCP");

      const sentinel = screen.getByTestId("mcp-registry-sentinel");
      await waitFor(() => expect(io.isObserving(sentinel)).toBe(true));
      io.trigger(sentinel);

      expect(await within(registry).findByRole("alert")).toHaveTextContent("Registry temporarily unavailable");
      expect(within(registry).getByText("Playwright MCP")).toBeInTheDocument();
      fireEvent.click(within(registry).getByRole("button", { name: "Retry" }));
      expect(await within(registry).findByText("MarkItDown")).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("switches to a custom MCP registry only when validated by the backend", async () => {
    const backend = new FakeMcpBackend();
    const baseSearch = backend.searchRegistry;
    backend.searchRegistry = vi.fn(async (params: McpRegistrySearchParams) => {
      if (params.registryUrl === "http://insecure.example") throw new Error("Only https:// MCP registries are allowed");
      return baseSearch(params);
    });
    const registry = await openRegistry(backend);
    await within(registry).findByText("Playwright MCP");

    fireEvent.click(screen.getByLabelText("MCP registry source"));
    const listbox = await screen.findByRole("listbox", { name: "MCP registry source" });
    fireEvent.click(within(listbox).getByText("Custom Registry…"));

    const input = await screen.findByLabelText("Custom MCP registry URL");
    fireEvent.change(input, { target: { value: "http://insecure.example" } });
    fireEvent.click(screen.getByRole("button", { name: "Use Registry" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Only https:// MCP registries are allowed");
    expect(backend.savedRegistryUrls).toEqual([]);

    fireEvent.change(input, { target: { value: "https://mcp.corp.example" } });
    fireEvent.click(screen.getByRole("button", { name: "Use Registry" }));
    await waitFor(() => expect(backend.savedRegistryUrls).toEqual(["https://mcp.corp.example"]));
  });

  it("resolves URL variables, env vars, named CLI args, and masked previews", () => {
    const entry = SAMPLE_REGISTRY_PAGE_1.servers[0]!;
    const resolved = resolveRegistryInstallInput(
      entry,
      {
        id: "pkg:0",
        label: "Docker (docker)",
        transport: "stdio",
        registryType: "oci",
        packageIdentifier: "ghcr.io/example/tool",
        command: "docker",
        args: ["run", "-i", "--rm", "ghcr.io/example/tool:1.0.0"],
        url: null,
        headers: [],
        runtimeAvailable: true,
        inputs: [
          {
            key: "env:API_KEY",
            label: "API_KEY",
            kind: "env",
            description: null,
            required: true,
            secret: true,
            defaultValue: null,
            placeholder: null,
            choices: [],
            headerName: null,
            flag: null,
            templateToken: null,
          },
          {
            key: "arg:0:--root",
            label: "root",
            kind: "arg",
            description: null,
            required: true,
            secret: false,
            defaultValue: null,
            placeholder: null,
            choices: [],
            headerName: null,
            flag: "--root",
            templateToken: null,
          },
        ],
      },
      { "env:API_KEY": "top-secret", "arg:0:--root": "/tmp/ws" },
      { scope: "user", registryUrl: "https://api.mcp.github.com" },
    );
    expect(resolved.env).toEqual([{ name: "API_KEY", value: "top-secret" }]);
    expect(resolved.args).toEqual(["run", "-i", "--rm", "ghcr.io/example/tool:1.0.0", "--root", "/tmp/ws"]);

    const masked = resolveRegistryInstallInput(
      SAMPLE_REGISTRY_PAGE_1.servers[1]!,
      SAMPLE_REGISTRY_PAGE_1.servers[1]!.installOptions[0]!,
      { "header:Authorization:NETDATA_CLOUD_API_TOKEN": "top-secret" },
      { scope: "user", registryUrl: "https://api.mcp.github.com", maskSecrets: true },
    );
    expect(masked.headers).toEqual([{ name: "Authorization", value: "Bearer •••" }]);
  });
});
