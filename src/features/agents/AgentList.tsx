/**
 * Agent Setup lists every agent, with those this machine can run first
 * (built in, installed from the ACP Registry, or defined in an agent file), then those it
 * can install. The selected agent's page holds its actions, the settings its new tasks
 * start with, and how it is launched. Launch edits are staged until Apply; installs run in
 * the background and keep running after the page closes.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  AgentConfigOption,
  AgentExecutable,
  AgentExecutables,
  AgentModelCatalog,
  AgentProvider,
  AgentRegistry,
  ClaudeAuthStatus,
  CopilotAuthStatus,
  CustomAgentInput,
  RegistryAgent,
  RequestId,
} from "@/bindings";
import { useFormFactor } from "@/platform/formFactor";
import { PhoneStack } from "@/ui/PhoneStack";
import { isCancelled, nextRequestId } from "@/platform/ipc";
import { tx, useTxTemplate } from "@/platform/i18n";
import { openExternalUrl } from "@/platform/openUrl";
import { hostSupports } from "@/platform/hostCommands";
import { useRemote } from "@/platform/remote";
import clsx from "clsx";
import {
  Button,
  Checkbox,
  copyText,
  Dialog,
  EditableCombo,
  Icon,
  IconButton,
  Input,
  List,
  ProgressBar,
  SearchField,
  Select,
  selectableText,
  useSheetNav,
  Spinner,
  T,
  type SelectOption,
} from "@/ui";
import { useSettingsForm } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { CliSignInDialog, type SignInTarget } from "@/workbench/CliSignInDialog";
import { AgentCliInstall, AgentCliUpdate } from "./AgentCli";
import { formatArgs, parseArgs } from "./agentArgs";
import { formatAgentEnv, keepLineBreaks, parseAgentEnv } from "./agentEnv";
import {
  approvalDefaults,
  cursorModelDefaults,
  isPerModelOption,
  TASK_ONLY_APPROVAL,
  withCustomModels,
} from "./composerModel";
import { findableById, typedModelSearch } from "./ConfigPickers";
import { providerLogo, slugifyId } from "./model";
import { saveHiddenProviders, useAgents } from "./store";
import {
  DISTRIBUTION_LABEL,
  afterInstall,
  afterRemove,
  matchesQuery,
  sortAgents,
  tauriCommands,
  tauriRegistry,
  type CommandsBackend,
  type RegistryBackend,
} from "./registry";
import { Row } from "./AgentSettingsRow";
import { ModelServiceRow } from "./ModelService";
import styles from "./AgentList.module.css";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const COPILOT_GITHUB_ACCOUNT_ENV = "OPENIDEA_COPILOT_GITHUB_ACCOUNT";

const launchEnv = (env: Record<string, string>) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => name !== COPILOT_GITHUB_ACCOUNT_ENV));

/** The variable that gives a copy of a built-in agent its own configuration directory and sign-in. */
const CONFIG_DIR_ENV: Record<string, string> = {
  claude: "CLAUDE_CONFIG_DIR",
  copilot: "COPILOT_HOME",
};

/** Paths in environment variables reach the agent as written: nothing expands `~`. */
function copyEnvHint(base: string): string {
  const variable = CONFIG_DIR_ENV[base];
  return variable
    ? tx`Set ${variable} to give this copy its own configuration and sign-in. Paths must be absolute: ~ is not expanded.`
    : tx(
        "Variables this copy starts with, such as its own configuration directory. Paths must be absolute: ~ is not expanded.",
      );
}

/** The name of agent `id` in the list, else the id itself. */
const providerName = (providers: readonly AgentProvider[], id: string | null | undefined) =>
  id ? (providers.find((p) => p.id === id)?.name ?? id) : null;

/** How often the page checks on installs it did not start. */
const BACKGROUND_POLL_MS = 1500;

/** Last-known snapshots for the real Tauri backends so reopening Coding Agents renders immediately. */
let cachedProviders: AgentProvider[] | null = null;
let cachedRegistry: AgentRegistry | null = null;

/** An agent of the list: one this machine knows (`provider`), one of the registry, or both. */
interface Agent {
  id: string;
  name: string;
  provider: AgentProvider | null;
  registry: RegistryAgent | null;
}

type AgentRow = { section: string } | Agent;
const isSection = (r: AgentRow): r is { section: string } => "section" in r;

interface Job {
  id: string;
  /** Absent for an install this page did not start (stopped from the background tasks). */
  request: RequestId | null;
  fraction: number | null;
  message: string;
}

const agentLogo = ({ id, provider, registry }: Agent) =>
  providerLogo(provider ?? { id, icon: { registryUrl: registry?.iconUrl } });

const runnable = (a: Agent) =>
  a.provider
    ? a.provider.installed || a.provider.source.kind !== "builtin" || a.provider.commandOverridden
    : a.registry?.installed != null;

function matches(a: Agent, query: string): boolean {
  if (a.registry) return matchesQuery(a.registry, query);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const text = `${a.name} ${a.id}`.toLowerCase();
  return words.every((w) => text.includes(w));
}

/**
 * The list's rows: runnable agents in the order the backend gives them, then the ones that
 * can be installed (built-ins not found first, then the registry's), each under a header.
 */
export function agentRows(providers: AgentProvider[], registry: RegistryAgent[], query: string): AgentRow[] {
  const byId = new Map(registry.map((r) => [r.id, r]));
  const known = new Set(providers.map((p) => p.id));
  const all: Agent[] = [
    ...providers.map((p) => ({ id: p.id, name: p.name, provider: p, registry: byId.get(p.id) ?? null })),
    ...sortAgents(registry.filter((r) => !known.has(r.id))).map((r) => ({
      id: r.id,
      name: r.name,
      provider: null,
      registry: r,
    })),
  ].filter((a) => matches(a, query));
  const installed = all.filter(runnable);
  const available = all.filter((a) => !runnable(a));
  return [
    ...(installed.length ? [{ section: "Installed" }, ...installed] : []),
    ...(available.length ? [{ section: "Available" }, ...available] : []),
  ];
}

/** Live registry update version once loaded, falling back to the cached provider snapshot before it arrives. */
function registryUpdate(provider: AgentProvider | null, registry?: RegistryAgent | null): string | null {
  if (provider && provider.source.kind !== "registry") return null;
  if (registry) return registry.installed != null && registry.update ? registry.version : null;
  return provider?.source.kind === "registry" ? provider.source.update : null;
}

/** What the agent needs, if anything, as a trailing tag in the list. */
export function agentStatus(
  agent: AgentProvider,
  registry?: RegistryAgent | null,
): { label: string; tone: "muted" | "accent" } | null {
  if (registryUpdate(agent, registry)) return { label: "Update", tone: "accent" };
  if (agent.commandOverridden || agent.source.kind === "custom") return { label: "Custom", tone: "accent" };
  if (!agent.installed) return { label: "Not found", tone: "muted" };
  return null;
}

function useHiddenProviders() {
  const form = useSettingsForm();
  const hidden = useAgents((s) => s.hiddenProviders);
  return form.useExternal("agents.hiddenProviders", hidden, saveHiddenProviders);
}

function AgentItem({
  agent,
  working,
  phone,
  hidden,
}: {
  agent: Agent;
  working: boolean;
  phone: boolean;
  hidden: boolean;
}) {
  const status = agent.provider
    ? agentStatus(agent.provider, agent.registry)
    : registryUpdate(null, agent.registry)
      ? ({ label: "Update", tone: "accent" } as const)
      : null;
  return (
    <div className={clsx(styles.agentRow, !runnable(agent) && styles.agentMissing)}>
      <Icon name={agentLogo(agent)} size={16} />
      <span className={styles.agentName}>{agent.name}</span>{" "}
      {hidden && (
        <span className={styles.tag}>
          <T>Hidden</T>
        </span>
      )}
      {working ? (
        <Spinner size={12} />
      ) : (
        status && (
          <span className={clsx(styles.tag, status.tone === "accent" && styles.tagAccent)}>
            <T>{status.label}</T>
          </span>
        )
      )}
      {phone && <Icon name="chevron-right" size={16} />}
    </div>
  );
}

