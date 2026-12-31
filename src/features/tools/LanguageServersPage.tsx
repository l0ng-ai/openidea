/**
 * Settings › Languages & Frameworks › Language Servers: languages on the left,
 * the selected language's tools on the right, grouped by kind (language
 * servers, formatters, debuggers, plugins). Selecting a tool shows its install
 * actions and settings under its table. Settings are staged in the dialog and
 * written on Apply / OK; installs run right away.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import type { ToolCatalogEntry, ToolInfo } from "@/bindings";
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  fileIconName,
  Icon,
  IconButton,
  ProgressBar,
  Radio,
  SearchField,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  useSheetNav,
} from "@/ui";
import { useFormFactor } from "@/platform/formFactor";
import { PhoneStack } from "@/ui/PhoneStack";
import { sampleFileName } from "@/platform/fileTypes";
import { toolsBackend, type LanguageChoice } from "./backend";
import { onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useSettingsForm, useSettingsPageFocus } from "@/workbench/contributions";
import {
  languageNames,
  NewServerDialog,
  Section,
  ServerSettings,
  setServerEnabled,
  ToolSettings,
  useLanguageChoices,
} from "./ServerSettings";
import {
  runningServer,
  serverChoiceToggles,
  serverChoiceValue,
  VUE_HYBRID_SERVERS,
  VUE_LANGUAGE_SERVER,
  WEB_LS,
} from "./serverChoice";
import { isCustomServer, serverKey, type ServerEntry } from "./serverConfig";
import {
  cancelInstall,
  checkToolUpdates,
  installTool,
  refreshTools,
  STATUS_LABEL,
  uninstallTool,
  useTools,
  type InstallJob,
} from "./store";
import { downloadAllToolUpdates } from "./autoUpdate";
import styles from "./LanguageServersPage.module.css";
import { LOCALES, resolveLocale, tx, useI18n } from "@/platform/i18n";

const STATUS_TONE: Record<ToolInfo["status"], "success" | "accent" | "warning"> = {
  installed: "success",
  onPath: "accent",
  custom: "accent",
  missing: "warning",
};

const KINDS: ReadonlyArray<[ToolInfo["kind"], string]> = [
  ["languageServer", "Language Servers"],
  ["formatter", "Formatters"],
  ["debugger", "Debuggers"],
  ["plugin", "Plugins"],
  ["cli", "Command-Line Tools"],
];

/** Tools that serve no language (e.g. the Dev Containers CLI) are listed under this name. */
const OTHER = "Other Tools";

export interface LanguageEntry {
  name: string;
  tools: ToolInfo[];
  /** Tools to install so the language works: a server when none is available, likewise a debugger. */
  missing: ToolInfo[];
  state: "ready" | "partial" | "none";
}

const available = (t: ToolInfo) => t.status !== "missing";

function firstToInstall(tools: readonly ToolInfo[]): ToolInfo | undefined {
  return tools.find((t) => t.canInstall) ?? tools[0];
}

function languageEntry(name: string, tools: ToolInfo[]): LanguageEntry {
  const servers = tools.filter((t) => t.kind === "languageServer");
  // When there is a primary server with fallbacks for this language, an additional
  // server (e.g. Ruff) does not satisfy that chain. Only chains whose members all serve this
  // language count, so a shared server's alternatives from another language do not drop
  // this language's standalone primary server (e.g. YAML + phpantom, CSS + vtsls). A shared
  // fallback (web-ls) is found through the primary's chain, in the chain's order.
  const byServer = new Map(servers.map((t) => [t.name, t]));
  const chains = servers.map((t) => t.alternatives).filter((c) => c.length > 1 && c.every((n) => byServer.has(n)));
  const alternatives = [...new Set(chains.flat())].map((n) => byServer.get(n)!);
  // web-ls takes over from the hybrid servers while the Vue one is missing.
  const byWebLs =
    servers.some((t) => t.name === WEB_LS && available(t)) &&
    !servers.some((t) => t.name === VUE_LANGUAGE_SERVER && available(t));
  const required = name === "Vue" && !byWebLs ? servers.filter((t) => VUE_HYBRID_SERVERS.has(t.name)) : [];
  const primaryServers = required.length ? required : alternatives.length ? alternatives : servers;
  const debuggers = tools.filter((t) => t.kind === "debugger");
  const noServer = primaryServers.length > 0 && !primaryServers.some(available);
  const noDebugger = debuggers.length > 0 && !debuggers.some(available);
  const missing = [
    ...required.filter((t) => !available(t)),
    !required.length && noServer && firstToInstall(primaryServers),
    noDebugger && firstToInstall(debuggers),
  ].filter((t): t is ToolInfo => !!t);
  const state = !missing.length ? "ready" : noServer && (noDebugger || !debuggers.length) ? "none" : "partial";
  return { name, tools, missing, state };
}

