/**
 * Settings › Agents › MCP:
 *  - `McpServersPage` (`External Servers`): Installed | Registry tabs matching Agent Plugins
 *  - `IdeMcpServerPage` (`IDE Server`): OpenIDEA's built-in MCP server settings + live tool inspection
 */
import clsx from "clsx";
import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import type {
  McpDiscoveredServer,
  McpExternalSource,
  McpImportSelection,
  McpKeyValue,
  McpProbeResult,
  McpScope,
  McpServer,
  McpServerInput,
  McpToolSummary,
  McpTransport,
} from "@/bindings";
import { useSetting } from "@/features/settings/components/context";
import { OptionsPage } from "@/features/settings/pages/OptionsPage";
import { MCP_SERVER_PAGE } from "@/features/settings/pages/mcpServer";
import { executeAction } from "@/platform/actions";
import { formatMessage, useTx } from "@/platform/i18n";
import { openExternalUrl } from "@/platform/openUrl";
import { useProject } from "@/platform/project";
import { useSettingsPageFocus } from "@/workbench/contributions";
import { canSignInInBrowser } from "@/platform/browserSignIn";
import {
  Button,
  Dialog,
  EmptyState,
  Icon,
  IconButton,
  Input,
  Menu,
  SearchField,
  Select,
  Spinner,
  Tabs,
  Toggle,
  T,
  Checkbox,
  copyText,
  type MenuItem,
} from "@/ui";
import {
  AgentMasterDetailShell,
  MasterGroup,
  MasterRow,
  SettingsHeaderPortal,
  masterStyles,
  useSettingsMcpScope,
} from "./AgentMasterDetail";
import { formatArgs, parseArgs } from "./agentArgs";
import { formatEnvLines, parseEnvLines } from "./agentEnv";
import { useAgentErrorText } from "./agentErrorText";
import { defaultMcpBackend, useMcpCatalog, type McpBackend } from "./mcpModel";
import { McpRegistryBrowse } from "./McpRegistryBrowse";
import { McpSignInSection, takesSignIn, useMcpSignIns } from "./McpSignIn";
import { AGENT_PLUGINS_PAGE, providerIcon } from "./model";
import { agentIcon, useAgents } from "./store";
import page from "./SettingsPage.module.css";
import styles from "./McpServers.module.css";

export { defaultMcpBackend, type McpBackend };

const MCP_DOCS_URL = "https://modelcontextprotocol.io";

type MainTab = "installed" | "registry";
type SourceFilter = "all" | "user" | "workspace" | "detected";

type SelectedItem = { kind: "server"; id: string } | { kind: "detected"; sourceId: string; name: string };

const KNOWN_AGENTS: ReadonlyArray<{ id: string; name: string }> = [
  { id: "copilot", name: "GitHub Copilot" },
  { id: "claude", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "cursor", name: "Cursor" },
  { id: "gemini", name: "Gemini CLI" },
  { id: "opencode", name: "OpenCode" },
  { id: "hermes", name: "Hermes Agent" },
];

function formatKeyValues(items: readonly McpKeyValue[]): string {
  return items.map(({ name, value }) => `${name}=${value}`).join("\n");
}

function parseKeyValues(text: string): McpKeyValue[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const eq = line.indexOf("=");
      const colon = line.indexOf(":");
      const idx = eq >= 0 && (colon < 0 || eq < colon) ? eq : colon;
      if (idx < 0) return { name: line, value: "" };
      return {
        name: line.slice(0, idx).trim(),
        value: line.slice(idx + 1).trim(),
      };
    })
    .filter((kv) => kv.name.length > 0);
}

function parseAgents(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of text.split(/[,\s]+/)) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function serverEndpoint(server: Pick<McpServer, "transport" | "command" | "args" | "url">): string {
  return server.transport === "stdio"
    ? [server.command, ...server.args].filter(Boolean).join(" ")
    : `${server.transport.toUpperCase()} · ${server.url ?? ""}`;
}

function serializeServerToJson(server?: McpServer): string {
  if (!server) {
    return JSON.stringify(
      {
        mcpServers: {
          "my-mcp-server": {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
          },
        },
      },
      null,
      2,
    );
  }
  const entry: Record<string, unknown> =
    server.transport === "stdio"
      ? {
          type: "stdio",
          command: server.command ?? "",
          ...(server.args.length > 0 ? { args: server.args } : {}),
          ...(server.env.length > 0 ? { env: Object.fromEntries(server.env.map((kv) => [kv.name, kv.value])) } : {}),
        }
      : {
          type: server.transport,
          url: server.url ?? "",
          ...(server.headers.length > 0
            ? { headers: Object.fromEntries(server.headers.map((kv) => [kv.name, kv.value])) }
            : {}),
        };
  if (!server.enabled) entry.disabled = true;
  if ((server.agents ?? []).length > 0) entry.agents = server.agents;
  return JSON.stringify({ mcpServers: { [server.name]: entry } }, null, 2);
}