export function AgentList({
  backend,
  registry: registryBackend,
  onChanged,
}: {
  backend: CommandsBackend;
  registry: RegistryBackend;
  onChanged?: () => void;
}) {
  const hidden = useHiddenProviders();
  const [providers, setProviders] = useState<AgentProvider[] | null>(() => {
    if (backend !== tauriCommands) return null;
    if (cachedProviders) return cachedProviders;
    const live = useAgents.getState().providers;
    return live.length > 0 ? live : null;
  });
  const [error, setError] = useState<string | null>(null);
  const [registry, setRegistry] = useState<AgentRegistry | null>(() =>
    registryBackend === tauriRegistry ? cachedRegistry : null,
  );
  const [registryError, setRegistryError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const [showAgent, setShowAgent] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState(false);
  const [duplicating, setDuplicating] = useState<AgentProvider | null>(null);
  const master = useRef<HTMLDivElement>(null);
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    backend.providers().then(
      (list) => {
        if (!live) return;
        if (backend === tauriCommands) cachedProviders = list;
        setProviders(list);
      },
      (e: unknown) => live && setError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [backend]);
  useEffect(() => {
    const request = nextRequestId();
    let live = true;
    registryBackend
      .list(request)
      .then((r) => {
        if (!live) return;
        if (registryBackend === tauriRegistry) cachedRegistry = r;
        setRegistry(r);
      })
      .catch((e: unknown) => live && !isCancelled(e) && setRegistryError(errorText(e)));
    return () => {
      live = false;
      registryBackend.cancel(request);
    };
  }, [registryBackend]);
  const refresh = useCallback(async () => {
    const list = await backend.providers();
    if (backend === tauriCommands) cachedProviders = list;
    setProviders(list);
  }, [backend]);
  const retryProviders = useCallback(() => {
    setError(null);
    setProviders(null);
    void refresh().catch((e: unknown) => setError(errorText(e)));
  }, [refresh]);
  const changed = useCallback(() => {
    void refresh().catch((e: unknown) => setError(errorText(e)));
    onChanged?.();
  }, [refresh, onChanged]);
  // Return focus once the list is interactive again after a duplicate or a phone detail.
  const focusList = useRef(false);
  useEffect(() => {
    if (!focusList.current || duplicating) return;
    focusList.current = false;
    master.current?.querySelector<HTMLElement>('[role="listbox"]')?.focus();
  }, [duplicating, showAgent]);
  const duplicated = (id: string) => {
    setDuplicating(null);
    setShowAgent(false);
    setSelected(id);
    focusList.current = true;
    changed();
  };

  // Installs started before the page opened: follow them until they end.
  const background = registry?.agents.some((a) => a.installing) ?? false;
  useEffect(() => {
    if (!background) return;
    let live = true;
    let request: RequestId | null = null;
    const timer = setInterval(() => {
      if (request != null) return;
      const r = (request = nextRequestId());
      registryBackend
        .list(r)
        .then((next) => {
          if (!live) return;
          setRegistry(next);
          if (!next.agents.some((a) => a.installing)) changed();
        })
        .catch(() => {})
        .finally(() => {
          if (request === r) request = null;
        });
    }, BACKGROUND_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
      if (request != null) registryBackend.cancel(request);
    };
  }, [registryBackend, background, changed]);

  const rows = useMemo(
    () => (providers ? agentRows(providers, registry?.agents ?? [], query) : []),
    [providers, registry, query],
  );

  const found = rows.findIndex((r) => !isSection(r) && r.id === selected);
  const index = found >= 0 ? found : rows.findIndex((r) => !isSection(r));
  const agent = index >= 0 ? (rows[index] as Agent) : null;
  const name = phone && showAgent && found >= 0 && !error ? agent?.name : undefined;
  const nav = useMemo(
    () =>
      name
        ? {
            title: name,
            backLabel: "Coding Agents",
            back: () => {
              focusList.current = true;
              setShowAgent(false);
            },
          }
        : null,
    [name],
  );
  useSheetNav(nav);

  if (error)
    return (
      <div className={styles.pageError}>
        <p className={styles.error} role="alert">
          {error}
        </p>
        <div className={styles.pageErrorActions}>
          <Button size="small" variant="secondary" onClick={retryProviders}>
            <T>Retry</T>
          </Button>
        </div>
      </div>
    );

  const setAgentError = (id: string, message: string | null) =>
    setErrors((all) => {
      const { [id]: _, ...rest } = all;
      return message ? { ...rest, [id]: message } : rest;
    });

  const install = async (agent: Agent) => {
    const entry = agent.registry;
    if (!entry) return;
    if (
      entry.noChecksum &&
      !(await confirm({
        title: tx`Install ${agent.name}`,
        message: tx`${agent.name} provides no checksum for its download, so the downloaded file cannot be verified. Install it anyway?`,
        ok: tx("Install"),
        icon: "warning",
      }))
    )
      return;
    const request = nextRequestId();
    setAgentError(agent.id, null);
    setJob({ id: agent.id, request, fraction: null, message: tx`Installing ${agent.name} ${entry.version}…` });
    registryBackend
      .install(agent.id, request, (e) =>
        setJob((j) =>
          j && j.request === request
            ? e.type === "progress"
              ? { ...j, fraction: e.fraction, message: e.message }
              : { ...j, message: e.text }
            : j,
        ),
      )
      .then(() => {
        setRegistry((r) => r && { ...r, agents: afterInstall(r.agents, agent.id) });
        changed();
      })
      .catch((e: unknown) => !isCancelled(e) && setAgentError(agent.id, errorText(e)))
      .finally(() => setJob(null));
  };

  const removeCustom = async (agent: Agent) => {
    if (
      !(await confirm({
        title: tx`Remove ${agent.name}`,
        message: tx`Remove ${agent.name} and delete its agent file? Its tasks stay, but can't continue without it.`,
        ok: tx("Remove"),
      }))
    )
      return;
    setAgentError(agent.id, null);
    setRemoving(agent.id);
    try {
      await backend.removeCustom(agent.id);
      setShowAgent(false);
      changed();
    } catch (e) {
      setAgentError(agent.id, errorText(e));
    } finally {
      setRemoving(null);
    }
  };

  const importAcpJson = async () => {
    setImporting(true);
    setNotice(null);
    try {
      const text = await backend.pickAcpJson();
      if (text == null) return;
      const outcomes = await backend.importAcp(text);
      const saved = outcomes.filter((o) => o.saved);
      const skipped = outcomes.filter((o) => !o.saved);
      const names = saved.map((o) => o.name).join(", ");
      const parts = [saved.length ? tx`Imported ${names} from acp.json.` : tx("Imported nothing from acp.json.")];
      if (skipped.length) {
        const details = skipped.map((o) => `${o.name} (${o.reason})`).join(", ");
        parts.push(tx`Skipped ${details}.`);
      }
      setNotice(parts.join(" "));
      changed();
    } catch (e) {
      setNotice(errorText(e));
    } finally {
      setImporting(false);
    }
  };

  const remove = async (agent: Agent) => {
    if (
      !(await confirm({
        title: tx`Remove ${agent.name}`,
        message: tx`Remove ${agent.name} from this computer? Its tasks stay, but can't continue until it is installed again.`,
        ok: tx("Remove"),
      }))
    )
      return;
    setAgentError(agent.id, null);
    setRemoving(agent.id);
    try {
      await registryBackend.remove(agent.id);
      setShowAgent(false);
      setRegistry((r) => r && { ...r, agents: afterRemove(r.agents, agent.id) });
      changed();
    } catch (e) {
      setAgentError(agent.id, errorText(e));
    } finally {
      setRemoving(null);
    }
  };

  const jobOf = (a: Agent): Job | null =>
    job?.id === a.id
      ? job
      : a.registry?.installing
        ? { id: a.id, request: null, fraction: null, message: tx`Installing ${a.name} in the background…` }
        : null;
  const busy = job != null || removing != null || background;

  const list = (
    <div ref={master} className={styles.master}>
      <SearchField
        className={styles.search}
        value={query}
        onChange={setQuery}
        placeholder={tx("Search agents")}
        aria-label="Search agents"
        clearable
      />
      {rows.length ? (
        <List
          className={styles.list}
          items={rows}
          getKey={(r) => (isSection(r) ? `section:${r.section}` : r.id)}
          isSection={isSection}
          renderSection={(r) => (
            <div className={styles.listSection}>
              <T>{(r as { section: string }).section}</T>
            </div>
          )}
          activeIndex={index}
          onActiveChange={(i) => {
            const r = rows[i];
            if (r && !isSection(r)) setSelected(r.id);
          }}
          onActivate={(row) => {
            if (!phone || isSection(row)) return;
            setSelected(row.id);
            setShowAgent(true);
          }}
          rowHeight={phone ? 44 : 28}
          sectionHeight={26}
          aria-label={tx("Agents")}
          renderItem={(r) =>
            !isSection(r) && (
              <AgentItem phone={phone} agent={r} working={jobOf(r) != null} hidden={hidden.value.includes(r.id)} />
            )
          }
        />
      ) : !providers ? (
        <div className={styles.loadingList}>
          <Spinner size={12} />
          <T>Loading…</T>
        </div>
      ) : (
        query && (
          <p className={styles.empty}>
            <T>No agents match</T>
          </p>
        )
      )}
      <div className={styles.customActions}>
        <Button size="small" variant="secondary" disabled={busy} onClick={() => setAdding(true)}>
          <T>Add Custom Agent…</T>
        </Button>
        <Button size="small" variant="secondary" disabled={busy || importing} onClick={() => void importAcpJson()}>
          {importing ? <T>Importing…</T> : <T>Import acp.json</T>}
        </Button>
      </div>
      {notice && (
        <p className={styles.customNotice} role="status">
          {notice}
        </p>
      )}
      {(!registry || registry.warning) && (
        <div className={styles.registryState}>
          {registryError ? (
            <span className={styles.error} role="alert">
              {tx`Cannot load the ACP Registry: ${registryError}`}
            </span>
          ) : registry?.warning ? (
            <span className={styles.warning} role="status">
              {registry.warning}
            </span>
          ) : (
            <>
              <Spinner size={12} />
              <T>Loading the ACP Registry…</T>
            </>
          )}
        </div>
      )}
    </div>
  );
  const details = agent && (
    <Details
      key={agent.id}
      agent={agent}
      backend={backend}
      refresh={refresh}
      onChanged={onChanged}
      job={jobOf(agent)}
      busy={busy}
      removing={removing === agent.id}
      error={errors[agent.id] ?? null}
      baseName={providerName(providers ?? [], agent.provider?.base)}
      onDuplicate={() => setDuplicating(agent.provider)}
      onInstall={() => void install(agent)}
      onRemove={() => void remove(agent)}
      onRemoveCustom={() => void removeCustom(agent)}
      onCancel={(request) => registryBackend.cancel(request)}
    />
  );
  return (
    <div className={styles.split}>
      {phone ? (
        <PhoneStack detail={name ? details : null}>{list}</PhoneStack>
      ) : (
        <>
          {list}
          {details}
        </>
      )}
      {adding && (
        <CustomAgentModal
          backend={backend}
          onClose={() => setAdding(false)}
          onSaved={() => {
            setAdding(false);
            changed();
          }}
        />
      )}
      {duplicating && (
        <DuplicateAgentModal
          base={duplicating}
          providers={providers ?? []}
          backend={backend}
          onClose={() => setDuplicating(null)}
          onSaved={duplicated}
        />
      )}
    </div>
  );
}

/** A titled separator over its indented rows: "Launch ─────────". */
function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className={styles.section} aria-label={tx(title)}>
      <div className={styles.sectionTitle}>
        <T>{title}</T>
        <span aria-hidden className={styles.sectionRule} />
        {action}
      </div>
      <div className={styles.sectionBody}>{children}</div>
    </section>
  );
}