/** Search tie order: popular languages first, then the alphabetical order of the list. */
const POPULAR = [
  "JavaScript",
  "TypeScript",
  "Python",
  "Java",
  "C#",
  "HTML",
  "CSS",
  "SQL",
  "Shell Script",
  "C++",
  "C",
  "Go",
  "PHP",
  "Rust",
  "Kotlin",
  "Swift",
  "Ruby",
  "Dart",
  "Lua",
  "Scala",
  "PowerShell",
  "Vue",
  "Svelte",
  "Astro",
  "Elixir",
  "Haskell",
  "Zig",
];

/** A language's place in the list: JSX variants right after their language. */
function popularity(name: string): number {
  const base = name.replace(/ JSX$/, "");
  const i = POPULAR.indexOf(base);
  return i < 0 ? POPULAR.length : i + (base === name ? 0 : 0.5);
}

/** One entry per language the tools serve, in name order; tools serving none come last. */
export function groupByLanguage(tools: readonly ToolInfo[], locale?: string): LanguageEntry[] {
  const byName = new Map<string, ToolInfo[]>();
  for (const t of tools)
    for (const lang of t.languages.length ? t.languages : [OTHER]) {
      const list = byName.get(lang) ?? [];
      list.push(t);
      byName.set(lang, list);
    }
  return [...byName]
    .sort(([a], [b]) => (a === OTHER ? 1 : b === OTHER ? -1 : a.localeCompare(b, locale)))
    .map(([name, list]) => languageEntry(name, list));
}

/**
 * Languages whose name or one of whose tools matches `query`, those matched by name first
 * (names starting with the query before the rest); `needsSetup` keeps the ones missing tools.
 */
export function filterLanguages(langs: readonly LanguageEntry[], query: string, needsSetup: boolean): LanguageEntry[] {
  const q = query.trim().toLowerCase();
  const rank = (l: LanguageEntry) => {
    if (!q) return 0;
    const name = l.name.toLowerCase();
    if (name.startsWith(q)) return name === q ? 0 : 1;
    if (name.includes(q)) return 2;
    return l.tools.some((t) => [t.name, t.displayName, t.command].some((s) => s.toLowerCase().includes(q))) ? 3 : -1;
  };
  return langs
    .map((l) => [l, rank(l)] as const)
    .filter(([l, r]) => r >= 0 && (!needsSetup || l.missing.length > 0))
    .sort((a, b) => a[1] - b[1] || (q ? popularity(a[0].name) - popularity(b[0].name) : 0))
    .map(([l]) => l);
}

/** Typing in the filter moves the selection: only a language that stays selected is checked early. */
const EARLY_CHECK_MS = 150;

/** Sidebar-only tool entry before `tools_list` has probed status, install paths and versions. */
function catalogTool(t: ToolCatalogEntry): ToolInfo {
  return {
    name: t.name,
    displayName: t.displayName,
    kind: t.kind,
    command: t.command,
    languages: t.languages,
    status: "onPath",
    path: null,
    version: null,
    installMethod: null,
    canInstall: false,
    unavailableReason: null,
    canUninstall: false,
    installHint: null,
    homepage: null,
    customError: null,
    defaultArgs: [],
    defaultInitializationOptions: null,
    alternatives: t.alternatives,
    companion: t.companion,
  };
}

/** A server added in this dialog, listed before Apply checks its executable. */
function pendingTool(name: string, entry: ServerEntry, languages: string[]): ToolInfo {
  return {
    name,
    displayName: name,
    kind: "languageServer",
    command: entry.command ?? "",
    languages,
    status: "missing",
    path: null,
    version: null,
    installMethod: null,
    canInstall: false,
    unavailableReason: null,
    canUninstall: false,
    installHint: null,
    homepage: null,
    customError: null,
    defaultArgs: [],
    defaultInitializationOptions: null,
    alternatives: [],
    companion: false,
  };
}