function ToolsPanel({
  probe,
  isProbing,
  tools,
}: {
  probe?: McpProbeResult;
  isProbing: boolean;
  tools?: readonly McpToolSummary[];
}) {
  const tx = useTx();
  const errorText = useAgentErrorText();
  const visibleTools = tools ?? probe?.tools ?? [];
  return (
    <div className={styles.toolsPanel}>
      <div className={styles.toolsHeader}>
        <span>
          {probe?.ok ? formatMessage(tx("Tools ({count})"), { count: visibleTools.length }) : tx("Tools & Connection")}
        </span>
        {probe?.ok && (
          <span className={styles.toolsMeta}>
            {[probe.serverName, probe.serverVersion ? `v${probe.serverVersion}` : null, `${probe.durationMs} ms`]
              .filter(Boolean)
              .join(" · ")}
          </span>
        )}
      </div>

      {isProbing ? (
        <div className={styles.hint}>
          <Spinner size={12} /> <T>Connecting and listing tools…</T>
        </div>
      ) : probe ? (
        probe.ok ? (
          visibleTools.length > 0 ? (
            <div className={styles.toolsList}>
              {visibleTools.map((tool) => (
                <div key={tool.name} className={styles.toolRow}>
                  <span className={styles.toolName}>{tool.name}</span>
                  {tool.description && (
                    <span className={styles.toolDesc} title={tool.description}>
                      {tool.description}
                    </span>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <span className={styles.hint}>
              <T>Connected, no tools advertised by this server.</T>
            </span>
          )
        ) : (
          <div className={page.error} role="alert">
            <Icon name="error" size={14} />
            <span>{probe.error ? errorText(probe.error) : tx("Connection failed")}</span>
          </div>
        )
      ) : (
        <span className={styles.hint}>
          <T>Test the connection to list the server's tools.</T>
        </span>
      )}
    </div>
  );
}

/**
 * The IDE server's tools by group, each with a checkbox: a tool turned off is neither listed to
 * clients nor run (`mcpServer.disabledTools`, applied with the dialog).
 */
function IdeToolsList({ tools }: { tools: readonly McpToolSummary[] }) {
  const tx = useTx();
  const [disabled, setDisabled] = useSetting<string[] | undefined>("mcpServer.disabledTools", "global");
  const off = new Set(disabled ?? []);
  const groups = new Map<string, McpToolSummary[]>();
  for (const tool of tools) {
    const group = tool.category ?? "Plugins";
    groups.set(group, [...(groups.get(group) ?? []), tool]);
  }
  const turn = (names: readonly string[], on: boolean) => {
    const next = new Set(off);
    for (const name of names) {
      if (on) next.delete(name);
      else next.add(name);
    }
    setDisabled([...next].sort());
  };
  return (
    <div className={styles.ideToolGroups}>
      {[...groups].map(([group, members]) => {
        const enabled = members.filter((t) => !off.has(t.name)).length;
        return (
          <div key={group} className={styles.ideToolGroup} role="group" aria-label={tx(group)}>
            <Checkbox
              className={styles.ideToolGroupHead}
              checked={enabled === members.length}
              indeterminate={enabled > 0 && enabled < members.length}
              onChange={(on) =>
                turn(
                  members.map((t) => t.name),
                  on,
                )
              }
              label={`${tx(group)} (${enabled}/${members.length})`}
            />
            {members.map((tool) => (
              <div key={tool.name} className={styles.ideToolRow}>
                <Checkbox
                  checked={!off.has(tool.name)}
                  onChange={(on) => turn([tool.name], on)}
                  label={<span className={styles.toolName}>{tool.name}</span>}
                  aria-label={tool.name}
                />
                {tool.description && (
                  <span className={styles.toolDesc} title={tool.description}>
                    {tool.description}
                  </span>
                )}
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** Settings › Agents › MCP › IDE Server: OpenIDEA's built-in MCP server configuration and tool inspector. */
export function IdeMcpServerPage({ backend = defaultMcpBackend }: { backend?: McpBackend }) {
  const [probe, setProbe] = useState<McpProbeResult | undefined>(undefined);
  // The tools are the IDE's own: they are listed as soon as the page opens.
  const [isProbing, setIsProbing] = useState(() => !!backend.listBuiltinTools);

  const listTools = useCallback(
    (alive: () => boolean = () => true) => {
      if (!backend.listBuiltinTools) return;
      backend
        .listBuiltinTools()
        .then(
          (result) => alive() && setProbe(result),
          (e: unknown) =>
            alive() &&
            setProbe({
              ok: false,
              serverName: "OpenIDEA",
              serverVersion: null,
              protocolVersion: null,
              tools: [],
              durationMs: 0,
              error: e instanceof Error ? e.message : String(e),
            }),
        )
        .finally(() => alive() && setIsProbing(false));
    },
    [backend],
  );
  useEffect(() => {
    let alive = true;
    listTools(() => alive);
    return () => {
      alive = false;
    };
  }, [listTools]);
  const probeBuiltin = () => {
    setIsProbing(true);
    listTools();
  };

  return (
    <div className={styles.ideServerWrap} data-testid="mcp-ide-server-page">
      <OptionsPage spec={MCP_SERVER_PAGE} />
      {backend.listBuiltinTools && (
        <div className={styles.ideToolsSection}>
          <div className={styles.ideToolsHeader}>
            <h4 className={styles.ideToolsTitle}>
              <T>Exposed IDE Tools</T>
            </h4>
            <Button size="small" disabled={isProbing} onClick={probeBuiltin}>
              <T>Refresh Tools</T>
            </Button>
          </div>
          {probe?.ok && probe.tools.length > 0 && !isProbing ? (
            <IdeToolsList tools={probe.tools} />
          ) : (
            <ToolsPanel probe={probe} isProbing={isProbing} />
          )}
        </div>
      )}
    </div>
  );
}

export function McpServersPage({ backend = defaultMcpBackend }: { backend?: McpBackend }) {
  const tx = useTx();
  const errorText = useAgentErrorText();
  const hasProject = useProject((s) => !!s.project?.root);
  const providers = useAgents((s) => s.providers);
  const settingsScope = useSettingsMcpScope();

  const { focus, consume } = useSettingsPageFocus();
  const [opened, setOpened] = useState<string | null>(null);
  const [mainTab, setMainTab] = useState<MainTab>("installed");
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [servers, setServers] = useState<McpServer[]>(() =>
    backend === defaultMcpBackend && useMcpCatalog.getState().loaded ? useMcpCatalog.getState().servers : [],
  );
  const [sources, setSources] = useState<McpExternalSource[]>(() =>
    backend === defaultMcpBackend && useMcpCatalog.getState().loaded ? useMcpCatalog.getState().sources : [],
  );
  const [query, setQuery] = useState("");
  const [registryQuery, setRegistryQuery] = useState("");
  const [selected, setSelected] = useState<SelectedItem | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [probes, setProbes] = useState<Record<string, McpProbeResult>>({});
  const [probing, setProbing] = useState<Record<string, boolean>>({});
  const [moreAnchor, setMoreAnchor] = useState<HTMLElement | null>(null);
  const [editing, setEditing] = useState<{
    mode: "add" | "edit";
    editorTab?: "form" | "json";
    scope: McpScope;
    server?: McpServer;
  } | null>(null);

  const agentOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of providers) map.set(p.id, p.name);
    for (const k of KNOWN_AGENTS) {
      if (!map.has(k.id)) map.set(k.id, k.name);
    }
    return [...map.entries()].map(([id, name]) => ({ id, name }));
  }, [providers]);

  const syncCatalog = useCallback(
    (next: McpServer[]) => {
      setServers(next);
      if (backend === defaultMcpBackend) {
        useMcpCatalog.setState({ servers: next, loaded: true });
      }
    },
    [backend],
  );

  const load = useCallback(() => {
    backend
      .list()
      .then((list) => {
        syncCatalog(list);
        setError(null);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
    if (backend.discoverSources) {
      backend
        .discoverSources()
        .then((found) => {
          setSources(found);
          if (backend === defaultMcpBackend) {
            useMcpCatalog.setState({ sources: found });
          }
        })
        .catch(() => setSources([]));
    }
  }, [backend, syncCatalog]);

  useEffect(() => {
    load();
  }, [load]);

  // Opened at a server, by its id, from a notification.
  if (focus !== opened) {
    setOpened(focus);
    if (focus) {
      setMainTab("installed");
      setSourceFilter("all");
      setQuery("");
      setSelected({ kind: "server", id: focus });
    }
  }
  useEffect(() => {
    if (focus) consume();
  }, [focus, consume]);

  const probeServer = useCallback(
    async (server: McpServer) => {
      if (!backend.testServer) return;
      setProbing((prev) => ({ ...prev, [server.id]: true }));
      try {
        const result = await backend.testServer(server.id);
        setProbes((prev) => ({ ...prev, [server.id]: result }));
      } catch (e: unknown) {
        setProbes((prev) => ({
          ...prev,
          [server.id]: {
            ok: false,
            serverName: null,
            serverVersion: null,
            protocolVersion: null,
            tools: [],
            durationMs: 0,
            error: e instanceof Error ? e.message : String(e),
          },
        }));
      } finally {
        setProbing((prev) => ({ ...prev, [server.id]: false }));
      }
    },
    [backend],
  );

  const forgetProbe = useCallback((server: McpServer) => {
    setProbes((prev) => {
      const copy = { ...prev };
      delete copy[server.id];
      return copy;
    });
  }, []);

  const signIn = useMcpSignIns(backend, servers, probes, { onSignedIn: probeServer, onSignedOut: forgetProbe });

  const toggleServer = async (server: McpServer, enabled: boolean) => {
    setBusyId(server.id);
    setError(null);
    try {
      syncCatalog(await backend.setEnabled(server.id, enabled));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  const removeServer = async (server: McpServer) => {
    setBusyId(server.id);
    setError(null);
    try {
      const next = await backend.remove(server.id);
      syncCatalog(next);
      forgetProbe(server);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  const importFromProject = useCallback(async () => {
    setImporting(true);
    setError(null);
    setNotice(null);
    try {
      const before = servers.length;
      const next = await backend.importWorkspace();
      syncCatalog(next);
      const added = Math.max(0, next.length - before);
      setNotice(
        added > 0
          ? formatMessage(tx("Imported {count} MCP server(s) from project files."), { count: added })
          : tx("No new MCP servers found in .mcp.json or .vscode/mcp.json."),
      );
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  }, [backend, servers.length, syncCatalog, tx]);

  const importOne = async (sourceId: string, name: string, scope: McpScope) => {
    if (!backend.importSelected) return;
    setImporting(true);
    setError(null);
    setNotice(null);
    try {
      const selections: McpImportSelection[] = [{ sourceId, name }];
      const next = await backend.importSelected(scope, selections, true);
      syncCatalog(next);
      const imported = next.find((s) => s.scope === scope && s.name === name);
      if (imported) setSelected({ kind: "server", id: imported.id });
      setNotice(formatMessage(tx("Imported {name}."), { name }));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  };

  const userServerNames = useMemo(
    () => new Set(servers.filter((s) => s.scope === "user").map((s) => s.name)),
    [servers],
  );
  const workspaceServerNames = useMemo(
    () => new Set(servers.filter((s) => s.scope === "workspace").map((s) => s.name)),
    [servers],
  );

  const q = query.trim().toLowerCase();
  const matchesServer = useCallback(
    (s: McpServer) => {
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        serverEndpoint(s).toLowerCase().includes(q) ||
        (s.agents ?? []).some((a) => a.toLowerCase().includes(q))
      );
    },
    [q],
  );

  const userServers = useMemo(
    () =>
      sourceFilter === "all" || sourceFilter === "user"
        ? servers.filter((s) => s.scope === "user" && matchesServer(s))
        : [],
    [servers, sourceFilter, matchesServer],
  );
  const workspaceServers = useMemo(
    () =>
      sourceFilter === "all" || sourceFilter === "workspace"
        ? servers.filter((s) => s.scope === "workspace" && matchesServer(s))
        : [],
    [servers, sourceFilter, matchesServer],
  );

  const detectedItems = useMemo(() => {
    if (sourceFilter !== "all" && sourceFilter !== "detected") return [];
    const list: Array<{ source: McpExternalSource; server: McpDiscoveredServer }> = [];
    for (const src of sources) {
      for (const srv of src.servers) {
        if (
          q &&
          !srv.name.toLowerCase().includes(q) &&
          !src.label.toLowerCase().includes(q) &&
          !serverEndpoint(srv).toLowerCase().includes(q)
        ) {
          continue;
        }
        list.push({ source: src, server: srv });
      }
    }
    return list;
  }, [sources, sourceFilter, q]);

  const resolvedSelected = useMemo<
    | { kind: "server"; server: McpServer }
    | { kind: "detected"; source: McpExternalSource; server: McpDiscoveredServer }
    | null
  >(() => {
    if (selected?.kind === "server") {
      const found = [...userServers, ...workspaceServers].find((s) => s.id === selected.id);
      if (found) return { kind: "server", server: found };
    }
    if (selected?.kind === "detected") {
      const found = detectedItems.find((d) => d.source.id === selected.sourceId && d.server.name === selected.name);
      if (found) return { kind: "detected", source: found.source, server: found.server };
    }
    if (userServers[0]) return { kind: "server", server: userServers[0] };
    if (workspaceServers[0]) return { kind: "server", server: workspaceServers[0] };
    if (detectedItems[0]) return { kind: "detected", source: detectedItems[0].source, server: detectedItems[0].server };
    return null;
  }, [selected, userServers, workspaceServers, detectedItems]);

  const moreMenuItems = useMemo<MenuItem[]>(() => {
    const items: MenuItem[] = [
      {
        label: tx("Add Server…"),
        run: () => setEditing({ mode: "add", editorTab: "form", scope: settingsScope }),
      },
    ];
    if (backend.saveJson) {
      items.push({
        label: tx("Add from JSON…"),
        run: () => setEditing({ mode: "add", editorTab: "json", scope: settingsScope }),
      });
    }
    if (backend.searchRegistry) {
      items.push({
        label: tx("Browse MCP Registry…"),
        run: () => setMainTab("registry"),
      });
    }
    items.push({ kind: "separator" });
    items.push({
      label: tx("Import from Project Files"),
      disabled: importing,
      run: () => void importFromProject(),
    });
    items.push({ label: tx("Rescan"), run: load });
    items.push({ kind: "separator" });
    items.push({
      label: tx("Learn about MCP…"),
      run: () => void openExternalUrl(MCP_DOCS_URL),
    });
    return items;
  }, [backend, settingsScope, importing, tx, load, importFromProject]);

  const headerControls = (
    <Tabs
      variant="compact"
      aria-label={tx("MCP views")}
      activeId={mainTab}
      onSelect={(id) => setMainTab(id as MainTab)}
      items={[
        {
          id: "installed",
          label: tx("Installed"),
          text: tx("Installed"),
          trailing: <span className={masterStyles.tabBadge}>{servers.length}</span>,
        },
        ...(backend.searchRegistry
          ? [
              {
                id: "registry",
                label: tx("Registry"),
                text: tx("Registry"),
              },
            ]
          : []),
      ]}
    />
  );

  if (mainTab === "registry" && backend.searchRegistry) {
    return (
      <div className={masterStyles.page} data-testid="mcp-registry-tab">
        <SettingsHeaderPortal>{headerControls}</SettingsHeaderPortal>
        {notice && (
          <div className={masterStyles.topStrip}>
            <div className={styles.noticeStrip} role="status">
              <span className={styles.noticeMain}>
                <Icon name="info" size={14} />
                <span>{notice}</span>
              </span>
              <IconButton icon="close" size="small" title={tx("Dismiss")} onClick={() => setNotice(null)} />
            </div>
          </div>
        )}
        <McpRegistryBrowse
          backend={backend}
          query={registryQuery}
          onQueryChange={setRegistryQuery}
          servers={servers}
          hasProject={hasProject}
          scope={settingsScope}
          agentOptions={agentOptions}
          onInstalled={(next, serverName, scope) => {
            syncCatalog(next);
            const created = next.find((s) => s.scope === scope && s.name === serverName);
            if (created) setSelected({ kind: "server", id: created.id });
            setNotice(
              formatMessage(
                tx(
                  scope === "workspace"
                    ? "Installed {name} into Project MCP servers."
                    : "Installed {name} into Global MCP servers.",
                ),
                { name: serverName },
              ),
            );
          }}
          onUninstalled={(next, serverName) => {
            syncCatalog(next);
            setNotice(formatMessage(tx("Uninstalled {name}."), { name: serverName }));
          }}
        />
        <div className={masterStyles.footerNote}>
          <Icon name="info" size={12} />
          <span>{tx("Install target follows the selected Global / This project scope.")}</span>
        </div>
      </div>
    );
  }

  const hasAnyListItems = userServers.length > 0 || workspaceServers.length > 0 || detectedItems.length > 0;

  return (
    <>
      <AgentMasterDetailShell
        id="agent-mcp-external"
        headerControls={headerControls}
        error={error && errorText(error)}
        topStrip={
          notice ? (
            <div className={styles.noticeStrip} role="status">
              <span className={styles.noticeMain}>
                <Icon name="info" size={14} />
                <span>{notice}</span>
              </span>
              <IconButton icon="close" size="small" title={tx("Dismiss")} onClick={() => setNotice(null)} />
            </div>
          ) : undefined
        }
        footerNote={tx("External MCP server changes apply immediately.")}
        listToolbar={
          <>
            <div className={masterStyles.toolbarRow}>
              <SearchField
                className={masterStyles.searchField}
                value={query}
                onChange={setQuery}
                placeholder={tx("Search MCP servers...")}
                aria-label={tx("Search MCP servers")}
              />
              <IconButton
                icon="plus"
                title={tx("Add Server…")}
                aria-label={tx("Add Server…")}
                onClick={() => setEditing({ mode: "add", editorTab: "form", scope: settingsScope })}
              />
              <IconButton
                icon="more"
                title={tx("More Actions")}
                aria-label={tx("More Actions")}
                aria-haspopup="menu"
                onClick={(e) => setMoreAnchor(e.currentTarget)}
              />
            </div>
            <div className={masterStyles.filterRow}>
              <Select
                className={styles.filterSelect}
                aria-label={tx("Filter MCP servers")}
                value={sourceFilter}
                options={[
                  { value: "all", label: tx("All sources") },
                  { value: "user", label: tx("Global") },
                  { value: "workspace", label: tx("This project") },
                  ...(sources.length > 0 ? [{ value: "detected", label: tx("Detected from agents") }] : []),
                ]}
                onChange={(v) => setSourceFilter(v as SourceFilter)}
              />
            </div>
          </>
        }
        listContent={
          !hasAnyListItems ? (
            <div className={masterStyles.emptyList}>
              <T>No external MCP servers configured yet.</T>
            </div>
          ) : (
            <>
              {userServers.length > 0 && (
                <MasterGroup
                  title={tx("Global")}
                  count={userServers.length}
                  collapsed={!!collapsed.user}
                  titleTooltip={tx("Shared across projects · secrets stored in Keychain")}
                  onToggle={() => setCollapsed((prev) => ({ ...prev, user: !prev.user }))}
                >
                  {userServers.map((srv) => {
                    const probe = probes[srv.id];
                    const isProbing = !!probing[srv.id];
                    return (
                      <MasterRow
                        key={srv.id}
                        selected={resolvedSelected?.kind === "server" && resolvedSelected.server.id === srv.id}
                        disabled={!srv.enabled}
                        icon={<Icon name="plugin" size={14} />}
                        title={srv.name}
                        subtitle={serverEndpoint(srv)}
                        trailing={
                          <>
                            {probe?.ok && (
                              <span className={masterStyles.pill}>
                                {formatMessage(tx("{count} MCP tools"), { count: probe.tools.length })}
                              </span>
                            )}
                            <span
                              className={clsx(
                                masterStyles.statusDot,
                                isProbing
                                  ? masterStyles.statusDotWarn
                                  : probe && !probe.ok
                                    ? masterStyles.statusDotError
                                    : srv.enabled && masterStyles.statusDotOn,
                              )}
                              aria-hidden="true"
                            />
                          </>
                        }
                        onSelect={() => setSelected({ kind: "server", id: srv.id })}
                      />
                    );
                  })}
                </MasterGroup>
              )}

              {workspaceServers.length > 0 && (
                <MasterGroup
                  title={tx("This project")}
                  count={workspaceServers.length}
                  collapsed={!!collapsed.workspace}
                  titleTooltip={tx(".openidea/settings.toml · overrides Global by name")}
                  onToggle={() => setCollapsed((prev) => ({ ...prev, workspace: !prev.workspace }))}
                >
                  {workspaceServers.map((srv) => {
                    const probe = probes[srv.id];
                    const isProbing = !!probing[srv.id];
                    return (
                      <MasterRow
                        key={srv.id}
                        selected={resolvedSelected?.kind === "server" && resolvedSelected.server.id === srv.id}
                        disabled={!srv.enabled && !srv.unapproved}
                        icon={<Icon name="plugin" size={14} />}
                        title={srv.name}
                        subtitle={serverEndpoint(srv)}
                        trailing={
                          <>
                            {srv.unapproved && (
                              <span className={clsx(masterStyles.pill, masterStyles.pillWarn)}>
                                <T>Review</T>
                              </span>
                            )}
                            {probe?.ok && (
                              <span className={masterStyles.pill}>
                                {formatMessage(tx("{count} MCP tools"), { count: probe.tools.length })}
                              </span>
                            )}
                            <span
                              className={clsx(
                                masterStyles.statusDot,
                                isProbing || srv.unapproved
                                  ? masterStyles.statusDotWarn
                                  : probe && !probe.ok
                                    ? masterStyles.statusDotError
                                    : srv.enabled && masterStyles.statusDotOn,
                              )}
                              aria-hidden="true"
                            />
                          </>
                        }
                        onSelect={() => setSelected({ kind: "server", id: srv.id })}
                      />
                    );
                  })}
                </MasterGroup>
              )}

              {detectedItems.length > 0 && (
                <MasterGroup
                  title={tx("Detected from Agents")}
                  count={detectedItems.length}
                  collapsed={!!collapsed.detected}
                  onToggle={() => setCollapsed((prev) => ({ ...prev, detected: !prev.detected }))}
                >
                  {detectedItems.map(({ source, server }) => {
                    const imported = userServerNames.has(server.name) || workspaceServerNames.has(server.name);
                    return (
                      <MasterRow
                        key={`${source.id}::${server.name}`}
                        selected={
                          resolvedSelected?.kind === "detected" &&
                          resolvedSelected.source.id === source.id &&
                          resolvedSelected.server.name === server.name
                        }
                        icon={
                          source.nativeProvider ? (
                            <Icon name={providerIcon(source.nativeProvider)} size={14} />
                          ) : undefined
                        }
                        title={server.name}
                        subtitle={source.label}
                        trailing={
                          imported ? (
                            <span className={clsx(masterStyles.pill, masterStyles.pillAccent)}>
                              <T>Imported</T>
                            </span>
                          ) : undefined
                        }
                        onSelect={() => setSelected({ kind: "detected", sourceId: source.id, name: server.name })}
                      />
                    );
                  })}
                </MasterGroup>
              )}
            </>
          )
        }
        detailContent={
          resolvedSelected?.kind === "server" ? (
            <ConfiguredServerDetail
              server={resolvedSelected.server}
              probe={probes[resolvedSelected.server.id]}
              isProbing={!!probing[resolvedSelected.server.id]}
              busy={busyId === resolvedSelected.server.id}
              canTest={!!backend.testServer}
              canEditJson={!!backend.saveJson}
              onToggle={(enabled) => void toggleServer(resolvedSelected.server, enabled)}
              onTest={() => void probeServer(resolvedSelected.server)}
              onEditForm={() =>
                setEditing({
                  mode: "edit",
                  editorTab: "form",
                  scope: resolvedSelected.server.scope,
                  server: resolvedSelected.server,
                })
              }
              onEditJson={() =>
                setEditing({
                  mode: "edit",
                  editorTab: "json",
                  scope: resolvedSelected.server.scope,
                  server: resolvedSelected.server,
                })
              }
              onCopyJson={() => {
                void copyText(serializeServerToJson(resolvedSelected.server)).then(() =>
                  setNotice(formatMessage(tx("Copied JSON for {name}."), { name: resolvedSelected.server.name })),
                );
              }}
              onDelete={() => void removeServer(resolvedSelected.server)}
              signIn={
                signIn.signIns &&
                takesSignIn(resolvedSelected.server) && (
                  <McpSignInSection
                    server={resolvedSelected.server}
                    signIns={signIn.signIns}
                    attempt={signIn.attempts[resolvedSelected.server.id]}
                    probe={probes[resolvedSelected.server.id]}
                    canOpenBrowser={canSignInInBrowser()}
                    onSignIn={() => void signIn.signIn(resolvedSelected.server)}
                    onSignOut={() => void signIn.signOut(resolvedSelected.server)}
                  />
                )
              }
            />
          ) : resolvedSelected?.kind === "detected" ? (
            <DetectedServerDetail
              source={resolvedSelected.source}
              server={resolvedSelected.server}
              defaultScope={settingsScope}
              hasProject={hasProject}
              inGlobal={userServerNames.has(resolvedSelected.server.name)}
              inProject={workspaceServerNames.has(resolvedSelected.server.name)}
              importing={importing}
              onImport={(scope) => void importOne(resolvedSelected.source.id, resolvedSelected.server.name, scope)}
            />
          ) : (
            <EmptyState
              title={tx("No MCP server selected")}
              icon="server"
              actions={
                <Button
                  size="small"
                  variant="primary"
                  onClick={() => setEditing({ mode: "add", editorTab: "form", scope: settingsScope })}
                >
                  <T>Add Server…</T>
                </Button>
              }
            >
              <T>Add an external MCP server or browse the registry to give agents access to tools.</T>
            </EmptyState>
          )
        }
      />

      {moreAnchor && (
        <Menu
          open
          anchor={moreAnchor}
          placement="bottom-end"
          aria-label={tx("More Actions")}
          items={moreMenuItems}
          onClose={() => setMoreAnchor(null)}
        />
      )}

      {editing && (
        <McpServerModal
          backend={backend}
          mode={editing.mode}
          initialEditorTab={editing.editorTab ?? "form"}
          initialScope={editing.scope}
          server={editing.server}
          agentOptions={agentOptions}
          onClose={() => setEditing(null)}
          onSaved={(next) => {
            syncCatalog(next);
            setEditing(null);
          }}
        />
      )}
    </>
  );
}

function ConfiguredServerDetail({
  server,
  probe,
  isProbing,
  busy,
  canTest,
  canEditJson,
  onToggle,
  onTest,
  onEditForm,
  onEditJson,
  onCopyJson,
  onDelete,
  signIn,
}: {
  server: McpServer;
  probe?: McpProbeResult;
  isProbing: boolean;
  busy: boolean;
  canTest: boolean;
  canEditJson: boolean;
  onToggle: (enabled: boolean) => void;
  onTest: () => void;
  onEditForm: () => void;
  onEditJson: () => void;
  onCopyJson: () => void;
  onDelete: () => void;
  signIn?: ReactNode;
}) {
  const tx = useTx();
  return (
    <>
      <div className={masterStyles.detailHeader}>
        <div className={masterStyles.detailHeading}>
          <div className={masterStyles.detailTitleLine}>
            <h3 className={masterStyles.detailTitle}>{server.name}</h3>
            <span className={masterStyles.pill}>
              {server.scope === "workspace" ? tx("This project") : tx("Global")}
            </span>
            <span className={masterStyles.pill}>{server.transport.toUpperCase()}</span>
          </div>
          <div className={masterStyles.detailMeta}>
            <span>{(server.agents ?? []).length > 0 ? (server.agents ?? []).join(", ") : tx("All agents")}</span>
            {server.pluginId && (
              <>
                <span>·</span>
                <button
                  type="button"
                  className={masterStyles.linkButton}
                  onClick={() => void executeAction("file.settings", AGENT_PLUGINS_PAGE)}
                >
                  {formatMessage(tx("From plugin {name}"), { name: server.pluginName ?? server.pluginId })}
                </button>
              </>
            )}
          </div>
        </div>
        <div className={masterStyles.detailActions}>
          {server.unapproved && !server.enabled ? (
            <Button size="small" variant="primary" disabled={busy} onClick={() => onToggle(true)}>
              <T>Approve &amp; Enable</T>
            </Button>
          ) : (
            <Toggle
              aria-label={formatMessage(tx("Enable {name}"), { name: server.name })}
              checked={server.enabled}
              disabled={busy}
              onChange={onToggle}
            />
          )}
        </div>
      </div>

      {server.unapproved && !server.enabled && (
        <div className={clsx(masterStyles.callout, masterStyles.calloutWarn)}>
          <Icon name="warning" size={14} />
          <span>
            <T>This workspace MCP server requires your approval before agents can launch or connect to it.</T>
          </span>
        </div>
      )}

      <div className={masterStyles.actionBar}>
        {canTest && (
          <Button size="small" disabled={isProbing} onClick={onTest}>
            <T>{probe && !probe.ok ? "Retry Connection" : "Test Connection"}</T>
          </Button>
        )}
        {!server.pluginId && (
          <Button size="small" onClick={onEditForm}>
            <T>Configure…</T>
          </Button>
        )}
        {!server.pluginId && canEditJson && (
          <Button size="small" onClick={onEditJson}>
            <T>Edit JSON…</T>
          </Button>
        )}
        <Button size="small" onClick={onCopyJson}>
          <T>Copy JSON</T>
        </Button>
        {!server.pluginId && (
          <Button size="small" variant="ghost" disabled={busy} onClick={onDelete}>
            <T>Delete Server</T>
          </Button>
        )}
      </div>

      {signIn}

      <div className={masterStyles.detailSection}>
        <h4 className={masterStyles.detailSectionTitle}>
          <T>Configuration</T>
        </h4>
        <div className={masterStyles.metaGrid}>
          <span className={masterStyles.metaLabel}>
            <T>Transport</T>
          </span>
          <span className={masterStyles.metaValue}>{server.transport.toUpperCase()}</span>
          {server.transport === "stdio" ? (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Command</T>
              </span>
              <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>
                {[server.command, ...server.args].filter(Boolean).join(" ")}
              </span>
              {server.env.length > 0 && (
                <>
                  <span className={masterStyles.metaLabel}>
                    <T>Environment</T>
                  </span>
                  <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>
                    {server.env.map((kv) => kv.name).join(", ")}
                  </span>
                </>
              )}
            </>
          ) : (
            <>
              <span className={masterStyles.metaLabel}>
                <T>URL</T>
              </span>
              <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>{server.url}</span>
              {server.headers.length > 0 && (
                <>
                  <span className={masterStyles.metaLabel}>
                    <T>Headers</T>
                  </span>
                  <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>
                    {server.headers.map((kv) => kv.name).join(", ")}
                  </span>
                </>
              )}
            </>
          )}
          <span className={masterStyles.metaLabel}>
            <T>Agents</T>
          </span>
          <span className={masterStyles.metaValue}>
            {(server.agents ?? []).length > 0 ? (server.agents ?? []).join(", ") : tx("All agents")}
          </span>
        </div>
      </div>

      {canTest && <ToolsPanel probe={probe} isProbing={isProbing} />}
    </>
  );
}

function DetectedServerDetail({
  source,
  server,
  defaultScope,
  hasProject,
  inGlobal,
  inProject,
  importing,
  onImport,
}: {
  source: McpExternalSource;
  server: McpDiscoveredServer;
  defaultScope: McpScope;
  hasProject: boolean;
  inGlobal: boolean;
  inProject: boolean;
  importing: boolean;
  onImport: (scope: McpScope) => void;
}) {
  const tx = useTx();
  const endpoint = serverEndpoint(server);
  return (
    <>
      <div className={masterStyles.detailHeader}>
        <div className={masterStyles.detailHeading}>
          <div className={masterStyles.detailTitleLine}>
            <h3 className={masterStyles.detailTitle}>{server.name}</h3>
            <span className={masterStyles.pill}>{server.transport.toUpperCase()}</span>
            {inGlobal && (
              <span className={clsx(masterStyles.pill, masterStyles.pillAccent)}>
                <T>In Global</T>
              </span>
            )}
            {inProject && (
              <span className={clsx(masterStyles.pill, masterStyles.pillAccent)}>
                <T>In Project</T>
              </span>
            )}
          </div>
          <div className={masterStyles.detailMeta}>
            <span>{source.label}</span>
          </div>
        </div>
        <div className={masterStyles.detailActions}>
          <Button size="small" variant="primary" disabled={importing} onClick={() => onImport(defaultScope)}>
            {defaultScope === "workspace" ? tx("Import to Project") : tx("Import to Global")}
          </Button>
          {hasProject && (
            <Button
              size="small"
              disabled={importing}
              onClick={() => onImport(defaultScope === "workspace" ? "user" : "workspace")}
            >
              {defaultScope === "workspace" ? tx("Import to Global") : tx("Import to Project")}
            </Button>
          )}
        </div>
      </div>

      <div className={clsx(masterStyles.callout, masterStyles.calloutInfo)}>
        <Icon name="info" size={14} />
        <span>
          <T>
            Detected in an external agent configuration file. Import it to manage and share it across all agents in
            OpenIDEA.
          </T>
        </span>
      </div>

      <div className={masterStyles.detailSection}>
        <h4 className={masterStyles.detailSectionTitle}>
          <T>Detected Configuration</T>
        </h4>
        <div className={masterStyles.metaGrid}>
          <span className={masterStyles.metaLabel}>
            <T>Source</T>
          </span>
          <span className={masterStyles.metaValue}>{source.label}</span>
          <span className={masterStyles.metaLabel}>
            <T>Config file</T>
          </span>
          <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>{source.path}</span>
          {endpoint && (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Endpoint</T>
              </span>
              <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>{endpoint}</span>
            </>
          )}
          {server.envKeys.length > 0 && (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Environment</T>
              </span>
              <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>{server.envKeys.join(", ")}</span>
            </>
          )}
          {server.headerKeys.length > 0 && (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Headers</T>
              </span>
              <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>
                {server.headerKeys.join(", ")}
              </span>
            </>
          )}
        </div>
      </div>
    </>
  );
}

function McpServerModal({
  backend,
  mode,
  initialEditorTab,
  initialScope,
  server,
  agentOptions,
  onClose,
  onSaved,
}: {
  backend: McpBackend;
  mode: "add" | "edit";
  initialEditorTab: "form" | "json";
  initialScope: McpScope;
  server?: McpServer;
  agentOptions: ReadonlyArray<{ id: string; name: string }>;
  onClose: () => void;
  onSaved: (servers: McpServer[]) => void;
}) {
  const tx = useTx();
  const errorText = useAgentErrorText();
  const id = useId();
  const [editorTab, setEditorTab] = useState<"form" | "json">(backend.saveJson ? initialEditorTab : "form");
  const [name, setName] = useState(server?.name ?? "");
  const [scope, setScope] = useState<McpScope>(initialScope);
  const [transport, setTransport] = useState<McpTransport>(server?.transport ?? "stdio");
  const [command, setCommand] = useState(server?.command ?? "");
  const [argsText, setArgsText] = useState(formatArgs(server?.args ?? []));
  const [envText, setEnvText] = useState(formatEnvLines(server?.env ?? []));
  const [url, setUrl] = useState(server?.url ?? "");
  const [headersText, setHeadersText] = useState(formatKeyValues(server?.headers ?? []));
  const [agentsText, setAgentsText] = useState((server?.agents ?? []).join(", "));
  const [jsonText, setJsonText] = useState(() => serializeServerToJson(server));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedAgents = useMemo(() => parseAgents(agentsText), [agentsText]);

  const toggleAgentChip = (agentId: string) => {
    const next = selectedAgents.includes(agentId)
      ? selectedAgents.filter((a) => a !== agentId)
      : [...selectedAgents, agentId];
    setAgentsText(next.join(", "));
  };

  const canSave =
    !saving &&
    (editorTab === "json"
      ? jsonText.trim().length > 0 && !!backend.saveJson
      : name.trim().length > 0 && (transport === "stdio" ? command.trim().length > 0 : url.trim().length > 0));

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      if (editorTab === "json" && backend.saveJson) {
        const next = await backend.saveJson(scope, jsonText, name.trim() || server?.name || null, selectedAgents);
        onSaved(next);
        return;
      }
      const input: McpServerInput = {
        id: server?.id ?? null,
        scope,
        name: name.trim(),
        transport,
        enabled: server?.enabled ?? true,
        command: transport === "stdio" ? command.trim() : null,
        args: transport === "stdio" ? parseArgs(argsText) : [],
        url: transport === "stdio" ? null : url.trim(),
        env: transport === "stdio" ? parseEnvLines(envText) : [],
        headers: transport === "stdio" ? [] : parseKeyValues(headersText),
        agents: selectedAgents,
      };
      onSaved(await backend.save(input));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={mode === "edit" ? tx("Configure MCP Server") : tx("Add MCP Server")}
      width={580}
      buttons={[
        { label: mode === "edit" ? "Save" : "Add", role: "default", disabled: !canSave, onClick: () => void save() },
        { label: "Cancel", role: "cancel", onClick: onClose },
      ]}
    >
      {backend.saveJson && (
        <div className={styles.modalModeBar}>
          <span className={styles.hint}>
            <T>Configure via structured fields or paste a standard mcpServers JSON snippet.</T>
          </span>
          <div className={styles.segmented} role="tablist" aria-label={tx("Editor mode")}>
            <button
              type="button"
              role="tab"
              aria-selected={editorTab === "form"}
              className={clsx(styles.segmentBtn, editorTab === "form" && styles.segmentActive)}
              onClick={() => setEditorTab("form")}
            >
              <T>Form</T>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={editorTab === "json"}
              className={clsx(styles.segmentBtn, editorTab === "json" && styles.segmentActive)}
              onClick={() => setEditorTab("json")}
            >
              <T>JSON</T>
            </button>
          </div>
        </div>
      )}

      <div className={styles.form}>
        {error && (
          <div className={`${page.error} ${styles.formWide}`} role="alert">
            <Icon name="error" size={14} />
            <span>{errorText(error)}</span>
          </div>
        )}

        <Field label={<T>Scope:</T>}>
          <Select
            aria-label={tx("Scope")}
            value={scope}
            options={[
              { value: "user", label: tx("Global (settings.toml)") },
              { value: "workspace", label: tx("This project (.openidea/settings.toml)") },
            ]}
            onChange={(v) => setScope(v as McpScope)}
          />
        </Field>

        {editorTab === "json" ? (
          <Field
            id={`${id}-json`}
            label={<T>JSON:</T>}
            hint={<T>Accepts mcpServers, servers, or a single server JSON object.</T>}
          >
            <textarea
              id={`${id}-json`}
              data-autofocus
              className={`${styles.textarea} ${styles.jsonArea}`}
              rows={9}
              spellCheck={false}
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
            />
          </Field>
        ) : (
          <>
            <Field id={`${id}-name`} label={<T>Name:</T>}>
              <Input
                id={`${id}-name`}
                data-autofocus
                value={name}
                placeholder="my-mcp-server"
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field label={<T>Type:</T>}>
              <Select
                aria-label={tx("Type")}
                value={transport}
                options={[
                  { value: "stdio", label: tx("stdio (Local Command)") },
                  { value: "http", label: tx("http (Streamable HTTP)") },
                  { value: "sse", label: tx("sse (Server-Sent Events)") },
                ]}
                onChange={(v) => setTransport(v as McpTransport)}
              />
            </Field>

            <hr className={styles.formDivider} />

            {transport === "stdio" ? (
              <>
                <Field id={`${id}-command`} label={<T>Command:</T>}>
                  <Input
                    id={`${id}-command`}
                    mono
                    value={command}
                    placeholder="npx"
                    onChange={(e) => setCommand(e.target.value)}
                  />
                </Field>
                <Field id={`${id}-args`} label={<T>Arguments:</T>}>
                  <Input
                    id={`${id}-args`}
                    mono
                    value={argsText}
                    placeholder="-y @modelcontextprotocol/server-filesystem /path"
                    onChange={(e) => setArgsText(e.target.value)}
                  />
                </Field>
                <Field
                  id={`${id}-env`}
                  label={<T>Environment variables:</T>}
                  hint={<T>One KEY=VALUE entry per line.</T>}
                >
                  <textarea
                    id={`${id}-env`}
                    className={styles.textarea}
                    rows={3}
                    spellCheck={false}
                    value={envText}
                    placeholder={"API_KEY=...\nANOTHER_VAR=value"}
                    onChange={(e) => setEnvText(e.target.value)}
                  />
                </Field>
              </>
            ) : (
              <>
                <Field id={`${id}-url`} label={<T>URL:</T>}>
                  <Input
                    id={`${id}-url`}
                    mono
                    value={url}
                    placeholder="https://mcp.linear.app/mcp"
                    onChange={(e) => setUrl(e.target.value)}
                  />
                </Field>
                <Field id={`${id}-headers`} label={<T>HTTP headers:</T>} hint={<T>One Header=Value entry per line.</T>}>
                  <textarea
                    id={`${id}-headers`}
                    className={styles.textarea}
                    rows={3}
                    spellCheck={false}
                    value={headersText}
                    placeholder={"Authorization=Bearer ...\nX-Custom-Header=value"}
                    onChange={(e) => setHeadersText(e.target.value)}
                  />
                </Field>
              </>
            )}
          </>
        )}

        <Field
          id={`${id}-agents`}
          label={<T>Agents:</T>}
          hint={<T>Leave empty to enable for all agents, or pick specific coding agents.</T>}
        >
          <div className={styles.agentPicker}>
            <button
              type="button"
              className={clsx(styles.agentChip, selectedAgents.length === 0 && styles.agentChipSelected)}
              onClick={() => setAgentsText("")}
            >
              <T>All agents</T>
            </button>
            {agentOptions.map((agent) => {
              const active = selectedAgents.includes(agent.id);
              return (
                <button
                  key={agent.id}
                  type="button"
                  className={clsx(styles.agentChip, active && styles.agentChipSelected)}
                  onClick={() => toggleAgentChip(agent.id)}
                >
                  <Icon name={agentIcon(agent.id)} size={12} />
                  <span>{agent.name}</span>
                </button>
              );
            })}
          </div>
          <Input
            id={`${id}-agents`}
            mono
            value={agentsText}
            placeholder="claude, codex"
            onChange={(e) => setAgentsText(e.target.value)}
          />
        </Field>
      </div>
    </Dialog>
  );
}

function Field({
  id,
  label,
  hint,
  children,
}: {
  id?: string;
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <label className={styles.formLabel} htmlFor={id}>
        {label}
      </label>
      <div className={styles.formControl}>
        {children}
        {hint && <span className={styles.hint}>{hint}</span>}
      </div>
    </>
  );
}