function Details({
  agent,
  backend,
  refresh,
  onChanged,
  job,
  busy,
  removing,
  error,
  baseName,
  onDuplicate,
  onInstall,
  onRemove,
  onRemoveCustom,
  onCancel,
}: {
  agent: Agent;
  backend: CommandsBackend;
  refresh: () => Promise<void>;
  onChanged?: () => void;
  job: Job | null;
  busy: boolean;
  removing: boolean;
  error: string | null;
  /** The name of the built-in agent this one is a copy of. */
  baseName: string | null;
  onDuplicate: () => void;
  onInstall: () => void;
  onRemove: () => void;
  onRemoveCustom: () => void;
  onCancel: (request: RequestId) => void;
}) {
  const { provider, registry } = agent;
  const installed = provider?.source.kind === "registry" || (!provider && registry?.installed != null);
  const isCustom = provider?.source.kind === "custom";
  const canInstall = registry?.distribution != null;
  const hasCliInstall = !!provider?.cliInstallCommand;
  const update = registryUpdate(provider, registry);
  const facts = provider
    ? [baseName ? tx`Based on ${baseName}` : null, providerStatus(provider)]
    : [
        registry?.version,
        registry?.distribution ? tx(DISTRIBUTION_LABEL[registry.distribution]) : null,
        registry?.authors.join(", ") || null,
        registry?.license,
      ];
  return (
    <section className={styles.details} aria-label={agent.name}>
      <header className={styles.header}>
        <Icon name={agentLogo(agent)} size={24} />
        <div className={styles.heading}>
          <h3>{agent.name}</h3>
          <div className={styles.facts}>
            {provider && (
              <span
                aria-hidden
                className={clsx(
                  styles.dot,
                  provider.commandOverridden || provider.source.kind === "custom"
                    ? styles.dotCustom
                    : provider.installed && styles.dotFound,
                )}
              />
            )}
            <span>{facts.filter(Boolean).join(" · ")}</span>
          </div>
        </div>
        <div className={styles.actions}>
          {job ? (
            job.request != null && (
              <Button size="small" onClick={() => onCancel(job.request!)}>
                Cancel
              </Button>
            )
          ) : (
            <>
              {!runnable(agent) && canInstall && (
                <Button
                  size="small"
                  variant={hasCliInstall ? "secondary" : "primary"}
                  disabled={busy}
                  onClick={onInstall}
                >
                  {hasCliInstall ? tx("Install from Registry") : tx("Install")}
                </Button>
              )}
              {installed && update && canInstall && (
                <Button size="small" variant="primary" disabled={busy} onClick={onInstall}>
                  Update
                </Button>
              )}
              {provider?.canDuplicate && (
                <Button size="small" disabled={busy} onClick={onDuplicate}>
                  Duplicate…
                </Button>
              )}
              {installed && (
                <Button size="small" disabled={busy} onClick={onRemove}>
                  {removing ? "Removing…" : "Remove"}
                </Button>
              )}
              {isCustom && (
                <Button size="small" disabled={busy} onClick={onRemoveCustom}>
                  {removing ? "Removing…" : "Remove"}
                </Button>
              )}
            </>
          )}
        </div>
      </header>
      {job && (
        <div className={styles.progress}>
          <ProgressBar value={job.fraction} aria-label={tx`Installing ${agent.name}`} />
          <span>{job.message}</span>
        </div>
      )}
      {!job && installed && update && <p className={styles.notice}>{tx`${update} is available`}</p>}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {registry?.description && <p className={styles.description}>{registry.description}</p>}
      {!provider && registry?.noChecksum && (
        <p className={styles.warning}>
          <T>No checksum provided: the download can't be verified.</T>
        </p>
      )}
      {registry && (registry.repository || registry.website) && (
        <div className={styles.links}>
          {registry.repository && <ExternalLink url={registry.repository} label="Repository" />}
          {registry.website && registry.website !== registry.repository && (
            <ExternalLink url={registry.website} label="Website" />
          )}
        </div>
      )}
      {provider && (
        <ProviderSettings
          agent={provider}
          baseName={baseName}
          backend={backend}
          refresh={refresh}
          onChanged={onChanged}
        />
      )}
      {registry && (
        <p className={styles.thirdParty}>
          <T>
            Agents in the ACP Registry are third-party software. They run on this computer with your permissions and can
            read and change your files. Install only agents you trust.
          </T>
        </p>
      )}
    </section>
  );
}