function JobRow({ tool, job }: { tool: ToolInfo; job: InstallJob }) {
  return (
    <div className={styles.job}>
      <ProgressBar value={job.fraction} aria-label={tx`Installing ${tool.displayName}`} className={styles.jobBar} />
      <div className={styles.jobLine}>
        <span className={styles.jobMessage} title={job.message ?? undefined}>
          {job.message ?? "Starting…"}
        </span>
        <Button size="small" variant="ghost" onClick={() => cancelInstall(tool.name)}>
          <T>Cancel</T>
        </Button>
      </div>
    </div>
  );
}

/** "1.40.2 · On PATH", or the status alone. */
function statusText(tool: ToolInfo, pending: boolean): string {
  if (pending) return tx("New");
  const status = tx(STATUS_LABEL[tool.status]);
  return tool.version ? `${tool.version} · ${status}` : status;
}

function ToolTable({
  tools,
  selected,
  pending,
  disabled,
  label,
  onSelect,
  leading,
  trailing,
  before,
  after,
}: {
  tools: ToolInfo[];
  selected: string | null;
  pending: ReadonlySet<string>;
  disabled: (t: ToolInfo) => boolean;
  label: string;
  onSelect: (name: string) => void;
  /** A control before each tool's name, e.g. the radio or on/off box that says whether it runs. */
  leading?: (t: ToolInfo) => ReactNode;
  /** A tag after each tool's name. */
  trailing?: (t: ToolInfo) => ReactNode;
  /** Rows above and below the tools (a group's Automatic and None choices). */
  before?: ReactNode;
  after?: ReactNode;
}) {
  const busy = useTools((s) => s.jobs);
  const updates = useTools((s) => s.updates);
  return (
    <ul className={styles.table} aria-label={label}>
      {before}
      {tools.map((t) => (
        <li key={t.name} className={clsx(styles.tableRow, t.name === selected && styles.tableRowSelected)}>
          {leading && <span className={styles.lead}>{leading(t)}</span>}
          <button
            type="button"
            className={styles.tableMain}
            aria-current={t.name === selected || undefined}
            data-tool={t.name}
            onClick={() => onSelect(t.name)}
          >
            <Badge dot tone={pending.has(t.name) ? "accent" : STATUS_TONE[t.status]}>
              {pending.has(t.name) ? tx("New") : tx(STATUS_LABEL[t.status])}
            </Badge>
            <span className={clsx(styles.toolName, disabled(t) && styles.toolOff)}>{tx(t.displayName)}</span>
            {!leading && disabled(t) && (
              <span className={styles.tag}>
                <T>Disabled</T>
              </span>
            )}
            {trailing?.(t)}
            {t.status === "installed" && updates[t.name] && (
              <span className={clsx(styles.tag, styles.updateTag)}>
                <T>Update</T>
              </span>
            )}
            <span className={styles.toolStatus}>{statusText(t, pending.has(t.name))}</span>
          </button>
          {t.status === "missing" && t.canInstall && !pending.has(t.name) && (
            <button
              type="button"
              className={styles.linkButton}
              disabled={!!busy[t.name]}
              aria-label={tx`Install ${t.displayName}`}
              onClick={() => void installTool(t.name)}
            >
              <T>Install</T>
            </button>
          )}
        </li>
      ))}
      {after}
    </ul>
  );
}

/** "ty (Python)" is just "ty" next to "Language server for Python". */
function shortName(t: ToolInfo, languages: readonly string[]): string {
  const suffix = /^(.*) \((.+)\)$/.exec(t.displayName);
  return suffix && languages.includes(suffix[2]!) ? suffix[1]! : t.displayName;
}

/**
 * Interchangeable servers (a server and its `fallback`s) as one radio group:
 * Automatic keeps them all on so the first one available runs, or exactly one
 * runs, or none. The server that will run is tagged.
 */
function ServerChoice({
  names,
  tools,
  servers,
  ...table
}: {
  names: string[];
  tools: ToolInfo[];
  servers: Record<string, ServerEntry>;
  selected: string | null;
  pending: ReadonlySet<string>;
  disabled: (t: ToolInfo) => boolean;
  onSelect: (name: string) => void;
}) {
  const form = useSettingsForm();
  const group = useId();
  const members = names.map((n) => tools.find((t) => t.name === n)).filter((t): t is ToolInfo => !!t);
  const common = members.reduce<string[]>(
    (acc, t) => acc.filter((l) => t.languages.includes(l)),
    members[0]!.languages,
  );
  const label = common.length ? tx`Language server for ${common.join(", ")}` : tx("Language server");
  const enabled = names.filter((n) => servers[n]?.enabled !== false);
  const value = serverChoiceValue(names, servers);
  const running = runningServer(members, enabled);
  const missing = members.find((t) => t.name === value && t.status === "missing");
  const warningId = useId();
  const choose = (choice: string) => {
    for (const { name, enabled: on } of serverChoiceToggles(names, choice)) setServerEnabled(form, name, on);
  };
  const order = members.map((t) => shortName(t, common)).join(" → ");
  const extra = (choice: "auto" | "none", text: string, hint: string) => (
    <li className={styles.tableRow}>
      <span className={styles.lead}>
        <Radio name={group} checked={value === choice} onChange={() => choose(choice)} aria-label={text} />
      </span>
      <button type="button" className={styles.tableMain} onClick={() => choose(choice)}>
        <span className={styles.toolName}>{text}</span>
        <span className={styles.toolStatus}>{hint}</span>
      </button>
    </li>
  );
  return (
    <div className={styles.group} role="radiogroup" aria-label={label}>
      <div className={styles.groupTitle}>
        {label}
        <span className={styles.groupHint}>
          <T>Only one runs at a time</T>
        </span>
      </div>
      <ToolTable
        {...table}
        tools={members}
        label={label}
        leading={(t) => (
          <Radio
            name={group}
            checked={value === t.name}
            onChange={() => {
              choose(t.name);
              table.onSelect(t.name);
            }}
            aria-label={tx`Use only ${t.displayName}`}
            aria-describedby={t === missing ? warningId : undefined}
          />
        )}
        trailing={(t) =>
          t === running ? (
            <span className={clsx(styles.tag, styles.runTag)}>
              <T>In use</T>
            </span>
          ) : (
            t === missing && (
              <span
                id={warningId}
                className={styles.warnTag}
                title={tx(t.installHint ?? t.unavailableReason ?? undefined)}
              >
                <T>No server in this group will run</T>
              </span>
            )
          )
        }
        before={extra("auto", tx("Automatic"), tx`First available: ${order}`)}
        after={extra("none", tx("None"), tx("No language server for these files"))}
      />
    </div>
  );
}

function NodeRuntimePreference() {
  const form = useSettingsForm();
  const key = "toolDownloads.preferManagedNode";
  return (
    <Checkbox
      checked={form.useValue(key) === true}
      onChange={(checked) => form.set(key, checked)}
      label="Prefer this copy for IDE tools"
    />
  );
}

/** The selected tool under its table: install actions, progress, log and settings. */
function ToolDetails({ tool, language, pending }: { tool: ToolInfo; language: string; pending: boolean }) {
  const job = useTools((s) => s.jobs[tool.name]);
  const last = useTools((s) => s.logs[tool.name]);
  const update = useTools((s) => (tool.status === "installed" ? s.updates[tool.name] : undefined));
  const [logOpen, setLogOpen] = useState(false);
  const log = job?.lines ?? last?.lines ?? [];
  const lastError = !job && last?.error !== "Cancelled" ? last?.error : null;
  const busy = !!job;
  // Servers and adapters show the install hint next to their executable.
  const manualHint =
    !pending &&
    !tool.canInstall &&
    tool.status === "missing" &&
    (tool.unavailableReason ?? (tool.kind === "plugin" ? tool.installHint : null));
  const shared = tool.languages.filter((l) => l !== language);
  const others = shared.join(", ");
  return (
    <div className={styles.details} aria-label={`${tool.displayName} details`}>
      <div className={styles.detailsHeader}>
        <div className={styles.detailsText}>
          <span className={styles.detailsTitle}>{tx(tool.displayName)}</span>
          {tool.homepage && (
            <a href={tool.homepage} target="_blank" rel="noreferrer">
              <T>Homepage</T>
            </a>
          )}
        </div>
        {tool.canInstall && (
          <Button
            size="small"
            variant={tool.status === "missing" || update ? "primary" : "secondary"}
            disabled={busy}
            title={
              tool.status === "onPath" && tool.path
                ? tx`Installs a copy into the IDE's own tools folder, used instead of ${tool.path}`
                : tool.installMethod
                  ? tx`Installs into the IDE's own tools folder via ${tool.installMethod}`
                  : undefined
            }
            onClick={() => void installTool(tool.name)}
            aria-label={
              update
                ? tx`Update ${tool.displayName}`
                : tool.status === "installed"
                  ? tx`Reinstall ${tool.displayName}`
                  : tx`Install ${tool.displayName}`
            }
          >
            {update
              ? tx("Update")
              : tool.status === "installed"
                ? tx("Reinstall")
                : tool.status === "onPath"
                  ? tx("Install IDE Copy")
                  : tx("Install")}
          </Button>
        )}
        {tool.canUninstall && (
          <Button size="small" variant="ghost" disabled={busy} onClick={() => void uninstallTool(tool.name)}>
            <T>Uninstall</T>
          </Button>
        )}
      </div>
      {shared.length > 0 && (
        <div className={styles.comment}>{tx`Also used for ${others}; settings apply to all of them.`}</div>
      )}
      {update && !job && (
        <div className={styles.notice} role="note">
          {tx`Version ${update.latest} is available.`}
        </div>
      )}
      {tool.name === "node-runtime" && tool.status === "installed" && <NodeRuntimePreference />}
      {tool.nodeDownload && tool.nodeDownload.reason !== "upgrade" && tool.canInstall && !job && (
        <div className={styles.notice} role="note">
          <T>Also downloads Node.js (30–60 MB) for IDE tools only.</T>
        </div>
      )}
      {job && <JobRow tool={tool} job={job} />}
      {lastError && (
        <div className={styles.error} role="alert">
          {lastError}
        </div>
      )}
      {manualHint && (
        <div className={styles.notice} role="note">
          {tx(manualHint)}
        </div>
      )}
      {log.length > 0 && (
        <div>
          <button
            type="button"
            className={styles.linkButton}
            aria-expanded={logOpen}
            onClick={() => setLogOpen(!logOpen)}
          >
            {logOpen ? tx("Hide install log") : tx("Show install log")}
          </button>
          {logOpen && (
            <pre className={styles.log} aria-label={`${tool.displayName} install log`}>
              {log.join("\n")}
            </pre>
          )}
        </div>
      )}
      {tool.kind === "languageServer" ? (
        <ServerSettings tool={tool} pending={pending} />
      ) : (
        tool.kind === "debugger" && <ToolSettings tool={tool} />
      )}
    </div>
  );
}