function CustomAgentModal({
  backend,
  onClose,
  onSaved,
}: {
  backend: CommandsBackend;
  onClose: () => void;
  onSaved: () => void;
}) {
  const uid = useId();
  const { name, id, changeName, changeId } = useNamedId("");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [envText, setEnvText] = useState("");
  const [icon, setIcon] = useState("");
  const [iconDark, setIconDark] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canSave = name.trim().length > 0 && id.trim().length > 0 && command.trim().length > 0 && !saving;

  const browse = async () => {
    try {
      const trimmed = name.trim();
      const title = trimmed ? tx`Select ${trimmed}` : tx("Select executable");
      const path = await backend.chooseExecutable(title, command, "desktop");
      if (path) setCommand(path);
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const input: CustomAgentInput = {
        id: id.trim(),
        name: name.trim(),
        command: command.trim(),
        args: parseArgs(argsText),
        env: parseEnv(envText),
        ...(icon.trim() && { icon: icon.trim() }),
        ...(iconDark.trim() && { iconDark: iconDark.trim() }),
      };
      await backend.saveCustom(input);
      onSaved();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={tx("Add Custom Agent")}
      width={560}
      buttons={[
        { label: "Add", role: "default", disabled: !canSave, onClick: () => void save() },
        { label: "Cancel", role: "cancel", onClick: onClose },
      ]}
    >
      <div className={`${styles.form} ${styles.dialogForm}`}>
        {error && (
          <p className={styles.error} role="alert" style={{ gridColumn: "1 / -1" }}>
            {error}
          </p>
        )}
        <Row label={<T>Name</T>} htmlFor={`${uid}-name`}>
          <div className={styles.field}>
            <Input
              id={`${uid}-name`}
              data-autofocus
              value={name}
              placeholder={tx("My agent")}
              onChange={(e) => changeName(e.target.value)}
            />
          </div>
        </Row>
        <Row
          label={<T>ID</T>}
          htmlFor={`${uid}-id`}
          hint={<T>Letters, digits, dashes and underscores only; names the agent file.</T>}
        >
          <div className={styles.field}>
            <Input id={`${uid}-id`} mono value={id} placeholder="my-agent" onChange={(e) => changeId(e.target.value)} />
          </div>
        </Row>
        <Row label={<T>Command</T>} htmlFor={`${uid}-command`}>
          <div className={styles.field}>
            <Input
              id={`${uid}-command`}
              mono
              value={command}
              placeholder={tx("/path/to/agent-acp")}
              onChange={(e) => setCommand(e.target.value)}
            />
            <IconButton icon="folder-open" title="Browse…" disabled={saving} onClick={() => void browse()} />
          </div>
        </Row>
        <Row
          label={<T>Arguments</T>}
          htmlFor={`${uid}-args`}
          hint={<T>Separate arguments with spaces; quote ones containing spaces.</T>}
        >
          <div className={styles.field}>
            <Input
              id={`${uid}-args`}
              mono
              value={argsText}
              placeholder="--acp"
              onChange={(e) => setArgsText(e.target.value)}
            />
          </div>
        </Row>
        <Row label={<T>Environment variables</T>} htmlFor={`${uid}-env`}>
          <div className={styles.field}>
            <Input
              id={`${uid}-env`}
              mono
              value={envText}
              placeholder="NAME=value; OTHER=value"
              onChange={(e) => setEnvText(e.target.value)}
            />
          </div>
        </Row>
        {hostSupports("agent_custom_set_icon") && (
          <IconRows
            id={uid}
            name={name.trim()}
            backend={backend}
            light={{ value: icon, set: setIcon, saving }}
            dark={{ value: iconDark, set: setIconDark, saving }}
            onError={setError}
          />
        )}
      </div>
    </Dialog>
  );
}

/** The image files shown as a custom agent's logo: one for every theme, one for dark themes. */
function IconRows({
  id,
  name,
  backend,
  light,
  dark,
  onError,
}: {
  id: string;
  name: string;
  backend: CommandsBackend;
  light: IconFile;
  dark: IconFile;
  onError: (message: string | null) => void;
}) {
  const row = (label: string, suffix: string, file: IconFile, hint: string) => (
    <Row label={<T>{label}</T>} htmlFor={`${id}-${suffix}`} hint={<T>{hint}</T>}>
      <div className={styles.field}>
        <Input
          id={`${id}-${suffix}`}
          mono
          value={file.value}
          disabled={file.saving}
          onChange={(e) => file.set(e.target.value)}
        />
        <IconButton
          icon="folder-open"
          title="Browse…"
          disabled={file.saving}
          onClick={() =>
            backend.chooseIcon(name ? tx`Select an icon for ${name}` : tx("Select an icon"), file.value).then(
              (path) => {
                if (path) file.set(path);
                onError(null);
              },
              (e: unknown) => onError(errorText(e)),
            )
          }
        />
        {file.value && <IconButton icon="close" title="Clear" disabled={file.saving} onClick={() => file.set("")} />}
      </div>
    </Row>
  );
  return (
    <>
      {row("Icon", "icon", light, "SVG or PNG file, up to 64 KiB. Empty: the default icon.")}
      {row("Icon in dark themes", "icon-dark", dark, "Empty: the same icon as in light themes.")}
    </>
  );
}

interface IconFile {
  value: string;
  saving: boolean;
  set: (path: string) => void;
}

/** A name and the agent-file id suggested from it, until the id is edited. */
function useNamedId(initialName: string) {
  const [name, setName] = useState(initialName);
  const [id, setId] = useState(() => slugifyId(initialName));
  const [idTouched, setIdTouched] = useState(false);
  return {
    name,
    id,
    changeName: (next: string) => {
      setName(next);
      if (!idTouched) setId(slugifyId(next));
    },
    changeId: (next: string) => {
      setId(next);
      setIdTouched(true);
    },
  };
}

/** "Claude Code 2", or the first higher number whose name and id are free. */
function copyName(base: AgentProvider, providers: readonly AgentProvider[]): string {
  const ids = new Set(providers.map((p) => p.id));
  const names = new Set(providers.map((p) => p.name));
  for (let n = 2; ; n++) {
    const name = `${base.name} ${n}`;
    if (!ids.has(slugifyId(name)) && !names.has(name)) return name;
  }
}

/** Adds a copy of a built-in agent: its launch, with its own name, id and environment. */
function DuplicateAgentModal({
  base,
  providers,
  backend,
  onClose,
  onSaved,
}: {
  base: AgentProvider;
  providers: readonly AgentProvider[];
  backend: CommandsBackend;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const uid = useId();
  const { name, id, changeName, changeId } = useNamedId(copyName(base, providers));
  const [envText, setEnvText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saved = useRef(false);
  const canSave = name.trim().length > 0 && id.trim().length > 0 && !saving;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const input: CustomAgentInput = {
        id: id.trim(),
        name: name.trim(),
        command: "",
        base: base.id,
        env: parseEnv(envText),
      };
      await backend.saveCustom(input);
      saved.current = true;
      onSaved(input.id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={tx`Duplicate ${base.name}`}
      width={560}
      restoreFocus={() => !saved.current}
      buttons={[
        { label: "Duplicate", role: "default", disabled: !canSave, onClick: () => void save() },
        { label: "Cancel", role: "cancel", onClick: onClose },
      ]}
    >
      <div className={`${styles.form} ${styles.dialogForm}`}>
        {error && (
          <p className={styles.error} role="alert" style={{ gridColumn: "1 / -1" }}>
            {error}
          </p>
        )}
        <Row label={<T>Name</T>} htmlFor={`${uid}-name`}>
          <div className={styles.field}>
            <Input id={`${uid}-name`} data-autofocus value={name} onChange={(e) => changeName(e.target.value)} />
          </div>
        </Row>
        <Row
          label={<T>ID</T>}
          htmlFor={`${uid}-id`}
          hint={<T>Letters, digits, dashes and underscores only; names the agent file.</T>}
        >
          <div className={styles.field}>
            <Input id={`${uid}-id`} mono value={id} onChange={(e) => changeId(e.target.value)} />
          </div>
        </Row>
        <Row label={<T>Environment variables</T>} htmlFor={`${uid}-env`} hint={copyEnvHint(base.id)}>
          <div className={styles.field}>
            <Input
              id={`${uid}-env`}
              mono
              value={envText}
              placeholder="NAME=value; OTHER=value"
              onChange={(e) => setEnvText(e.target.value)}
            />
          </div>
        </Row>
      </div>
    </Dialog>
  );
}

function usesManagedCli(agent: AgentProvider): boolean {
  return (
    agent.source.kind === "builtin" &&
    agent.installed &&
    !agent.commandOverridden &&
    agent.program !== agent.defaultProgram
  );
}

function providerStatus(agent: AgentProvider): string {
  if (agent.source.kind === "registry") return tx`ACP Registry · ${agent.source.version}`;
  if (agent.source.kind === "custom") return tx("Agent file");
  if (agent.commandOverridden) return tx("Custom executable");
  if (usesManagedCli(agent)) return tx("Installed");
  return agent.installed ? tx("Found on PATH") : tx("Not found on PATH");
}

/** Reload the executable choices when the provider settings refresh. */
function useExecutables(backend: CommandsBackend, agent: AgentProvider, revision: number) {
  const [found, setFound] = useState<{
    agent: AgentProvider;
    revision: number;
    executables: AgentExecutables | null;
  } | null>(null);
  const load = agent.commandEditable || (agent.id !== "copilot" && agent.canSignIn) ? backend.executables : undefined;
  useEffect(() => {
    if (!load) return;
    let live = true;
    load(agent.id).then(
      (next) => live && setFound({ agent, revision, executables: next }),
      () => live && setFound({ agent, revision, executables: null }),
    );
    return () => {
      live = false;
    };
  }, [load, agent, revision]);
  if (!load) return null;
  return found?.agent === agent && found.revision === revision ? found.executables : undefined;
}

/** The account Claude Code `agent` is signed in to, asked again on each `revision`; `null` until known. */
function useClaudeAccount(backend: CommandsBackend, agent: AgentProvider, revision: number): ClaudeAuthStatus | null {
  const [found, setFound] = useState<{ key: string; status: ClaudeAuthStatus | null } | null>(null);
  const load =
    agent.installed && agent.canSignIn && (agent.base ?? agent.id) === "claude" ? backend.claudeAuthStatus : undefined;
  const { id } = agent;
  const key = JSON.stringify([id, agent.program, agent.env]);
  useEffect(() => {
    if (!load) return;
    let live = true;
    load(id).then(
      (status) => live && setFound({ key, status }),
      () => live && setFound(null),
    );
    return () => {
      live = false;
    };
  }, [load, id, key, revision]);
  return load && found?.key === key ? found.status : null;
}

function signedInText({ email, organization }: ClaudeAuthStatus): string {
  if (!email) return tx("Signed in");
  return organization ? tx`Signed in as ${email} (${organization})` : tx`Signed in as ${email}`;
}

function executableDetail(install: AgentExecutable): string | undefined {
  return (
    [install.version, install.managed ? tx("Installed by OpenIDEA") : null].filter(Boolean).join(" · ") || undefined
  );
}

function ProviderSettings({
  agent,
  baseName,
  backend,
  refresh,
  onChanged,
}: {
  agent: AgentProvider;
  baseName: string | null;
  backend: CommandsBackend;
  refresh: () => Promise<void>;
  onChanged?: () => void;
}) {
  const form = useSettingsForm();
  const hidden = useHiddenProviders();
  const host = useRemote((state) => state.session?.host);
  const [claudeRevision, setClaudeRevision] = useState(0);
  const recheckClaudeAccount = () => setClaudeRevision((n) => n + 1);
  const claudeAccount = useClaudeAccount(backend, agent, claudeRevision);
  const base = agent.commandOverridden ? agent.program : "";
  const { value, current, set, saving } = form.useExternal(`agents.${agent.id}.command`, base, async (draft) => {
    const command = draft.trim() || null;
    await backend.set(agent.id, command);
    await refresh();
    onChanged?.();
    return command === agent.defaultProgram ? "" : (command ?? "");
  });
  const argsBase = formatArgs(agent.additionalArgs ?? []);
  const args = form.useExternal(`agents.${agent.id}.additionalArgs`, argsBase, async (draft) => {
    const parsed = parseArgs(draft);
    await backend.setAdditionalArgs(agent.id, parsed);
    await refresh();
    onChanged?.();
    return formatArgs(parsed);
  });
  const accountBase = agent.env[COPILOT_GITHUB_ACCOUNT_ENV] ?? "";
  const account = form.useExternal(`agents.${agent.id}.githubAccount`, accountBase, async (draft) => {
    const next = { ...agent.env };
    const value = draft.trim();
    if (value) next[COPILOT_GITHUB_ACCOUNT_ENV] = value;
    else delete next[COPILOT_GITHUB_ACCOUNT_ENV];
    await backend.setEnv(agent.id, next);
    if (backend.refreshModels) {
      void backend
        .refreshModels(agent.id, null, true)
        .then((cat) => {
          useAgents.setState((s) => {
            const modelCatalogs = new Map(s.modelCatalogs);
            modelCatalogs.set(agent.id, cat);
            return { modelCatalogs };
          });
        })
        .catch(() => {});
    }
    await refresh();
    onChanged?.();
    return value;
  });
  const envBase = formatAgentEnv(launchEnv(agent.env));
  const env = form.useExternal(`agents.${agent.id}.env`, envBase, async (draft) => {
    const parsed = keepLineBreaks(agent.env, parseEnv(draft));
    const account = agent.env[COPILOT_GITHUB_ACCOUNT_ENV];
    if (account) parsed[COPILOT_GITHUB_ACCOUNT_ENV] = account;
    await backend.setEnv(agent.id, parsed);
    await refresh();
    recheckClaudeAccount();
    onChanged?.();
    return formatAgentEnv(launchEnv(parsed));
  });
  const saveIcon = (dark: boolean) => async (draft: string) => {
    const path = draft.trim();
    await backend.setCustomIcon(agent.id, dark, path || null);
    await refresh();
    onChanged?.();
    return path;
  };
  const icon = form.useExternal(`agents.${agent.id}.icon`, agent.icon?.file ?? "", saveIcon(false));
  const iconDark = form.useExternal(`agents.${agent.id}.iconDark`, agent.icon?.fileDark ?? "", saveIcon(true));
  const [error, setError] = useState<string | null>(null);
  const [signInTarget, setSignInTarget] = useState<SignInTarget | null>(null);
  const [copilotStatus, setCopilotStatus] = useState<CopilotAuthStatus | null>(null);
  const [copilotStatusLoaded, setCopilotStatusLoaded] = useState(false);
  const [authRevision, setAuthRevision] = useState(0);
  const pendingAddAccountPrevLogins = useRef<Set<string> | null>(null);
  const fetchCopilotStatus = backend.copilotAuthStatus;
  const reloadCopilotStatus = useCallback(async (): Promise<CopilotAuthStatus | null> => {
    if (agent.id !== "copilot" || !fetchCopilotStatus) return null;
    try {
      const next = await fetchCopilotStatus();
      setCopilotStatus(next);
      setCopilotStatusLoaded(true);
      return next;
    } catch {
      setCopilotStatusLoaded(true);
      return null;
    }
  }, [agent.id, fetchCopilotStatus]);
  useEffect(() => {
    if (agent.id !== "copilot" || !fetchCopilotStatus) return;
    let alive = true;
    void fetchCopilotStatus()
      .then((next) => {
        if (alive) {
          setCopilotStatus(next);
          setCopilotStatusLoaded(true);
        }
      })
      .catch(() => {
        if (alive) setCopilotStatusLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [agent.id, fetchCopilotStatus]);
  const activeCopilotStatus = agent.id === "copilot" && fetchCopilotStatus ? copilotStatus : null;
  // An edit can have been staged by a previous page instance. Its Apply callback
  // refreshes that instance; the mounted one follows the newly applied value too.
  useEffect(() => {
    if (!saving && (current !== base || args.current !== argsBase)) {
      void refresh().catch((e: unknown) => setError(errorText(e)));
    }
  }, [args.current, argsBase, base, current, saving, refresh]);
  const launch =
    agent.defaultProgram && agent.additionalArgs == null && !usesManagedCli(agent)
      ? [agent.defaultProgram, ...agent.defaultArgs].join(" ")
      : formatArgs([agent.program, ...agent.args]);
  const envEditable =
    agent.base != null || (agent.commandReadOnlyReason !== "registry" && agent.commandReadOnlyReason !== "customAgent");
  const canSignInInIde = agent.installed && (agent.canSignIn ?? false);
  const signIn = useRef<HTMLButtonElement>(null);
  const focusSignIn = useRef(false);
  const installed = useCallback(
    async (moveFocus: boolean) => {
      focusSignIn.current = moveFocus;
      await refresh();
      if (agent.id === "copilot") void reloadCopilotStatus();
      onChanged?.();
    },
    [agent.id, onChanged, refresh, reloadCopilotStatus],
  );
  useEffect(() => {
    if (canSignInInIde && focusSignIn.current) {
      focusSignIn.current = false;
      signIn.current?.focus();
    }
  }, [canSignInInIde]);
  const installCommand = value.trim() === current ? agent.cliInstallCommand : undefined;
  const qoder = canSignInInIde && ["qoder", "qodercn"].includes(agent.base ?? agent.id);
  const executables = useExecutables(backend, agent, qoder ? authRevision : 0);
  const autoInstall = executables?.installs.find((install) => install.auto);
  const autoPath =
    autoInstall && (autoInstall.version ? `${autoInstall.path} (${autoInstall.version})` : autoInstall.path);
  const autoLabel = tx`Auto-detect (${agent.defaultProgram})`;
  const executableOptions: SelectOption[] = [
    { value: "", label: autoLabel, verbatim: true, detail: autoInstall?.path, verbatimDetail: true },
    ...(executables?.installs ?? []).map((install) => ({
      value: install.path,
      label: install.path,
      verbatim: true,
      detail: executableDetail(install),
      verbatimDetail: true,
    })),
  ];
  const loginProgram = executables?.loginProgram;
  const signInWithEnvironment = canSignInInIde && Object.keys(agent.env).length > 0;
  const commandSpan =
    !loginProgram && !signInWithEnvironment && agent.loginHint
      ? (/`([^`]+)`/.exec(agent.loginHint)?.[1] ?? null)
      : null;
  const defaultAccountLabel =
    activeCopilotStatus?.authenticated && activeCopilotStatus.login
      ? activeCopilotStatus.authType === "gh-cli"
        ? tx`Copilot CLI default (${activeCopilotStatus.login} via GitHub CLI)`
        : tx`Copilot CLI default (${activeCopilotStatus.login})`
      : activeCopilotStatus && !activeCopilotStatus.authenticated
        ? tx("Copilot CLI default (not signed in)")
        : tx("Copilot CLI default");
  const ghAccounts = activeCopilotStatus?.ghAccounts ?? [];
  const copilotAccountOptions = [
    { value: "", label: defaultAccountLabel, verbatim: true },
    ...ghAccounts.map((entry) => ({
      value: entry.login,
      label: entry.login,
      verbatim: true,
    })),
    ...(account.value && !ghAccounts.some((entry) => entry.login === account.value)
      ? [
          {
            value: account.value,
            label: activeCopilotStatus ? tx`${account.value} (not signed in)` : account.value,
            verbatim: true,
          },
        ]
      : []),
  ];
  const copilotSelectedSignedIn =
    !activeCopilotStatus ||
    (account.value === ""
      ? activeCopilotStatus.authenticated
      : activeCopilotStatus.ghInstalled && ghAccounts.some((entry) => entry.login === account.value));
  const copilotGate: DefaultsAuthGate =
    agent.id !== "copilot"
      ? "ready"
      : fetchCopilotStatus && !activeCopilotStatus && !copilotStatusLoaded
        ? "checking"
        : !copilotSelectedSignedIn
          ? "unauthenticated"
          : "ready";
  const previewGithubAccount = agent.id === "copilot" && account.value !== account.current ? account.value : undefined;
  const signedIn = qoder ? executables?.signedIn : claudeAccount?.signedIn;
  const authGate: DefaultsAuthGate =
    qoder && executables === undefined ? "checking" : qoder && signedIn === false ? "unauthenticated" : copilotGate;
  const accountScope =
    agent.id === "copilot"
      ? `${account.value || `default:${activeCopilotStatus?.login ?? ""}`}:${authRevision}`
      : qoder
        ? String(authRevision)
        : undefined;
  const accountCatalog = useAccountCatalog(
    agent,
    backend,
    authGate,
    accountScope,
    previewGithubAccount,
    qoder && authRevision > 0,
  );
  const checkingAccount =
    authGate === "checking" || (authGate === "ready" && (accountCatalog === null || accountCatalog?.refreshing));
  return (
    <>
      {value.trim() === current && agent.installed && agent.canCheckCliUpdate && (
        <AgentCliUpdate
          key={agent.id}
          agent={agent}
          backend={backend}
          managed={usesManagedCli(agent)}
          onChanged={async () => {
            await refresh();
            if (agent.id === "copilot") void reloadCopilotStatus();
            onChanged?.();
          }}
        />
      )}
      {!agent.installed && (installCommand || (host && agent.source.kind === "builtin")) && (
        <Section title="CLI version">
          {host && <p className={styles.text}>{tx`${agent.name} is not installed on ${host}.`}</p>}
          {installCommand && (
            <AgentCliInstall id={agent.id} command={installCommand} backend={backend} installed={installed} />
          )}
        </Section>
      )}
      {agent.id === "copilot" ? (
        <Section title="Sign In">
          <div className={styles.form}>
            <Row
              label={<T>GitHub account</T>}
              htmlFor={`agent-github-account-${agent.id}`}
              hint={
                <T>
                  GitHub account whose Copilot subscription is used for AI model requests. Tokens are resolved at launch
                  and never stored.
                </T>
              }
            >
              <div className={styles.accountField}>
                <div className={styles.select}>
                  <Select
                    id={`agent-github-account-${agent.id}`}
                    value={account.value}
                    disabled={account.saving}
                    options={copilotAccountOptions}
                    onChange={(nextValue) => account.set(nextValue)}
                  />
                </div>
                {account.value === "" && (canSignInInIde || installCommand) && (
                  <Button
                    ref={signIn}
                    size="small"
                    disabled={!canSignInInIde}
                    variant={activeCopilotStatus && !activeCopilotStatus.authenticated ? "primary" : "secondary"}
                    onClick={() => {
                      pendingAddAccountPrevLogins.current = null;
                      setSignInTarget({ kind: "agent", id: agent.id, name: agent.name, baseId: agent.base });
                    }}
                  >
                    <T>Sign In…</T>
                  </Button>
                )}
                {activeCopilotStatus?.ghInstalled && (
                  <Button
                    size="small"
                    onClick={() => {
                      pendingAddAccountPrevLogins.current = new Set(ghAccounts.map((entry) => entry.login));
                      setSignInTarget({ kind: "gh" });
                    }}
                  >
                    <T>Add account…</T>
                  </Button>
                )}
              </div>
            </Row>
            {activeCopilotStatus && !activeCopilotStatus.ghInstalled && (
              <p className={styles.rowHint}>
                <T>Install GitHub CLI (`gh`) to switch between multiple GitHub accounts.</T>{" "}
                <ExternalLink url="https://cli.github.com/" label="Download GitHub CLI…" />
              </p>
            )}
          </div>
          {!agent.installed && agent.loginHint && (
            <p className={styles.signInHint}>
              <LoginHint text={agent.loginHint} />
            </p>
          )}
        </Section>
      ) : (
        (agent.loginHint || canSignInInIde) && (
          <Section
            title="Sign In"
            action={
              qoder && (
                <IconButton
                  size="small"
                  icon="refresh"
                  title="Refresh sign-in status and models"
                  disabled={checkingAccount}
                  onClick={() => setAuthRevision((n) => n + 1)}
                />
              )
            }
          >
            {qoder && executables !== undefined && (
              <p className={styles.text} role="status">
                {signedIn == null ? tx("Sign-in status unknown") : signedIn ? tx("Signed in") : tx("Not signed in")}
              </p>
            )}
            {claudeAccount?.signedIn && (
              <p className={clsx(styles.text, selectableText)}>{signedInText(claudeAccount)}</p>
            )}
            <div className={styles.signInRow}>
              {(canSignInInIde || installCommand) && (
                <Button
                  ref={signIn}
                  size="small"
                  variant={signedIn ? "secondary" : "primary"}
                  disabled={!canSignInInIde}
                  onClick={() => {
                    pendingAddAccountPrevLogins.current = null;
                    setSignInTarget({ kind: "agent", id: agent.id, name: agent.name, baseId: agent.base });
                  }}
                >
                  {signedIn ? <T>Switch account…</T> : <T>Sign In…</T>}
                </Button>
              )}
              {(agent.loginHint || loginProgram || signInWithEnvironment) && (
                <p className={styles.signInHint}>
                  {loginProgram && tx`Sign-in executable: ${loginProgram}`}
                  {loginProgram && signInWithEnvironment && " "}
                  {signInWithEnvironment && <T>Sign in here to use the configured environment.</T>}
                  {!loginProgram && !signInWithEnvironment && agent.loginHint && <LoginHint text={agent.loginHint} />}
                  {commandSpan && (
                    <IconButton
                      size="small"
                      icon="copy"
                      title="Copy command"
                      onClick={() => void copyText(commandSpan)}
                    />
                  )}
                </p>
              )}
            </div>
          </Section>
        )
      )}
      <Section title="New Tasks">
        <Checkbox
          label="Show in agent pickers"
          checked={!hidden.value.includes(agent.id)}
          disabled={hidden.saving}
          onChange={(show) =>
            hidden.set(show ? hidden.value.filter((id) => id !== agent.id) : [...hidden.value, agent.id].sort())
          }
        />
        <AgentDefaults
          key={qoder ? authRevision : undefined}
          agent={agent}
          backend={backend}
          authGate={authGate}
          accountScope={accountScope ?? "default"}
          accountCatalog={accountCatalog}
          previewGithubAccount={previewGithubAccount}
        />
      </Section>
      <Section title="Launch">
        <div className={styles.form}>
          <Row label={<T>Command</T>}>
            <code className={styles.launch} title={launch}>
              {launch}
            </code>
          </Row>
          {agent.commandEditable ? (
            <Row
              label={<T>Executable</T>}
              htmlFor={`agent-executable-${agent.id}`}
              hint={
                autoPath ? (
                  tx`Empty: uses ${autoPath}. Applies to new sessions.`
                ) : (
                  <T>Empty: found on PATH. Applies to new sessions.</T>
                )
              }
            >
              <div className={styles.field}>
                <EditableCombo
                  id={`agent-executable-${agent.id}`}
                  value={value}
                  options={executableOptions}
                  disabled={saving}
                  placeholder={autoLabel}
                  aria-label={tx("Executable")}
                  liveEdit
                  onChange={set}
                />
                <IconButton
                  icon="folder-open"
                  title="Browse…"
                  disabled={saving}
                  onClick={async () => {
                    try {
                      const path = await backend.chooseExecutable(tx`Select ${agent.name}`, value);
                      if (path) set(path);
                      setError(null);
                    } catch (e) {
                      setError(errorText(e));
                    }
                  }}
                />
                {value && <IconButton icon="undo" title="Reset" disabled={saving} onClick={() => set("")} />}
              </div>
            </Row>
          ) : (
            <p className={styles.rowHint}>
              {agent.commandReadOnlyReason === "packageRunner" ? (
                <T>This agent runs through a package runner (npm or uv) and has no executable to choose.</T>
              ) : agent.commandReadOnlyReason === "registry" ? (
                <T>This agent is installed from the ACP Registry, which launches it.</T>
              ) : baseName ? (
                tx`Runs the same command as ${baseName}.`
              ) : (
                <T>This agent is configured in its agent file.</T>
              )}
            </p>
          )}
          {agent.additionalArgs != null && (
            <Row
              label={<T>Additional arguments</T>}
              htmlFor={`agent-args-${agent.id}`}
              hint={<T>Appended to the launch command. Quote values containing spaces.</T>}
            >
              <div className={styles.field}>
                <Input
                  id={`agent-args-${agent.id}`}
                  mono
                  value={args.value}
                  disabled={args.saving}
                  onChange={(e) => args.set(e.target.value)}
                />
                {args.value && (
                  <IconButton
                    icon="undo"
                    title="Reset additional arguments"
                    disabled={args.saving}
                    onClick={() => args.set("")}
                  />
                )}
              </div>
            </Row>
          )}
          {envEditable && (
            <ModelServiceRow
              key={agent.id}
              agent={agent}
              backend={backend}
              refresh={async () => {
                await refresh();
                recheckClaudeAccount();
                onChanged?.();
              }}
            />
          )}
          {envEditable && (
            <Row
              label={<T>Environment variables</T>}
              htmlFor={`agent-env-${agent.id}`}
              hint={
                agent.base ? (
                  copyEnvHint(agent.base)
                ) : (
                  <T>Override the agent process environment. Applies to new sessions.</T>
                )
              }
            >
              <div className={styles.field}>
                <Input
                  id={`agent-env-${agent.id}`}
                  mono
                  value={env.value}
                  disabled={env.saving}
                  placeholder="NAME=value; OTHER=value"
                  onChange={(e) => env.set(e.target.value)}
                />
              </div>
            </Row>
          )}
          {agent.source.kind === "custom" && hostSupports("agent_custom_set_icon") && (
            <IconRows
              id={`agent-${agent.id}`}
              name={agent.name}
              backend={backend}
              light={icon}
              dark={iconDark}
              onError={setError}
            />
          )}
        </div>
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
      </Section>
      {signInTarget && (
        <CliSignInDialog
          target={signInTarget}
          spawner={backend}
          onClose={() => setSignInTarget(null)}
          onCompleted={() => {
            if (signInTarget.kind === "gh") {
              const prev = pendingAddAccountPrevLogins.current;
              pendingAddAccountPrevLogins.current = null;
              void reloadCopilotStatus().then((fresh) => {
                if (prev && fresh) {
                  const added = fresh.ghAccounts.find((entry) => !prev.has(entry.login));
                  if (added) account.set(added.login);
                }
                setAuthRevision((n) => n + 1);
              });
              return;
            }
            if (qoder) {
              setAuthRevision((n) => n + 1);
              onChanged?.();
              return;
            }
            recheckClaudeAccount();
            void refresh().catch((e: unknown) => setError(errorText(e)));
            onChanged?.();
            if (agent.id === "copilot") void reloadCopilotStatus();
            if (backend.refreshModels) {
              void backend
                .refreshModels(agent.id, null, true)
                .then((cat) => {
                  useAgents.setState((s) => {
                    const modelCatalogs = new Map(s.modelCatalogs);
                    modelCatalogs.set(agent.id, cat);
                    return { modelCatalogs };
                  });
                  setAuthRevision((n) => n + 1);
                })
                .catch(() => {
                  setAuthRevision((n) => n + 1);
                });
            } else {
              setAuthRevision((n) => n + 1);
            }
          }}
        />
      )}
    </>
  );
}

const parseEnv = (text: string) => parseAgentEnv(text, (pair) => new Error(tx`Expected NAME=value: ${pair}`));

/** Login hints are plain text with optional backtick-delimited command spans. */
function LoginHint({ text }: { text: string }) {
  const translate = useTxTemplate();
  return translate(text)
    .split(/(`[^`]+`)/g)
    .map((part, i) =>
      i % 2 === 1 ? (
        // oxlint-disable-next-line react/no-array-index-key -- code tokens can repeat; position is the identity
        <code key={i}>{part.slice(1, -1)}</code>
      ) : (
        part
      ),
    );
}

function ExternalLink({ url, label }: { url: string; label: string }) {
  // Links come from the registry: web pages only.
  if (!/^https?:\/\//i.test(url)) return null;
  return (
    <button type="button" className={styles.link} title={url} onClick={() => void openExternalUrl(url)}>
      <T>{label}</T>
    </button>
  );
}

/** The options a new task of `agent` starts with: each its effective default unless chosen. */
export function defaultOptions(
  agent: AgentProvider,
  chosen: Record<string, string>,
  newTaskApprovals: "bypass" | "ask" = "bypass",
): AgentConfigOption[] {
  const baseRaw = agent.config.filter(
    (o) =>
      o.id !== TASK_ONLY_APPROVAL &&
      !isPerModelOption(o) &&
      (o.values.length > 1 || (o.category === "model" && !!agent.acceptsAnyModel)),
  );
  const approvals = approvalDefaults(baseRaw, newTaskApprovals);
  const base = baseRaw.map((o) => {
    const policy = approvals[o.id];
    return {
      ...o,
      defaultValue: o.defaultValue ?? o.current,
      current: policy !== undefined && o.values.some((v) => v.value === policy) ? policy : o.current,
    };
  });
  const modelOption = base.find((o) => o.category === "model");
  const model = (modelOption && chosen[modelOption.id]) || modelOption?.current;
  const rawLevels = (model && agent.thoughtLevels?.[model]) || [];
  const modelDefaults = cursorModelDefaults(agent.base ?? agent.id, rawLevels);
  const levels = rawLevels
    .filter((o) => o.values.length > 1)
    .map((o) => {
      const policy = modelDefaults[o.id];
      return {
        ...o,
        defaultValue: o.defaultValue ?? o.current,
        current: policy !== undefined && o.values.some((v) => v.value === policy) ? policy : o.current,
      };
    });
  return [...base, ...levels];
}

const MODEL_SETTINGS_POLL_MS = 600;
type DefaultsAuthGate = "checking" | "unauthenticated" | "ready";

const isCatalogAuthError = (message: string | null | undefined): boolean =>
  !!message && /sign in required|authentication|not authenticated|unauthorized|not logged in/i.test(message);

/** The Settings window may not receive catalog events. Follow the initial snapshot until discovery finishes. */
function useAccountCatalog(
  agent: AgentProvider,
  backend: CommandsBackend,
  authGate: DefaultsAuthGate,
  accountScope: string | undefined,
  previewGithubAccount: string | undefined,
  force: boolean,
) {
  const refreshModels = backend.refreshModels;
  const previewCopilotModels = backend.previewCopilotModels;
  const enabled =
    agent.installed &&
    accountScope !== undefined &&
    !!(refreshModels || (agent.id === "copilot" && previewCopilotModels));
  const [result, setResult] = useState<{ agent: AgentProvider; scope: string; catalog: AgentModelCatalog } | null>(
    null,
  );

  useEffect(() => {
    if (!enabled || authGate !== "ready") return;
    const load =
      previewGithubAccount !== undefined && previewCopilotModels
        ? () => previewCopilotModels(previewGithubAccount, null)
        : refreshModels
          ? (reload: boolean) => (reload ? refreshModels(agent.id, null, true) : refreshModels(agent.id, null))
          : null;
    if (!load) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async (reload = false) => {
      try {
        const next = await load(reload);
        if (!live) return;
        setResult({ agent, scope: accountScope, catalog: next });
        if (next.refreshing) {
          timer = setTimeout(() => void poll(), MODEL_SETTINGS_POLL_MS);
        }
      } catch (e) {
        if (!live) return;
        setResult({
          agent,
          scope: accountScope,
          catalog: {
            provider: agent.id,
            config: [],
            thoughtLevels: {},
            refreshing: false,
            refreshedAtMs: null,
            retryAtMs: null,
            error: errorText(e),
          },
        });
      }
    };
    void poll(force);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [agent, authGate, enabled, previewCopilotModels, previewGithubAccount, force, refreshModels, accountScope]);
  if (!enabled) return undefined;
  return result?.agent === agent && result.scope === accountScope ? result.catalog : null;
}

function AgentDefaults({
  agent,
  backend,
  authGate,
  accountScope,
  accountCatalog: scopedAccountCatalog,
  previewGithubAccount,
}: {
  agent: AgentProvider;
  backend: CommandsBackend;
  authGate: DefaultsAuthGate;
  accountScope: string;
  accountCatalog: AgentModelCatalog | null | undefined;
  previewGithubAccount?: string;
}) {
  const form = useSettingsForm();
  const all = (form.useValue("agents.defaults") ?? {}) as Record<string, Record<string, string>>;
  const newTaskApprovals = (form.useValue("agents.newTaskApprovals") as "bypass" | "ask" | undefined) ?? "bypass";
  const chosen = all[agent.id] ?? {};
  const allTyped = (form.useValue("agents.customModels") ?? {}) as Record<string, string[]>;
  const typedModels = agent.acceptsAnyModel ? (allTyped[agent.id] ?? []) : null;
  const refreshModels = backend.refreshModels;
  const previewCopilotModels = backend.previewCopilotModels;
  const needsAccountCatalog = scopedAccountCatalog !== undefined;
  const scopeKey = `${agent.id}:${accountScope}`;
  const storeCatalog = useAgents((s) => s.modelCatalogs.get(agent.id));
  const [fetchedByScope, setFetchedByScope] = useState<Record<string, AgentModelCatalog>>({});
  const scopedFetchedCatalog = fetchedByScope[scopeKey] ?? null;
  const catalog = scopedFetchedCatalog ?? scopedAccountCatalog ?? (needsAccountCatalog ? undefined : storeCatalog);
  const effectiveAgent = useMemo<AgentProvider>(() => {
    if (needsAccountCatalog) {
      if (!catalog || catalog.refreshedAtMs == null) {
        return { ...agent, config: [], thoughtLevels: {} };
      }
      return {
        ...agent,
        config: catalog.config,
        thoughtLevels: catalog.thoughtLevels ?? {},
      };
    }
    if (!catalog) return agent;
    return {
      ...agent,
      config: catalog.config.length ? catalog.config : agent.config,
      thoughtLevels: { ...agent.thoughtLevels, ...catalog.thoughtLevels },
    };
  }, [agent, catalog, needsAccountCatalog]);
  const options = defaultOptions(
    { ...effectiveAgent, config: [...withCustomModels(effectiveAgent.config, typedModels)] },
    chosen,
    newTaskApprovals,
  );
  const modelOption = options.find((o) => o.category === "model");
  const selectedModel = (modelOption && chosen[modelOption.id]) || modelOption?.current || null;
  const canLoadModelSettings =
    previewGithubAccount !== undefined ? !!(previewCopilotModels || refreshModels) : !!refreshModels;
  const unknownModelSettings =
    !!selectedModel &&
    !!modelOption?.values.some((v) => v.value === selectedModel) &&
    !typedModels?.includes(selectedModel) &&
    !Object.hasOwn(effectiveAgent.thoughtLevels ?? {}, selectedModel);
  const fetchKey =
    authGate === "ready" && agent.installed && canLoadModelSettings && selectedModel && unknownModelSettings
      ? `${scopeKey}:${selectedModel}`
      : null;
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const loadingModel = fetchKey !== null && settledKey !== fetchKey;

  useEffect(() => {
    if (!fetchKey || !selectedModel) return;
    const loadModel =
      previewGithubAccount !== undefined && previewCopilotModels
        ? () => previewCopilotModels(previewGithubAccount, selectedModel)
        : refreshModels
          ? () => refreshModels(agent.id, selectedModel)
          : null;
    if (!loadModel) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      try {
        const next = await loadModel();
        if (!live) return;
        setFetchedByScope((prev) => ({ ...prev, [scopeKey]: next }));
        if (next.refreshing && !Object.hasOwn(next.thoughtLevels ?? {}, selectedModel)) {
          timer = setTimeout(() => void poll(), MODEL_SETTINGS_POLL_MS);
        } else {
          setSettledKey(fetchKey);
        }
      } catch {
        if (live) setSettledKey(fetchKey);
      }
    };
    void poll();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [agent.id, fetchKey, previewCopilotModels, previewGithubAccount, refreshModels, scopeKey, selectedModel]);

  if (authGate === "checking") {
    return (
      <p className={styles.statusNote}>
        <Spinner size={12} /> <T>Checking sign-in status…</T>
      </p>
    );
  }
  if (authGate === "unauthenticated" || isCatalogAuthError(catalog?.error)) {
    return (
      <p className={styles.text}>
        <T>Sign in above to view and choose models available for this account.</T>
      </p>
    );
  }
  if (
    needsAccountCatalog &&
    (!scopedAccountCatalog || (scopedAccountCatalog.refreshing && scopedAccountCatalog.refreshedAtMs == null))
  ) {
    return (
      <p className={styles.statusNote}>
        <Spinner size={12} /> <T>Loading models for this account…</T>
      </p>
    );
  }
  if (needsAccountCatalog && scopedAccountCatalog?.refreshedAtMs == null && scopedAccountCatalog?.error) {
    return (
      <p className={styles.error} role="alert">
        {scopedAccountCatalog.error}
      </p>
    );
  }
  if (!options.length)
    return (
      <p className={styles.text}>
        <T>The agent's models and modes can be chosen here after its first session.</T>
      </p>
    );
  const baseIds = new Set(effectiveAgent.config.filter((o) => !isPerModelOption(o)).map((o) => o.id));
  const choose = (id: string, value: string) => {
    const { [id]: _, ...rest } = chosen;
    const next: Record<string, string> = value ? { ...rest, [id]: value } : { ...rest };
    // Prune stale per-model defaults when switching to a model whose options are already known.
    if (modelOption && id === modelOption.id) {
      const nextModel = value || modelOption.current;
      const nextLevels = nextModel ? effectiveAgent.thoughtLevels?.[nextModel] : undefined;
      if (nextLevels) {
        for (const key of Object.keys(next)) {
          if (baseIds.has(key)) continue;
          const matching = nextLevels.find((o) => o.id === key);
          if (!matching || !matching.values.some((v) => v.value === next[key])) delete next[key];
        }
      }
    }
    if (typedModels && value && id === modelOption?.id && !modelOption.values.some((v) => v.value === value))
      form.set("agents.customModels", { ...allTyped, [agent.id]: [...typedModels, value] });
    const { [agent.id]: __, ...others } = all;
    form.set("agents.defaults", Object.keys(next).length ? { ...others, [agent.id]: next } : others);
  };
  return (
    <div className={styles.form}>
      {scopedAccountCatalog?.error && (
        <p className={styles.rowHint} role="alert">{tx`Could not refresh models: ${scopedAccountCatalog.error}`}</p>
      )}
      {options.map((o) => {
        const fallback = o.values.find((v) => v.value === o.current)?.name;
        const agentDefault = o.defaultValue ?? o.current;
        const defaultLabel = fallback
          ? o.current !== agentDefault
            ? tx`Default (${fallback})`
            : tx`Agent's default (${fallback})`
          : tx("Agent's default");
        const currentChoice = chosen[o.id] ?? "";
        const typed = o === modelOption && !!typedModels;
        const unavailableChoice =
          currentChoice && !o.values.some((v) => v.value === currentChoice)
            ? [{ value: currentChoice, label: tx`${currentChoice} (unavailable)`, verbatim: true, disabled: !typed }]
            : [];
        const values: SelectOption[] = o.values.map((v) => ({
          value: v.value,
          label: v.name,
          verbatim: true,
          detail: v.description ?? undefined,
          verbatimDetail: true,
        }));
        return (
          <Row key={o.id} label={o.name} htmlFor={`agent-default-${agent.id}-${o.id}`}>
            <div className={styles.select}>
              <Select
                id={`agent-default-${agent.id}-${o.id}`}
                alignDetails
                {...(typed && typedModelSearch)}
                value={currentChoice}
                options={[
                  { value: "", label: defaultLabel },
                  ...unavailableChoice,
                  ...(typed ? findableById(values) : values),
                ]}
                onChange={(value) => choose(o.id, value)}
              />
            </div>
          </Row>
        );
      })}
      {loadingModel && (
        <p className={styles.rowHint}>
          <T>Loading model settings…</T>
        </p>
      )}
      <p className={styles.rowHint}>
        <T>What you pick on the New Task page wins; these apply until then and after switching agents.</T>
      </p>
    </div>
  );
}