/** The language's file-type icon, as in the Project view. */
function LanguageIcon({ name, known }: { name: string; known: readonly LanguageChoice[] }) {
  const lang = known.find((l) => l.name === name);
  const sample = lang
    ? sampleFileName({
        extensions: lang.extensions ?? [],
        filenames: lang.filenames,
      })
    : null;
  return <Icon name={name === OTHER ? "package" : sample ? fileIconName(sample) : "file-text"} size={16} />;
}

const STATE_BADGE: Record<LanguageEntry["state"], ["success" | "warning", string]> = {
  ready: ["success", "Ready"],
  partial: ["warning", "Partly set up"],
  none: ["warning", "Not set up"],
};

function LanguageDetails({
  language,
  selectedTool,
  pending,
  servers,
  known,
  onSelectTool,
  removeButton,
}: {
  language: LanguageEntry;
  known: readonly LanguageChoice[];
  selectedTool: string | null;
  pending: ReadonlySet<string>;
  servers: Record<string, ServerEntry>;
  onSelectTool: (name: string) => void;
  removeButton?: ReactNode;
}) {
  const form = useSettingsForm();
  const jobs = useTools((s) => s.jobs);
  const [tone, stateLabel] = STATE_BADGE[language.state];
  const installable = language.missing.filter((t) => t.canInstall && !jobs[t.name]);
  const count = installable.length;
  const disabled = (t: ToolInfo) => servers[t.name]?.enabled === false;
  const selected = language.tools.find((t) => t.name === selectedTool) ?? language.tools[0] ?? null;
  const pane = useRef<HTMLDivElement>(null);
  // The tool's row is already listed; its details open under its table.
  const reveal = (name: string) => {
    onSelectTool(name);
    pane.current
      ?.querySelector<HTMLElement>(`[data-tool="${CSS.escape(name)}"]`)
      ?.scrollIntoView?.({ block: "start", behavior: "smooth" });
  };
  const table = {
    selected: selected?.name ?? null,
    pending,
    disabled,
    onSelect: onSelectTool,
  };
  return (
    <div ref={pane} className={styles.language} aria-label={tx`${language.name} tools`}>
      <div className={styles.languageHeader}>
        <LanguageIcon name={language.name} known={known} />
        <span className={styles.languageTitle}>{language.name === OTHER ? tx(OTHER) : language.name}</span>
        {language.name !== OTHER && <Badge tone={tone}>{tx(stateLabel)}</Badge>}
        <span className={styles.grow} />
        {removeButton}
        {installable.length > 0 && (
          <Button size="small" onClick={() => installable.forEach((t) => void installTool(t.name))}>
            {tx`Install Missing (${count})`}
          </Button>
        )}
      </div>
      {language.missing.length > 0 && (
        <div className={styles.banner} role="note">
          <T>Not installed:</T>
          {language.missing.map((t) => (
            <button key={t.name} type="button" className={styles.linkButton} onClick={() => reveal(t.name)}>
              {t.displayName}
            </button>
          ))}
        </div>
      )}
      {KINDS.map(([kind, title]) => {
        const tools = language.tools.filter((t) => t.kind === kind);
        if (!tools.length) return null;
        // Interchangeable servers form a radio group each; the rest run alongside them.
        // A group belongs to this language when all of its servers serve it (kmp-lsp is in
        // the Java group and the Kotlin one).
        const names = new Set(tools.map((t) => t.name));
        const groups =
          kind === "languageServer"
            ? [
                ...new Map(
                  tools
                    .filter((t) => t.alternatives.length > 1 && t.alternatives.every((n) => names.has(n)))
                    .map((t) => [t.alternatives.join("\n"), t.alternatives]),
                ).values(),
              ]
            : [];
        const grouped = new Set(groups.flat());
        const rest = tools.filter((t) => !grouped.has(t.name));
        const toggles = kind === "languageServer";
        return (
          <Section key={kind} title={title}>
            {groups.map((g) => (
              <ServerChoice key={g.join("\n")} names={g} tools={tools} servers={servers} {...table} />
            ))}
            {rest.length > 0 && (
              <div className={styles.group}>
                {groups.length > 0 && (
                  <div className={styles.groupTitle}>
                    <T>Additional servers</T>
                    <span className={styles.groupHint}>
                      <T>Run alongside the one above</T>
                    </span>
                  </div>
                )}
                <ToolTable
                  {...table}
                  tools={rest}
                  label={tx(title)}
                  leading={
                    toggles
                      ? (t) => (
                          <Checkbox
                            checked={!disabled(t)}
                            onChange={(on) => setServerEnabled(form, t.name, on)}
                            aria-label={tx`Use ${t.displayName}`}
                          />
                        )
                      : undefined
                  }
                />
              </div>
            )}
            {selected && tools.includes(selected) && (
              <ToolDetails
                key={selected.name}
                tool={selected}
                language={language.name}
                pending={pending.has(selected.name)}
              />
            )}
          </Section>
        );
      })}
    </div>
  );
}

export function LanguageServersPage() {
  const { tools, loaded, loading, error, checkingUpdates, updates } = useTools();
  const [downloadingUpdates, setDownloadingUpdates] = useState(false);
  const canDownload = tools.some((tool) => updates[tool.name] && tool.installMethod !== "npm");
  const form = useSettingsForm();
  const [query, setQuery] = useState("");
  const [needsSetup, setNeedsSetup] = useState(false);
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const [showDetails, setShowDetails] = useState(false);
  const [selectedLanguage, setSelectedLanguage] = useState<string | null>(null);
  const [selectedTool, setSelectedTool] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [catalog, setCatalog] = useState<ToolCatalogEntry[] | null>(null);
  /** Tools of the languages looked at before the whole list has been checked. */
  const [early, setEarly] = useState<ReadonlyMap<string, ToolInfo>>(new Map());
  const list = useRef<HTMLUListElement>(null);
  const known = useLanguageChoices();
  const staged = form.useValue("languageServers") as Record<string, ServerEntry> | undefined;
  const servers = useMemo(() => staged ?? {}, [staged]);
  const applied = useProject((s) => s.settings?.languageServers);

  useEffect(() => {
    let live = true;
    const loadCatalog = () => {
      void toolsBackend()
        .catalog()
        .then((entries) => {
          if (live) setCatalog(entries);
        })
        .catch(() => {});
    };
    void refreshTools();
    loadCatalog();
    // Asks each install source once per session; the refresh button asks again.
    if (!useTools.getState().updatesChecked) void checkToolUpdates();
    // Applied paths and servers change what is found and listed.
    const off = onIdeEvent("settingsChanged", (e) => {
      if (
        !e.key ||
        /^(tools|languageServers|toolDownloads\.(vueLanguageServerVersion|preferManagedNode))(\.|$)/.test(e.key)
      ) {
        void refreshTools();
        loadCatalog();
      }
    });
    return () => {
      live = false;
      off();
    };
  }, []);

  // The sidebar renders the static catalog until the full status list arrives.
  const sidebarTools = useMemo(
    () => (loaded ? tools : (catalog ?? []).map((t) => early.get(t.name) ?? catalogTool(t))),
    [loaded, tools, catalog, early],
  );

  // The backend's list, minus servers removed here and plus servers added here (until Apply).
  const { all, pending } = useMemo(() => {
    const list = sidebarTools.filter((t) => !isCustomServer(applied?.[t.name]) || isCustomServer(servers[t.name]));
    const added = new Set<string>();
    for (const [name, entry] of Object.entries(servers)) {
      if (!isCustomServer(entry) || list.some((t) => t.name === name)) continue;
      list.push(pendingTool(name, entry, languageNames(entry.languages ?? [], known)));
      added.add(name);
    }
    return { all: list, pending: added };
  }, [sidebarTools, servers, applied, known]);

  const locale = useI18n((s) => s.locale);
  const languages = useMemo(() => groupByLanguage(all, LOCALES[resolveLocale(locale)].tag), [all, locale]);
  const shown = useMemo(
    () => filterLanguages(languages, query, needsSetup && loaded),
    [languages, query, needsSetup, loaded],
  );
  const listReady = loaded || catalog !== null;
  // A tool picked outside the list (a server just added) brings its language along.
  const current = shown.find((l) => l.name === selectedLanguage);
  const selected =
    (selectedTool && !current?.tools.some((t) => t.name === selectedTool)
      ? shown.find((l) => l.tools.some((t) => t.name === selectedTool))
      : current) ??
    shown[0] ??
    null;
  // Until then, the selected language's own tools are checked on their own.
  const unchecked = loaded
    ? ""
    : (selected?.tools ?? [])
        .map((t) => t.name)
        .filter((name) => !early.has(name) && !pending.has(name))
        .join("\n");
  useEffect(() => {
    if (!unchecked) return;
    let live = true;
    const timer = setTimeout(() => {
      void toolsBackend()
        .list(unchecked.split("\n"))
        .then((found) => {
          if (live) setEarly((known) => new Map([...known, ...found.map((t) => [t.name, t] as const)]));
        })
        .catch(() => {});
    }, EARLY_CHECK_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [unchecked]);
  const tool = selected?.tools.find((t) => t.name === selectedTool) ?? null;
  const removable = !!tool && (servers[tool.name]?.languages?.length ?? 0) > 0;

  const selectLanguage = (name: string) => {
    setSelectedLanguage(name);
    setSelectedTool(null);
  };

  // Opened as `languages.servers#<tool>` (the status bar's Language Servers popup): that tool's
  // language and details.
  const { focus, consume } = useSettingsPageFocus();
  useEffect(() => {
    if (!focus) return;
    const frame = requestAnimationFrame(() => {
      setNeedsSetup(false);
      setQuery("");
      setSelectedLanguage(null);
      setSelectedTool(focus);
      setShowDetails(true);
      consume();
    });
    return () => cancelAnimationFrame(frame);
  }, [focus, consume]);

  const selectedName = selected?.name;
  useEffect(() => {
    if (!selectedName) return;
    list.current?.querySelector<HTMLElement>(`[data-language="${CSS.escape(selectedName)}"]`)?.scrollIntoView?.({
      block: "nearest",
    });
  }, [selectedName]);

  const onListKey = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const i = selected ? shown.indexOf(selected) : -1;
    const next = shown[Math.min(shown.length - 1, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1)))];
    if (!next) return;
    selectLanguage(next.name);
    e.currentTarget.querySelector<HTMLElement>(`[data-language="${CSS.escape(next.name)}"]`)?.focus();
  };

  const detailTitle = phone && showDetails ? selectedName : undefined;
  const nav = useMemo(
    () =>
      detailTitle
        ? {
            title: detailTitle === OTHER ? tx(OTHER) : detailTitle,
            backLabel: "Language Servers",
            back: () => {
              setShowDetails(false);
              requestAnimationFrame(() =>
                list.current?.querySelector<HTMLElement>('[aria-current="true"]')?.focus({ preventScroll: true }),
              );
            },
          }
        : null,
    [detailTitle],
  );
  useSheetNav(nav);

  const removeButton = (
    <IconButton
      icon="minus"
      size="small"
      title="Remove Language Server"
      disabled={!removable}
      onClick={() => {
        if (!tool) return;
        form.set(serverKey(tool.name), null);
        setShowDetails(false);
      }}
    />
  );
  const intro = (
    <p className={styles.intro}>
      {tx(
        "Language servers, formatters and debug adapters for each language. Missing tools can be installed into the IDE's own tools folder; nothing is downloaded until you click Install.",
      )}
    </p>
  );
  const side = (
    <div className={styles.side}>
      <div className={styles.toolbar}>
        <IconButton icon="plus" size="small" title="Add Language Server…" onClick={() => setAdding(true)} />
        {!phone && removeButton}
        <span className={styles.toolbarSep} aria-hidden />
        {loading || checkingUpdates ? (
          <Spinner size={14} label="Checking tools" />
        ) : (
          <IconButton
            icon="refresh"
            size="small"
            title="Re-check installed tools"
            onClick={() => {
              void refreshTools();
              void checkToolUpdates();
            }}
          />
        )}
        <IconButton
          icon="download"
          size="small"
          title={canDownload ? "Download Release Updates" : "No updates to download"}
          disabled={!canDownload || downloadingUpdates}
          onClick={() => {
            setDownloadingUpdates(true);
            void downloadAllToolUpdates().finally(() => setDownloadingUpdates(false));
          }}
        />
        <IconButton
          icon="filter"
          size="small"
          title="Show Only Languages Missing Tools"
          disabled={!loaded}
          pressed={needsSetup && loaded}
          onClick={() => setNeedsSetup(!needsSetup)}
        />
      </div>
      <SearchField
        className={styles.search}
        value={query}
        onChange={setQuery}
        placeholder="Language or tool"
        aria-label="Filter languages"
      />
      <ul ref={list} className={styles.list} aria-label={tx("Languages")} onKeyDown={onListKey}>
        {shown.map((l) => (
          <li key={l.name} className={clsx(styles.row, l === selected && styles.rowSelected)}>
            <button
              type="button"
              className={styles.rowMain}
              aria-current={l === selected || undefined}
              data-language={l.name}
              onClick={() => {
                selectLanguage(l.name);
                if (phone) setShowDetails(true);
              }}
            >
              <LanguageIcon name={l.name} known={known} />
              <span className={styles.rowName}>{l.name === OTHER ? tx(OTHER) : l.name}</span>
              {l.missing.length > 0 && (
                <span className={styles.rowHint}>
                  {l.state === "none" ? tx("Not set up") : tx`${l.missing.length} missing`}
                </span>
              )}
              {phone && <Icon name="chevron-right" size={16} />}
            </button>
          </li>
        ))}
        {listReady && shown.length === 0 && (
          <li className={styles.listEmpty}>
            <T>No languages match.</T>
          </li>
        )}
        {!listReady && !error && (
          <li className={styles.listEmpty}>
            <T>Checking installed tools…</T>
          </li>
        )}
      </ul>
    </div>
  );
  const detail = selected ? (
    loaded || !unchecked ? (
      <LanguageDetails
        key={selected.name}
        language={selected}
        selectedTool={selectedTool}
        pending={pending}
        servers={servers}
        known={known}
        onSelectTool={setSelectedTool}
        removeButton={phone && removable ? removeButton : null}
      />
    ) : (
      <EmptyState className={styles.detailsEmpty} title="Loading…" />
    )
  ) : null;

  return (
    <div className={styles.page}>
      {!phone && intro}
      {error && (
        <div className={styles.error} role="alert">
          {error}
        </div>
      )}
      {phone ? (
        <PhoneStack detail={detailTitle ? detail : null}>
          {intro}
          {side}
        </PhoneStack>
      ) : (
        <SplitGroup className={styles.body}>
          <SplitPanel id="languages" defaultSize="220px" minSize="168px" groupResizeBehavior="preserve-pixel-size">
            {side}
          </SplitPanel>
          <SplitHandle aria-label={tx("Resize language server panes")} />
          <SplitPanel id="details" minSize="240px">
            {detail ?? (
              <EmptyState className={styles.detailsEmpty} title={loaded ? "No language selected" : "Loading…"} />
            )}
          </SplitPanel>
        </SplitGroup>
      )}
      {adding && (
        <NewServerDialog
          existing={all.map((t) => t.name)}
          onClose={() => setAdding(false)}
          onAdded={(name) => {
            setAdding(false);
            setNeedsSetup(false);
            setQuery("");
            setSelectedLanguage(null);
            setSelectedTool(name);
            setShowDetails(true);
          }}
        />
      )}
    </div>
  );
}
