/**
 * Settings › Plugins, laid out like IDEA: Available / Installed tabs with a
 * gear menu, a searchable list on the left (enable checkboxes) and the
 * selected plugin's details on the right (Overview / What's New).
 *
 * There is no network repository: Available lists the plugin packages
 * available locally (`plugin_catalog`) and installs them from disk.
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import type {
  CapabilityInfo,
  CatalogPlugin,
  DependencyState,
  MarketPlugin,
  PluginIcon as PluginIconData,
  PluginInfo,
  PluginProgram,
  PluginNetSetting,
  PluginFsReadSetting,
  PluginStatus,
} from "@/bindings";
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  Icon,
  IconButton,
  ProgressBar,
  SearchField,
  Select,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tabs,
  showContextMenu,
  type MenuItem,
  T,
} from "@/ui";
import { useAccountAvailable } from "@/workbench/account";
import { canCancel, cancelTask, useTasks, type BackgroundTask } from "@/workbench/tasks";
import { Reviews } from "./Reviews";
import { Screenshots } from "./Screenshots";
import { RatingLabel } from "./Stars";
import { CapabilityApiText, CapabilityReason, RiskBadge, sortByRisk, capabilityDescription } from "./consent";
import { pluginIconName } from "./pluginIcon";
import { resolveReportTarget } from "./reportIssue";
import { openPluginIssueReport } from "./reportIssueStore";
import { formatDownloads, groupMarket, type MarketSort, monogram, suggestedFor, suggestionPaths } from "./market";
import { projectHas } from "./workspaceContains";
import { localizeContributions, usePluginCatalogs, usePluginT } from "./pluginText";
import { itemsOf, uiPoint } from "./projection";
import {
  compareVersions,
  downloadTaskId,
  isUpdate,
  grantPlugin,
  installFromDisk,
  installFromMarket,
  refreshMarket,
  rollBackPlugin,
  setMarketUrl,
  refreshCatalog,
  refreshPlugins,
  reloadPlugin,
  rescanPlugins,
  setAllInstalledEnabled,
  setPluginCapability,
  revokePluginNetHost,
  revokePluginSshHost,
  approvePluginNetSetting,
  forgetPluginNetSetting,
  approvePluginFsReadSetting,
  forgetPluginFsReadSetting,
  setPluginEnabled,
  setPluginProjectEnabled,
  uninstallPlugin,
  updateAllPlugins,
  usePlugins,
  PERMISSIONS_FOCUS,
  REVIEWS_FOCUS,
} from "./store";
import { formatTimestamp } from "@/platform/dateFormat";
import { useProject } from "@/platform/project";
import { onIndexListChanged } from "@/platform/indexState";
import { openExternalUrl } from "@/platform/openUrl";
import { importIntellijTheme, showInstalledIntellijThemes } from "./intellijImport";
import { promptInput } from "@/workbench/inputDialogs";
import { useSettingsHeaderSlot, useSettingsPageFocus } from "@/workbench/contributions";
import { createPortal } from "react-dom";
import styles from "./PluginsPage.module.css";
import { pluginsBackend } from "./backend";
import { confirmProgram } from "./permissionPrompt";
import { confirmDisableDependents, toggleCheckboxEnabled } from "./toggle";
import { tx, useI18n, useTx } from "@/platform/i18n";
import { PluginMarkdown, localizePluginText } from "./pluginMarkdown";

const STATUS: Record<
  PluginStatus,
  {
    label: string;
    tone: "success" | "accent" | "neutral" | "danger" | "warning";
  }
> = {
  active: { label: "Running", tone: "success" },
  inactive: { label: "Enabled", tone: "accent" },
  static: { label: "Enabled", tone: "accent" },
  disabled: { label: "Disabled", tone: "neutral" },
  needsConsent: { label: "Needs permission", tone: "warning" },
  failed: { label: "Failed", tone: "danger" },
  blocked: { label: "Blocked", tone: "warning" },
};

const DEPENDENCY_STATE: Record<DependencyState, { label: string; tone: "success" | "neutral" | "warning" }> = {
  satisfied: { label: "Installed", tone: "success" },
  missing: { label: "Not installed", tone: "warning" },
  disabled: { label: "Disabled", tone: "neutral" },
  version: { label: "Wrong version", tone: "warning" },
  blocked: { label: "Cannot run", tone: "warning" },
};

/** Human names of the built-in contribution points (others show their id). */
const POINT_TITLES: Record<string, string> = {
  commands: "Commands",
  themes: "Themes",
  iconThemes: "File Icon Themes",
  languages: "Languages",
  providers: "Editor Providers",
  javaAgents: "Java Agents",
  skills: "Agent Skills",
  locales: "Translations",
};

function pointTitle(point: string) {
  const title = uiPoint(point)?.title ?? POINT_TITLES[point];
  return title ? tx(title) : point;
}

export const NO_REPOSITORY = "There is no online plugin repository";

type Tab = "marketplace" | "installed";

const matches = (texts: readonly (string | null | undefined)[], q: string) =>
  texts.some((s) => !!s && s.toLowerCase().includes(q));

export function filterPlugins(plugins: readonly PluginInfo[], query: string): PluginInfo[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...plugins];
  return plugins.filter((p) =>
    matches(
      [
        p.name,
        p.id,
        p.description,
        ...Object.values(p.descriptionLocales ?? {}),
        ...p.authors,
        ...p.contributions.map((c) => c.label),
      ],
      q,
    ),
  );
}

export function filterCatalog(catalog: readonly CatalogPlugin[], query: string): CatalogPlugin[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...catalog];
  return catalog.filter((p) =>
    matches([p.name, p.id, p.description, ...Object.values(p.descriptionLocales ?? {}), ...p.authors], q),
  );
}

/** What the Available tab offers for a catalog package given what is installed. */
export function catalogState(
  entry: CatalogPlugin,
  installed: readonly PluginInfo[],
): "install" | "update" | "installed" | "dev" {
  const have = installed.find((p) => p.id === entry.id);
  if (!have) return "install";
  if (have.source !== "installed") return "dev";
  return compareVersions(entry.version, have.version) > 0 ? "update" : "installed";
}

const vendorOf = (authors: readonly string[]) => authors.join(", ");

/** Where to read more about a plugin: its manifest's homepage, else the marketplace's (its repository). */
function useHomepage(plugin: PluginInfo): string | null {
  const listed = usePlugins((s) =>
    plugin.homepage || plugin.source !== "installed"
      ? undefined
      : s.market?.find((m) => m.id === plugin.id && m.homepage)?.homepage,
  );
  return plugin.homepage || listed || null;
}

/** The marketplace's newer version of an installed plugin, if there is one this IDE can load. */
function useMarketUpdate(plugin: PluginInfo): MarketPlugin | undefined {
  return usePlugins((s) =>
    plugin.source === "installed"
      ? s.market?.find((m) => m.id === plugin.id && m.compatible && compareVersions(m.version, plugin.version) > 0)
      : undefined,
  );
}

function PluginIcon({
  id,
  icon,
  name,
  detail,
}: {
  id: string;
  icon: PluginIconData | null | undefined;
  /** Without an icon: its first letter on a tint of its own instead of the generic icon. */
  name?: string;
  detail?: boolean;
}) {
  if (!icon && name) {
    const { letter, tone } = monogram(id, name);
    return (
      <span className={clsx(styles.icon, styles.monogram, styles[`tone${tone}`])} aria-hidden>
        {letter}
      </span>
    );
  }
  // A plugin's own icon fills the tile, as the initials do; the generic one sits on a plate.
  return (
    <span className={clsx(styles.icon, icon && styles.ownIcon)} aria-hidden>
      <Icon name={pluginIconName(id, icon)} size={icon ? (detail ? 48 : 40) : 20} />
    </span>
  );
}

function ListHeader({
  title,
  count,
  collapsed,
  onToggle,
}: {
  title: string;
  count: number;
  collapsed?: boolean;
  onToggle?: () => void;
}) {
  if (!onToggle)
    return (
      <li className={styles.groupHeader} aria-hidden>
        <span>{title}</span>
        <span className={styles.groupCount}>{count}</span>
      </li>
    );
  return (
    <li className={styles.groupHeader} role="presentation">
      <button type="button" className={styles.groupToggle} aria-expanded={!collapsed} onClick={onToggle}>
        <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={12} />
        <span>{title}</span>
        <span className={styles.groupCount}>{count}</span>
      </button>
    </li>
  );
}

/** Group titles the user folded in the plugin list (per page instance). */
function useCollapsed(): [ReadonlySet<string>, (key: string) => void] {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  return [collapsed, toggle];
}

function InstalledRow({ plugin, selected, onSelect }: { plugin: PluginInfo; selected: boolean; onSelect: () => void }) {
  const busy = usePlugins((s) => !!s.busy[plugin.id]);
  const project = useProject((s) => s.project);
  const update = useMarketUpdate(plugin);
  const projectOverride = plugin.projectOverride ?? null;
  const openContextMenu = (e: MouseEvent<HTMLLIElement>) => {
    if (!project || plugin.source === "dev" || busy) return;
    e.preventDefault();
    showContextMenu({ x: e.clientX, y: e.clientY }, scopeMenuItems(plugin));
  };
  return (
    <li
      className={clsx(styles.row, selected && styles.rowSelected, !plugin.enabled && styles.rowDisabled)}
      onContextMenu={openContextMenu}
    >
      <button
        type="button"
        className={styles.rowMain}
        aria-current={selected || undefined}
        onClick={onSelect}
        title={plugin.description || plugin.name}
      >
        <PluginIcon id={plugin.id} icon={plugin.icon} />
        <span className={styles.rowText}>
          <span className={styles.rowTitle}>
            <span className={styles.rowName}>{plugin.name}</span>
          </span>
          <RowMeta id={plugin.id}>
            <span className={styles.rowVendor}>{vendorOf(plugin.authors) || plugin.id}</span>
            {plugin.source !== "installed" && (
              <span className={styles.devTag}>{plugin.source === "linked" ? tx("linked") : tx("dev")}</span>
            )}
            {projectOverride === true && <span className={styles.projectTag}>{tx("this project")}</span>}
            {projectOverride === false && <span className={styles.projectOffTag}>{tx("disabled here")}</span>}
            {plugin.status === "failed" && (
              <Badge dot tone="danger">
                {tx("Failed")}
              </Badge>
            )}
            {plugin.status === "needsConsent" && (
              <Badge dot tone="warning">
                {tx("Needs permission")}
              </Badge>
            )}
          </RowMeta>
        </span>
      </button>
      {update && <MarketAction entry={update} compact />}
      <Checkbox
        className={styles.rowCheck}
        checked={plugin.enabled}
        disabled={busy}
        onChange={(on) => void toggleCheckboxEnabled(plugin, on)}
        aria-label={plugin.enabled ? tx`Disable ${plugin.name}` : tx`Enable ${plugin.name}`}
      />
    </li>
  );
}

function installActionLabel(name: string, update: boolean) {
  return update ? tx`Update ${name}` : tx`Install ${name}`;
}

function CatalogButton({ entry, compact }: { entry: CatalogPlugin; compact?: boolean }) {
  const plugins = usePlugins((s) => s.plugins);
  const installing = usePlugins((s) => s.installing);
  const state = catalogState(entry, plugins);
  if (state === "installed" || state === "dev") {
    return <span className={styles.installedTag}>{state === "dev" ? tx("Dev plugin loaded") : tx("Installed")}</span>;
  }
  const label = state === "update" ? "Update" : "Install";
  return (
    <Button
      size="small"
      variant={compact ? "secondary" : "primary"}
      disabled={installing || !!entry.problem}
      title={entry.problem ?? undefined}
      aria-label={installActionLabel(entry.name, state === "update")}
      onClick={(e) => {
        e.stopPropagation();
        void installFromDisk(entry.path);
      }}
    >
      {label}
    </Button>
  );
}

function CatalogRow({ entry, selected, onSelect }: { entry: CatalogPlugin; selected: boolean; onSelect: () => void }) {
  return (
    <li className={clsx(styles.row, selected && styles.rowSelected)}>
      <button
        type="button"
        className={styles.rowMain}
        aria-current={selected || undefined}
        onClick={onSelect}
        title={entry.description || entry.name}
      >
        <PluginIcon id={entry.id} icon={entry.icon} />
        <span className={styles.rowText}>
          <span className={styles.rowName}>{entry.name}</span>
          <span className={styles.rowMeta}>
            <span className={styles.rowVendor}>{vendorOf(entry.authors) || entry.id}</span>
          </span>
        </span>
      </button>
      <CatalogButton entry={entry} compact />
    </li>
  );
}

function Section({ title, anchor, children }: { title: string; anchor?: string; children: ReactNode }) {
  return (
    <section className={styles.section} aria-label={title} data-anchor={anchor}>
      <h3 className={styles.sectionTitle}>{title}</h3>
      {children}
    </section>
  );
}

/** What a plugin needs, who needs it and the extension points it offers; nothing when it has none. */
function Relations({ plugin }: { plugin: PluginInfo }) {
  return (
    <>
      {plugin.depends.length > 0 && (
        <Section title={tx("Requires")}>
          <ul className={styles.items} aria-label={tx("Required plugins")}>
            {plugin.depends.map((dep) => (
              <li key={dep.id} className={styles.item}>
                <span className={styles.itemMain}>
                  {dep.name ?? dep.id}
                  {dep.version ? ` ${dep.version}` : ""}
                  {dep.optional ? ` ${tx("(optional)")}` : ""}
                </span>
                <Badge tone={DEPENDENCY_STATE[dep.state].tone}>{tx(DEPENDENCY_STATE[dep.state].label)}</Badge>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {plugin.dependents.length > 0 && (
        <Section title={tx("Required by")}>
          <ul className={styles.items} aria-label={tx("Plugins that require this one")}>
            {plugin.dependents.map((dependent) => (
              <li key={dependent.id} className={styles.item}>
                <span className={styles.itemMain}>{dependent.name}</span>
                {!dependent.enabled && <Badge tone="neutral">{tx("Disabled")}</Badge>}
              </li>
            ))}
          </ul>
        </Section>
      )}
      {plugin.extensionPoints.length > 0 && (
        <Section title={tx("Extension points")}>
          <ul className={styles.items} aria-label={tx("Extension points this plugin offers")}>
            {plugin.extensionPoints.map((point) => (
              <li key={point.id} className={styles.item}>
                <span className={styles.itemMain} title={point.description || point.id}>
                  <span className={styles.mono}>{point.id}</span>
                </span>
                <span className={styles.muted}>
                  {point.contributors.length > 0
                    ? tx`Contributed by ${point.contributors.join(", ")}`
                    : tx("No contributions")}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

async function toggleEnabled(plugin: PluginInfo): Promise<void> {
  const restart = plugin.enabled && plugin.status === "failed";
  const nextEnabled = !plugin.enabled || restart;
  if (!nextEnabled && !(await confirmDisableDependents(plugin))) return;
  // Preserve project scope when toggling or restarting a plugin with an active project override.
  if (plugin.projectOverride != null) {
    await setPluginProjectEnabled(plugin.id, nextEnabled);
  } else {
    // Enabling an enabled plugin stops and starts it again: that is "Restart".
    await setPluginEnabled(plugin.id, nextEnabled);
  }
}

function scopeMenuItems(plugin: PluginInfo): MenuItem[] {
  const globalEnabled = plugin.globalEnabled ?? plugin.enabled;
  const override = plugin.projectOverride ?? null;
  const disableGlobally = () =>
    void confirmDisableDependents(plugin).then((ok) => ok && setPluginEnabled(plugin.id, false));
  const disableProject = () =>
    void confirmDisableDependents(plugin).then((ok) => ok && setPluginProjectEnabled(plugin.id, false));
  const enableGlobally = () => void setPluginEnabled(plugin.id, true);
  const enableProject = () => void setPluginProjectEnabled(plugin.id, true);
  const enableOnlyProject = () => void setPluginProjectEnabled(plugin.id, true, true);

  if (globalEnabled && override === null) {
    return [
      { label: "Disable Globally", run: disableGlobally },
      { label: "Disable for This Project", run: disableProject },
      { kind: "separator" },
      { label: "Enable Only for This Project", run: enableOnlyProject },
    ];
  }
  if (globalEnabled && override === false) {
    return [
      { label: "Enable for This Project", run: enableProject },
      { label: "Disable Globally", run: disableGlobally },
    ];
  }
  if (!globalEnabled && override === true) {
    return [
      { label: "Disable for This Project", run: disableProject },
      { label: "Enable Globally", run: enableGlobally },
    ];
  }
  return [
    { label: "Enable Globally", run: enableGlobally },
    { label: "Enable for This Project", run: enableProject },
  ];
}

type DetailTab = "overview" | "whatsNew" | "reviews";

function DetailTabs({
  notes,
  overview,
  reviewed,
  initialTab = "overview",
}: {
  notes: string | null;
  overview: ReactNode;
  /** The marketplace plugin whose reviews to offer, and its installed version. */
  reviewed?: { id: string; version: string | null };
  initialTab?: DetailTab;
}) {
  const [tab, setTab] = useState<DetailTab>(initialTab);
  const reviews = useAccountAvailable() ? reviewed : undefined;
  return (
    <>
      <Tabs
        variant="compact"
        className={styles.detailTabs}
        aria-label="Plugin details"
        activeId={tab}
        onSelect={(id) => setTab(id as typeof tab)}
        items={[
          { id: "overview", label: "Overview" },
          { id: "whatsNew", label: "What's New" },
          ...(reviews ? [{ id: "reviews", label: "Reviews" }] : []),
        ]}
      />
      {tab === "overview" ? (
        overview
      ) : tab === "reviews" && reviews ? (
        <Reviews key={reviews.id} plugin={reviews.id} version={reviews.version} />
      ) : notes?.trim() ? (
        <PluginMarkdown text={notes} className={styles.notes} />
      ) : (
        <p className={styles.muted}>
          <T>This version has no release notes.</T>
        </p>
      )}
    </>
  );
}

/** Contribution points of a plugin, in the order they were committed. */
function pointsOf(plugin: PluginInfo): string[] {
  return [...new Set(plugin.contributions.map((c) => c.point))];
}

function PointSection({ plugin, point }: { plugin: PluginInfo; point: string }) {
  const ui = usePlugins((s) => s.ui);
  const Details = uiPoint(point)?.Details;
  const catalogs = usePluginCatalogs((s) => s.catalogs);
  const t = usePluginT(plugin.id);
  const items = itemsOf(localizeContributions(ui, catalogs), point, plugin.id);
  return (
    <Section title={pointTitle(point)}>
      {Details && items.length > 0 ? (
        <Details plugin={plugin} items={items as never} />
      ) : (
        <ul className={styles.items}>
          {plugin.contributions
            .filter((c) => c.point === point)
            .map((c, i) => (
              <li key={`${c.label}-${i}`} className={styles.item}>
                <span className={styles.itemMain}>{t(c.label)}</span>
              </li>
            ))}
        </ul>
      )}
    </Section>
  );
}

function CapabilityRow({ cap, children, program }: { cap: CapabilityInfo; children?: ReactNode; program?: ReactNode }) {
  return (
    <li className={styles.capabilityItem}>
      <div className={styles.capabilityHeader}>
        {children}
        <span className={styles.mono}>{cap.id}</span>
        <RiskBadge risk={cap.risk} />
      </div>
      <p className={styles.capabilityDescription}>{capabilityDescription(cap)}</p>
      <CapabilityApiText cap={cap} />
      <CapabilityReason cap={cap} />
      {program}
    </li>
  );
}

function ProgramPermission({ plugin, cap, disabled }: { plugin: PluginInfo; cap: CapabilityInfo; disabled: boolean }) {
  const project = useProject((s) => s.project);
  const [scope, setScope] = useState<"global" | "project">("global");
  const program = cap.id.slice("process:".length);
  const [inspection, setInspection] = useState<PluginProgram | Error | null>(null);
  const file = cap.granted && !(inspection instanceof Error) ? inspection : null;
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  useEffect(() => {
    if (!cap.granted || working) return;
    let live = true;
    void pluginsBackend()
      .program(plugin.id, program, scope)
      .then((result) => {
        if (live) setInspection(result);
      })
      .catch((e: unknown) => {
        if (live) setInspection(e instanceof Error ? e : new Error(String(e)));
      });
    return () => {
      live = false;
    };
  }, [plugin, cap.granted, program, scope, working]);
  const choose = async (action: "choose" | "reset" | "reapprove") => {
    setError("");
    setWorking(true);
    try {
      if (action === "reapprove") {
        if (file?.kind !== "changed" || !(await confirmProgram(plugin.name, file.path))) return;
        await pluginsBackend().reapproveProgram(plugin.id, program, scope, file.revision);
      } else {
        const selected = action === "reset" ? null : await pluginsBackend().pickProgram();
        if (action === "choose" && !selected) return;
        if (!(await confirmProgram(plugin.name, selected))) return;
        await pluginsBackend().chooseProgram(plugin.id, cap.id, scope, selected);
      }
      await refreshPlugins();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(false);
    }
  };
  const path = file?.path;
  const message = error || (cap.granted && inspection instanceof Error && inspection.message);
  return (
    <div className={styles.programPermission}>
      {path &&
        file &&
        (file.kind === "ready" ? (
          <span className={clsx(styles.mono, styles.programPath)}>{path}</span>
        ) : (
          <span className={clsx(styles.error, styles.programPath)} role="alert">
            {file.kind === "changed" ? tx`${path} changed since you approved it.` : tx`${path} is unavailable.`}
          </span>
        ))}
      <Select<"global" | "project">
        aria-label={tx("Executable scope")}
        disabled={working}
        value={scope}
        onChange={(value) => {
          if (value === scope) return;
          setInspection(null);
          setError("");
          setScope(value);
        }}
        options={[
          { value: "global", label: tx("Global") },
          ...(project ? [{ value: "project" as const, label: tx("Project") }] : []),
        ]}
      />
      {file?.kind === "changed" && (
        <Button disabled={disabled || working} onClick={() => void choose("reapprove")}>
          {tx("Approve new file")}
        </Button>
      )}
      <Button disabled={disabled || working} onClick={() => void choose("choose")}>
        {tx("Choose executable…")}
      </Button>
      <Button disabled={disabled || working} onClick={() => void choose("reset")}>
        {tx("Reset executable")}
      </Button>
      {message && (
        <span role="alert" className={styles.error}>
          {message}
        </span>
      )}
    </div>
  );
}

function CapabilityList({ plugin, busy }: { plugin: PluginInfo; busy: boolean }) {
  const root = useProject((s) => s.project?.root);
  if (
    plugin.capabilities.length === 0 &&
    plugin.netHosts.length === 0 &&
    plugin.netSettings.length === 0 &&
    (plugin.sshHosts ?? []).length === 0
  ) {
    return (
      <div className={styles.muted}>
        <T>No special permissions.</T>
      </div>
    );
  }
  const confirmed = plugin.status !== "needsConsent";
  return (
    <ul className={styles.items} aria-label={tx("Permissions")}>
      {sortByRisk(plugin.capabilities).map((c) => (
        <CapabilityRow
          key={c.id}
          cap={c}
          program={
            c.id.startsWith("process:") ? (
              <ProgramPermission key={`${plugin.id}:${root}`} plugin={plugin} cap={c} disabled={busy || !confirmed} />
            ) : (
              c.id === "java.agent" && <JavaAgentDetail plugin={plugin} cap={c} disabled={busy || !confirmed} />
            )
          }
        >
          <Checkbox
            checked={c.granted}
            disabled={busy || !confirmed}
            onChange={(on) => void setPluginCapability(plugin.id, c.id, on)}
            aria-label={c.granted ? tx`Revoke ${c.id}` : tx`Allow ${c.id}`}
          />
        </CapabilityRow>
      ))}
      {plugin.netHosts.map((host) => (
        <NetHostRow key={host} plugin={plugin} host={host} disabled={busy || !confirmed} />
      ))}
      {plugin.netSettings.map((entry) => (
        <NetSettingRow
          key={`${entry.setting}:${entry.http}:${entry.host ?? entry.pending}`}
          plugin={plugin}
          entry={entry}
          disabled={busy || !confirmed}
        />
      ))}
      {(plugin.fsReadSettings ?? []).map((entry) => (
        <FsReadSettingRow key={entry.setting} plugin={plugin} entry={entry} disabled={busy || !confirmed} />
      ))}
      {(plugin.sshHosts ?? []).map((entry) => (
        <SshHostRow key={entry.id} plugin={plugin} entry={entry} disabled={busy || !confirmed} />
      ))}
    </ul>
  );
}

/** A folder a `fs.read:setting:<key>` grant approved in Settings, or the pending one to approve. */
function FsReadSettingRow({
  plugin,
  entry,
  disabled,
}: {
  plugin: PluginInfo;
  entry: PluginFsReadSetting;
  disabled: boolean;
}) {
  const label = `fs.read:setting:${entry.setting}`;
  const pending = entry.pending;
  return (
    <li className={styles.capabilityItem}>
      <div className={styles.capabilityHeader}>
        <span className={styles.mono}>{label}</span>
        <RiskBadge risk="high" />
      </div>
      {pending ? (
        <>
          <p className={styles.capabilityDescription}>
            {tx`The “${entry.setting}” setting now holds ${pending}. Approve it to let the plugin read files under this folder.`}
          </p>
          <div className={styles.programPermission}>
            <Button
              disabled={disabled}
              onClick={() => void approvePluginFsReadSetting(plugin.id, entry.setting, pending)}
            >
              {tx("Approve")}
            </Button>
          </div>
        </>
      ) : (
        entry.path && (
          <>
            <p className={styles.capabilityDescription}>
              {tx`The folder set in the “${entry.setting}” setting (${entry.path}). Remove it to leave it unapproved.`}
            </p>
            <div className={styles.programPermission}>
              <Button disabled={disabled} onClick={() => void forgetPluginFsReadSetting(plugin.id, entry.setting)}>
                {tx("Remove")}
              </Button>
            </div>
          </>
        )
      )}
    </li>
  );
}

/** A host a `net:setting:<key>` grant approved in Settings, or the pending one to approve. */
function NetSettingRow({
  plugin,
  entry,
  disabled,
}: {
  plugin: PluginInfo;
  entry: PluginNetSetting;
  disabled: boolean;
}) {
  const host = entry.host;
  const label = entry.http ? `net.http:setting:${entry.setting}` : `net:setting:${entry.setting}`;
  const pending = entry.pending;
  return (
    <li className={styles.capabilityItem}>
      <div className={styles.capabilityHeader}>
        <span className={styles.mono}>{label}</span>
        <RiskBadge risk="medium" />
      </div>
      {pending ? (
        <>
          <p className={styles.capabilityDescription}>
            {entry.http
              ? tx`The “${entry.setting}” setting now holds ${entry.pending}. Approving connects over unencrypted HTTP.`
              : tx`The “${entry.setting}” setting now holds ${entry.pending}. Approve it to let the plugin connect.`}
          </p>
          <div className={styles.programPermission}>
            <Button
              disabled={disabled}
              onClick={() => void approvePluginNetSetting(plugin.id, entry.setting, entry.http, pending)}
            >
              {tx("Approve")}
            </Button>
          </div>
        </>
      ) : (
        host && (
          <>
            <p className={styles.capabilityDescription}>
              <span className={styles.mono}>{host}</span>{" "}
              {tx`The host set in the “${entry.setting}” setting, on any port. Remove it to leave it unapproved.`}
            </p>
            <div className={styles.programPermission}>
              <Button
                disabled={disabled}
                onClick={() => void forgetPluginNetSetting(plugin.id, entry.setting, entry.http, host)}
              >
                {tx("Remove")}
              </Button>
            </div>
          </>
        )
      )}
    </li>
  );
}

/** The agent a `java.agent` grant loads: jar, args, and any contributed JVM options. */
function JavaAgentDetail({ plugin, cap, disabled }: { plugin: PluginInfo; cap: CapabilityInfo; disabled: boolean }) {
  const agent = plugin.javaAgent;
  if (!agent) return null;
  const approve = async () => {
    // Revoking and granting again recomputes the jar's hash in the host.
    if (await setPluginCapability(plugin.id, cap.id, false)) {
      await setPluginCapability(plugin.id, cap.id, true);
    }
  };
  const agentLabel = `${agent.fileName}${agent.args ? `=${agent.args}` : ""}`;
  const vmLabel = agent.vmOptions.length ? `${agent.vmOptions.join(" ")}${agent.jdk ? ` (${agent.jdk})` : ""}` : null;
  return (
    <div className={styles.programPermission}>
      <span className={clsx(styles.mono, styles.programPath)} aria-label={tx("Java agent")}>
        {agentLabel}
      </span>
      {vmLabel && (
        <span className={clsx(styles.mono, styles.programPath)} aria-label={tx("JVM options")}>
          {vmLabel}
        </span>
      )}
      {cap.granted && !agent.approved && (
        <div className={styles.error} role="alert">
          <p>
            <T>The agent jar changed since you approved it. Approve the new jar before the next launch.</T>
          </p>
          <Button size="small" variant="primary" disabled={disabled} onClick={() => void approve()}>
            <T>Approve new jar</T>
          </Button>
        </div>
      )}
    </div>
  );
}

/** A host the user allowed through `net:ask` ("always"); removing it asks again next time. */
function NetHostRow({ plugin, host, disabled }: { plugin: PluginInfo; host: string; disabled: boolean }) {
  return (
    <li className={styles.capabilityItem}>
      <div className={styles.capabilityHeader}>
        <span className={styles.mono}>{`net:${host}`}</span>
        <RiskBadge risk="medium" />
      </div>
      <p className={styles.capabilityDescription}>
        {tx("Allowed when the plugin asked at first use. Remove it to be asked again.")}
      </p>
      <div className={styles.programPermission}>
        <Button disabled={disabled} onClick={() => void revokePluginNetHost(plugin.id, host)}>
          {tx("Remove")}
        </Button>
      </div>
    </li>
  );
}

/** A saved SSH host the user allowed for this plugin; removing it asks again next time. */
function SshHostRow({
  plugin,
  entry,
  disabled,
}: {
  plugin: PluginInfo;
  entry: NonNullable<PluginInfo["sshHosts"]>[number];
  disabled: boolean;
}) {
  const title = entry.label && entry.label !== entry.name ? `${entry.name} (${entry.label})` : entry.name;
  return (
    <li className={styles.capabilityItem}>
      <div className={styles.capabilityHeader}>
        <span className={styles.mono}>{`ssh:${title}`}</span>
        <RiskBadge risk="high" />
      </div>
      <p className={styles.capabilityDescription}>
        {entry.missing
          ? tx("This SSH configuration was removed or changed in Settings. Remove this entry to revoke it.")
          : tx("Allowed when the plugin asked to use this SSH host. Remove it to be asked again.")}
      </p>
      <div className={styles.programPermission}>
        <Button disabled={disabled} onClick={() => void revokePluginSshHost(plugin.id, entry.id, title)}>
          {tx("Remove")}
        </Button>
      </div>
    </li>
  );
}

function HomepageLink({ value, children }: { value?: string | null; children: ReactNode }) {
  let isWebUrl = false;
  if (value) {
    try {
      const { protocol } = new URL(value);
      isWebUrl = value === value.trim() && (protocol === "http:" || protocol === "https:");
    } catch {
      // Malformed manifest values remain readable as plain text.
    }
  }
  if (!value || !isWebUrl) return children;
  return (
    <a
      href={value}
      className={styles.homepageLink}
      onClick={(event) => {
        event.preventDefault();
        void openExternalUrl(value);
      }}
    >
      {children}
    </a>
  );
}

function Homepage({ value }: { value: string }) {
  return (
    <dd className={clsx(styles.mono, styles.homepage)}>
      <HomepageLink value={value}>{value}</HomepageLink>
    </dd>
  );
}

function authorContacts(entries: readonly string[]) {
  const emails = new Set<string>();
  const authors = entries
    .map((author) =>
      author
        .replace(/(?:^|\s+|<)([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>?(?=\s|$)/g, (_, email: string) => {
          emails.add(email);
          return "";
        })
        .trim(),
    )
    .filter(Boolean);
  return { authors, emails };
}

function InstalledDetails({ plugin }: { plugin: PluginInfo }) {
  const locale = useI18n((s) => s.locale);
  const project = useProject((s) => s.project);
  const t = usePluginT(plugin.id);
  const busy = usePlugins((s) => !!s.busy[plugin.id]);
  const update = useMarketUpdate(plugin);
  const download = useDownload(plugin.id);
  const homepage = useHomepage(plugin);
  const market = usePlugins((s) => s.market);
  const reportTarget = useMemo(() => resolveReportTarget(plugin, market), [plugin, market]);
  const listed = usePlugins((s) => plugin.source === "installed" && !!s.market?.some((m) => m.id === plugin.id));
  const status = STATUS[plugin.status];
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const { authors, emails } = authorContacts(plugin.authors);
  const author = vendorOf(authors) || plugin.publisher;
  const projectOverride = plugin.projectOverride ?? null;
  const canScope = !!project && plugin.source !== "dev";
  const description =
    localizePluginText(null, plugin.descriptionLocales, locale) ?? (plugin.description ? t(plugin.description) : null);
  const notes =
    localizePluginText(null, plugin.changeNotesLocales, locale) ?? (plugin.changeNotes ? t(plugin.changeNotes) : null);
  const openScopeMenu = (e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    showContextMenu({ x: r.left, y: r.bottom + 2 }, scopeMenuItems(plugin));
  };
  const toggle = (
    <span className={styles.toggleGroup}>
      <Button
        variant={plugin.enabled ? "secondary" : "primary"}
        disabled={busy}
        onClick={() => void toggleEnabled(plugin)}
      >
        {plugin.enabled ? (plugin.status === "failed" ? "Restart" : "Disable") : "Enable"}
      </Button>
      {canScope && (
        <IconButton
          icon="chevron-down"
          title="Enable/disable scope"
          aria-label={tx`Scope options for ${plugin.name}`}
          disabled={busy}
          onClick={openScopeMenu}
        />
      )}
    </span>
  );

  const overview = (
    <>
      {plugin.error && (
        <div className={styles.error} role="alert">
          <div className={styles.errorText}>{plugin.error}</div>
          {reportTarget && plugin.lastFailure?.reportable && (
            <div className={styles.errorActions}>
              <Button
                size="small"
                onClick={() =>
                  openPluginIssueReport({
                    pluginId: plugin.id,
                    pluginName: plugin.name,
                    failure: plugin.lastFailure!,
                    target: reportTarget,
                  })
                }
              >
                <T>Report to Author…</T>
              </Button>
            </div>
          )}
        </div>
      )}
      {!!plugin.screenshots && (
        <Screenshots
          source={{ kind: "installed", id: plugin.id, version: plugin.version, count: plugin.screenshots }}
        />
      )}
      {description && <PluginMarkdown text={description} className={styles.description} />}

      <dl className={styles.facts}>
        <dt>
          <T>ID:</T>
        </dt>
        <dd className={styles.mono}>{plugin.id}</dd>
        <dt>
          <T>Location:</T>
        </dt>
        <dd className={styles.mono} title={plugin.path}>
          {plugin.path}
        </dd>
        <dt>
          <T>Code:</T>
        </dt>
        <dd>{plugin.hasCode ? tx("WebAssembly component (sandboxed)") : tx("None — contributions only")}</dd>
        {canScope && (
          <>
            <dt>
              <T>Scope:</T>
            </dt>
            <dd>
              {projectOverride === true
                ? tx("Enabled for this project (disabled globally)")
                : projectOverride === false
                  ? tx("Disabled for this project (enabled globally)")
                  : tx("Global")}
            </dd>
          </>
        )}
        {homepage && (
          <>
            <dt>
              <T>Homepage:</T>
            </dt>
            <Homepage value={homepage} />
          </>
        )}
        {emails.size > 0 && (
          <>
            <dt>
              <T>Mail:</T>
            </dt>
            <dd className={clsx(styles.homepage, styles.mono)}>{[...emails].join(", ")}</dd>
          </>
        )}
        {plugin.source === "installed" && (
          <>
            <dt>
              <T>Signed by:</T>
            </dt>
            <dd className={styles.mono}>{plugin.publisher || tx("Unsigned")}</dd>
          </>
        )}
      </dl>

      {plugin.status === "needsConsent" && (
        <div className={styles.consentNotice} role="note">
          <span>
            {plugin.source === "installed"
              ? tx("This version asks for new permissions. It stays off until you allow them.")
              : tx("Plugins from a project folder run only after you allow them.")}
          </span>
          <Button size="small" variant="primary" disabled={busy} onClick={() => void grantPlugin(plugin.id)}>
            <T>Review Permissions…</T>
          </Button>
        </div>
      )}

      {plugin.warnings.map((w) => (
        <div key={w} className={styles.muted}>
          {w}
        </div>
      ))}

      <Relations plugin={plugin} />

      <Section title={tx("Permissions")} anchor="permissions">
        <CapabilityList plugin={plugin} busy={busy} />
      </Section>

      {pointsOf(plugin).map((point) => (
        <PointSection key={point} plugin={plugin} point={point} />
      ))}

      {plugin.hasCode && plugin.stats.activations > 0 && (
        <Section title={tx("Statistics")}>
          <div className={styles.muted}>
            {tx`Activated ${plugin.stats.activations}× (last in ${(plugin.stats.activationMs ?? 0).toFixed(1)} ms), ${plugin.stats.calls} calls, ${plugin.stats.errors} errors, slowest ${(plugin.stats.maxCallMs ?? 0).toFixed(1)} ms`}
          </div>
          <div className={styles.muted}>
            {tx`Recent calls p95 ${(plugin.stats.p95CallMs ?? 0).toFixed(1)} ms; ${plugin.stats.crashes} crashes, ${plugin.stats.slowCalls} editor results too late, reclaimed ${plugin.stats.reclaims}× when idle`}
          </div>
        </Section>
      )}
    </>
  );

  return (
    <div className={styles.details} aria-label={tx`${plugin.name} details`}>
      <header className={styles.header}>
        <div className={clsx(styles.detailHeader, styles.installedHeader)}>
          <div className={styles.detailIdentity}>
            <PluginIcon id={plugin.id} icon={plugin.icon} name={plugin.name} detail />
            <div className={styles.detailSummary}>
              <h2 className={styles.title}>{plugin.name}</h2>
              <div className={styles.detailMetadata}>
                <span className={styles.version}>
                  <Icon name="tag" size={12} />
                  {plugin.version}
                </span>
                {author && (
                  <span className={styles.detailAuthor}>
                    <Icon name="review-default-avatar" size={12} />
                    <HomepageLink value={homepage}>{author}</HomepageLink>
                  </span>
                )}
              </div>
              <div className={styles.titleLine}>
                <Badge tone={status.tone}>{tx(status.label)}</Badge>
                {projectOverride === true && <Badge tone="accent">{tx("This project")}</Badge>}
                {projectOverride === false && <Badge tone="neutral">{tx("Disabled for project")}</Badge>}
                {plugin.source !== "installed" && (
                  <Badge tone="warning">
                    {plugin.source === "linked" ? tx("Linked plugin") : tx("Project plugin")}
                  </Badge>
                )}
              </div>
            </div>
          </div>
          <div className={styles.installedActions}>
            {plugin.source === "installed" &&
              (confirmUninstall ? (
                <>
                  <Button
                    variant="primary"
                    disabled={busy}
                    onClick={() => void uninstallPlugin(plugin.id)}
                    aria-label={tx`Confirm uninstall ${plugin.name}`}
                  >
                    <T>Uninstall</T>
                  </Button>
                  <Button variant="ghost" onClick={() => setConfirmUninstall(false)}>
                    <T>Cancel</T>
                  </Button>
                </>
              ) : (
                <Button disabled={busy} onClick={() => setConfirmUninstall(true)}>
                  <T>Uninstall…</T>
                </Button>
              ))}
            {toggle}
            <IconButton
              icon="refresh"
              title="Reload from disk"
              disabled={busy}
              onClick={() => void reloadPlugin(plugin.id)}
            />
          </div>
        </div>
        {(update || plugin.previousVersion || busy) && (
          <div className={styles.installedActions}>
            {update && <MarketAction entry={update} disabled={busy} />}
            {plugin.previousVersion && (
              <Button size="small" disabled={busy} onClick={() => void rollBackPlugin(plugin.id)}>
                {tx`Roll Back to ${plugin.previousVersion}`}
              </Button>
            )}
            {busy && <Spinner size={14} label={tx("Working")} />}
          </div>
        )}
      </header>
      {download && <DownloadProgress task={download} detail />}
      <DetailTabs
        notes={notes}
        overview={overview}
        reviewed={listed ? { id: plugin.id, version: plugin.version } : undefined}
      />
    </div>
  );
}

function CatalogDetails({ entry }: { entry: CatalogPlugin }) {
  const locale = useI18n((s) => s.locale);
  const description = localizePluginText(entry.description, entry.descriptionLocales, locale);
  const notes = localizePluginText(entry.changeNotes, entry.changeNotesLocales, locale);
  const contributes = entry.contributions.map((c) => `${pointTitle(c.point)}: ${c.count}`);
  const overview = (
    <>
      {entry.problem && (
        <div className={styles.error} role="alert">
          {entry.problem}
        </div>
      )}
      {description && <PluginMarkdown text={description} className={styles.description} />}
      <dl className={styles.facts}>
        <dt>
          <T>ID:</T>
        </dt>
        <dd className={styles.mono}>{entry.id}</dd>
        <dt>
          <T>Source</T>
        </dt>
        <dd className={styles.mono} title={entry.path}>
          {entry.path}
        </dd>
        <dt>
          <T>Code:</T>
        </dt>
        <dd>{entry.hasCode ? tx("WebAssembly component (sandboxed)") : tx("None — contributions only")}</dd>
        {entry.homepage && (
          <>
            <dt>
              <T>Homepage:</T>
            </dt>
            <Homepage value={entry.homepage} />
          </>
        )}
        {contributes.length > 0 && (
          <>
            <dt>
              <T>Contributes</T>
            </dt>
            <dd>{contributes.join(", ")}</dd>
          </>
        )}
      </dl>
      {entry.capabilities.length > 0 && (
        <Section title={tx("Permissions")}>
          <ul className={styles.items}>
            {sortByRisk(entry.capabilities).map((c) => (
              <CapabilityRow key={c.id} cap={c} />
            ))}
          </ul>
        </Section>
      )}
    </>
  );
  return (
    <div className={styles.details} aria-label={tx`${entry.name} details`}>
      <header className={styles.header}>
        <h2 className={styles.title}>{entry.name}</h2>
        {entry.authors.length > 0 && <div className={styles.authors}>{vendorOf(entry.authors)}</div>}
        <div className={styles.headerActions}>
          <CatalogButton entry={entry} />
          <span className={styles.version}>{entry.version}</span>
        </div>
      </header>
      <DetailTabs notes={notes} overview={overview} />
    </div>
  );
}

interface GearActions {
  /** Installing needs a trusted project's window (the host refuses it elsewhere). */
  canImport: boolean;
  install: (packageFile: boolean) => void;
  importIntellijFile: () => void;
  importInstalledIntellij: () => void;
  editRepository: () => void;
}

/** Asks for the marketplace index URL; an empty one restores the default. */
async function editMarketUrl() {
  const url = await promptInput({
    title: "Plugin Repository",
    label: "Marketplace index URL:",
    initial: usePlugins.getState().marketUrl ?? "",
    placeholder: "https://…/index.json or a folder path",
    okLabel: "Save",
    validate: () => null,
    hint: <T>Leave empty to use the default repository.</T>,
  });
  if (url !== null) await setMarketUrl(url);
}

function gearMenu(plugins: readonly PluginInfo[], updates: number, actions: GearActions): MenuItem[] {
  const installed = plugins.filter((p) => p.source === "installed");
  return [
    {
      label: updates > 0 ? tx`Update All Plugins (${updates})` : "Update All Plugins",
      disabled: updates === 0,
      run: () => void updateAllPlugins(),
    },
    { kind: "separator" },
    {
      label: "Install Plugin from Disk…",
      icon: "package",
      run: () => actions.install(false),
    },
    {
      label: "Install Plugin from Package File…",
      run: () => actions.install(true),
    },
    { label: "Plugin Repository…", run: actions.editRepository },
    ...(actions.canImport
      ? [
          { kind: "separator" as const },
          {
            label: "Import Theme from JetBrains IDE…",
            run: actions.importInstalledIntellij,
          },
          {
            label: "Import IntelliJ Theme from File…",
            run: actions.importIntellijFile,
          },
        ]
      : []),
    { kind: "separator" },
    {
      label: "Disable All Downloaded Plugins",
      disabled: !installed.some((p) => p.enabled),
      run: () => void setAllInstalledEnabled(false),
    },
    {
      label: "Enable All Downloaded Plugins",
      disabled: !installed.some((p) => !p.enabled),
      run: () => void setAllInstalledEnabled(true),
    },
    { kind: "separator" },
    {
      label: "Rescan Plugins",
      icon: "refresh",
      disabled: usePlugins.getState().marketRefreshing,
      run: () => void rescanPlugins(),
    },
  ];
}

const CATEGORIES = [
  "languages",
  "themes",
  "icon-themes",
  "linters",
  "vcs",
  "ai",
  "frameworks",
  "tools",
  "other",
] as const;
type Category = (typeof CATEGORIES)[number];

function categoryLabel(c: Category): string {
  switch (c) {
    case "languages":
      return tx("Languages");
    case "themes":
      return tx("Themes");
    case "icon-themes":
      return tx("Icon Themes");
    case "linters":
      return tx("Linters & Formatters");
    case "vcs":
      return tx("Version Control");
    case "ai":
      return tx("AI");
    case "frameworks":
      return tx("Frameworks");
    case "tools":
      return tx("Tools");
    case "other":
      return tx("Other");
  }
}

/** A marketplace plugin's categories this IDE knows; `other` without any. */
function categoriesOf(m: MarketPlugin): Category[] {
  const known = CATEGORIES.filter((c) => m.categories?.includes(c));
  return known.length > 0 ? known : ["other"];
}

/** Filters the marketplace by category; lists the categories that have plugins. */
function CategoryFilter({
  market,
  value,
  onChange,
}: {
  market: readonly MarketPlugin[];
  value: Category | "all";
  onChange: (value: Category | "all") => void;
}) {
  const counts = new Map<Category, number>();
  for (const m of market) for (const c of categoriesOf(m)) counts.set(c, (counts.get(c) ?? 0) + 1);
  const options = [
    {
      value: "all" as const,
      label: tx("All Categories"),
      detail: String(market.length),
    },
    ...CATEGORIES.filter((c) => counts.has(c)).map((c) => ({
      value: c,
      label: categoryLabel(c),
      detail: String(counts.get(c)),
    })),
  ];
  return (
    <Select
      aria-label={tx("Category")}
      className={styles.categorySelect}
      value={value}
      options={options}
      onChange={onChange}
    />
  );
}

const MINUTE = 60_000;

/** Behind the gear: reading the marketplace again, and when it was last read. */
function ListStatus({ checked }: { checked: boolean }) {
  // The first time it is opened, the list is still to come.
  const refreshing = usePlugins((s) => s.marketRefreshing || (s.market === null && s.marketError === null));
  const readAt = usePlugins((s) => s.marketReadAt);
  const error = usePlugins((s) => s.marketError);
  // The reason, without the address it starts with; the tooltip has both.
  const reason = usePlugins((s) => s.marketError?.replace(`${s.marketUrl}: `, "") ?? "");
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const timer = setInterval(tick, MINUTE);
    return () => clearInterval(timer);
  }, []);
  const failed = !refreshing && error !== null;
  const fresh = !refreshing && !failed && readAt !== null && Date.now() - readAt < MINUTE;
  const time = readAt === null ? null : formatTimestamp(readAt);
  const text = refreshing
    ? tx("Updating…")
    : failed
      ? tx`Update failed: ${reason}`
      : time && (checked ? `${tx("Last checked")} ${time}` : tx`Last updated: ${time}`);
  return (
    <div className={styles.listStatus}>
      <IconButton icon="refresh" title="Rescan Plugins" busy={refreshing} onClick={() => void rescanPlugins()} />
      {fresh && <Icon name="check" size={14} className={styles.listFresh} />}
      <span
        className={clsx(styles.listStatusText, failed && styles.errorText)}
        role="status"
        // The outcome of a rescan is read out, its growing age isn't.
        aria-live={refreshing || failed || fresh ? "polite" : "off"}
        title={(failed ? error : text) ?? undefined}
      >
        {text}
      </span>
    </div>
  );
}

const publisherOf = (m: MarketPlugin) => m.publisherName || m.publisher;

/** The task showing how far the download of marketplace plugin `id` is, while it runs. */
function useDownload(id: string): BackgroundTask | undefined {
  return useTasks((s) => s.tasks.find((t) => t.id === downloadTaskId(id) && !t.done));
}

function DownloadProgress({ task, detail }: { task: BackgroundTask; detail?: boolean }) {
  return (
    <span className={clsx(styles.download, detail && styles.detailDownload)}>
      <ProgressBar value={task.fraction} aria-label={task.title} />
      <span className={styles.downloadText}>{task.message}</span>
    </span>
  );
}

/** The second line of a plugin's row; how far its download is, while it runs. */
function RowMeta({ id, children }: { id: string; children: ReactNode }) {
  const download = useDownload(id);
  return download ? <DownloadProgress task={download} /> : <span className={styles.rowMeta}>{children}</span>;
}

/** Install / Update in a row or the details, Cancel while it downloads; what is installed otherwise. */
function MarketAction({
  entry,
  compact,
  selected,
  disabled,
  onInstalled,
}: {
  entry: MarketPlugin;
  compact?: boolean;
  selected?: boolean;
  disabled?: boolean;
  onInstalled?: (id: string) => void;
}) {
  const downloading = usePlugins((s) => !!s.downloading[entry.id]);
  const download = useDownload(entry.id);
  const update = isUpdate(entry);
  if (download) {
    return (
      <Button
        size={compact ? "small" : "normal"}
        disabled={!canCancel(download)}
        aria-label={compact ? tx`Cancel ${download.title}` : undefined}
        onClick={(e) => {
          e.stopPropagation();
          // It takes the place of Install: the second click of a double click is not meant for it.
          if (e.detail < 2) cancelTask(download.id);
        }}
      >
        <T>Cancel</T>
      </Button>
    );
  }
  if (!entry.compatible) {
    return compact ? <Badge tone="warning">{tx("Incompatible")}</Badge> : null;
  }
  if (entry.installed && !update) {
    return compact ? <span className={styles.installedTag}>{tx("Installed")}</span> : null;
  }
  const label = update ? (compact ? tx("Update") : tx`Update to ${entry.version}`) : tx("Install");
  return (
    <Button
      size={compact ? "small" : "normal"}
      variant={update || !compact || selected ? "primary" : "secondary"}
      className={selected && !update ? styles.selectedInstall : undefined}
      disabled={downloading || disabled}
      aria-label={compact ? installActionLabel(entry.name, update) : undefined}
      onClick={(e) => {
        e.stopPropagation();
        void installFromMarket(entry.id).then((id) => id && onInstalled?.(id));
      }}
    >
      {label}
    </Button>
  );
}

function MarketRow({ entry, selected, onSelect }: { entry: MarketPlugin; selected: boolean; onSelect: () => void }) {
  return (
    <li className={clsx(styles.row, selected && styles.rowSelected)}>
      <button
        type="button"
        className={styles.rowMain}
        aria-current={selected || undefined}
        onClick={onSelect}
        title={entry.description || entry.name}
      >
        <PluginIcon id={entry.id} icon={entry.icon} name={entry.name} />
        <span className={styles.rowText}>
          <span className={styles.rowTitle}>
            <span className={styles.rowName}>{entry.name}</span>
          </span>
          <RowMeta id={entry.id}>
            {entry.downloads != null && (
              <span className={styles.downloads} title={tx`${entry.downloads} downloads`}>
                <Icon name="download" size={12} />
                {formatDownloads(entry.downloads)}
              </span>
            )}
            {entry.rating && <RatingLabel rating={entry.rating} />}
            <span className={styles.rowVendor}>{publisherOf(entry)}</span>
          </RowMeta>
        </span>
      </button>
      <MarketAction entry={entry} compact selected={selected} />
    </li>
  );
}

function MarketGroup({
  title,
  entries,
  selectedId,
  onSelect,
  idPrefix,
  collapsed,
  onToggle,
}: {
  title: string;
  entries: readonly MarketPlugin[];
  selectedId: string | undefined;
  onSelect: (id: string) => void;
  idPrefix: string;
  collapsed: boolean;
  onToggle: () => void;
}) {
  if (entries.length === 0) return null;
  return (
    <>
      <ListHeader title={title} count={entries.length} collapsed={collapsed} onToggle={onToggle} />
      {!collapsed &&
        entries.map((m) => (
          <MarketRow
            key={`${idPrefix}:${m.id}`}
            entry={m}
            selected={m.id === selectedId}
            onSelect={() => onSelect(m.id)}
          />
        ))}
    </>
  );
}

function MarketDetails({
  entry,
  showReviews,
  suggestedBy,
  onInstalled,
}: {
  entry: MarketPlugin;
  /** Open with the Reviews tab. */
  showReviews: boolean;
  suggestedBy: string | undefined;
  onInstalled: (id: string) => void;
}) {
  const locale = useI18n((s) => s.locale);
  const download = useDownload(entry.id);
  const description = localizePluginText(entry.description, entry.descriptionLocales, locale);
  const notes = localizePluginText(entry.notes, entry.notesLocales, locale);
  const { authors, emails } = authorContacts(entry.authors ?? []);
  const overview = (
    <>
      {entry.screenshots && (
        <Screenshots
          source={{
            kind: "market",
            id: entry.id,
            hash: entry.screenshots.sha256,
            count: entry.screenshots.images.length,
          }}
        />
      )}
      {description && <PluginMarkdown text={description} className={styles.description} />}
      <dl className={styles.facts}>
        <dt>
          <T>ID:</T>
        </dt>
        <dd className={styles.mono}>{entry.id}</dd>
        {entry.homepage && (
          <>
            <dt>
              <T>Homepage:</T>
            </dt>
            <Homepage value={entry.homepage} />
          </>
        )}
        {emails.size > 0 && (
          <>
            <dt>
              <T>Mail:</T>
            </dt>
            <dd className={clsx(styles.homepage, styles.mono)}>{[...emails].join(", ")}</dd>
          </>
        )}
        <dt>
          <T>Signed by:</T>
        </dt>
        <dd className={styles.mono}>{publisherOf(entry)}</dd>
        {entry.installed && (
          <>
            <dt>
              <T>Installed</T>
            </dt>
            <dd>{entry.installed}</dd>
          </>
        )}
      </dl>
      {(entry.capabilities?.length ?? 0) > 0 && (
        <Section title={tx("Permissions")}>
          <ul className={styles.items}>
            {(entry.capabilities ?? []).map((c) => (
              <li key={c} className={clsx(styles.item, styles.mono)}>
                {c}
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
  return (
    <div className={styles.details} aria-label={tx`${entry.name} details`}>
      <header className={styles.detailHeader}>
        <div className={styles.detailIdentity}>
          <PluginIcon id={entry.id} icon={entry.icon} name={entry.name} detail />
          <div className={styles.detailSummary}>
            <h2 className={styles.title}>{entry.name}</h2>
            <div className={styles.detailMetadata}>
              {entry.downloads != null && (
                <span className={styles.downloads} title={tx`${entry.downloads} downloads`}>
                  <Icon name="download" size={12} />
                  {formatDownloads(entry.downloads)}
                </span>
              )}
              {entry.rating && <RatingLabel rating={entry.rating} />}
              <span className={styles.version}>
                <Icon name="tag" size={12} />
                {entry.version}
              </span>
              <span className={styles.detailAuthor}>
                <Icon name="review-default-avatar" size={12} />
                <HomepageLink value={entry.homepage}>{vendorOf(authors) || publisherOf(entry)}</HomepageLink>
              </span>
            </div>
            <div className={styles.titleLine}>
              {categoriesOf(entry).map((category) => (
                <Badge key={category}>{categoryLabel(category)}</Badge>
              ))}
            </div>
          </div>
        </div>
        <MarketAction entry={entry} onInstalled={onInstalled} />
      </header>
      {download && <DownloadProgress task={download} detail />}
      {!entry.compatible && (
        <p className={clsx(styles.notice, styles.detailsNotice)} role="note">
          <Icon name="info" size={14} />
          <span>{tx`Needs plugin API ${entry.engine}. Update OpenIDEA to install it.`}</span>
        </p>
      )}
      {suggestedBy && (
        <p className={clsx(styles.notice, styles.suggestNotice, styles.detailsNotice)} role="note">
          <Icon name="info" size={14} />
          <span>{tx`Suggested because this project has ${suggestedBy}.`}</span>
        </p>
      )}
      <DetailTabs
        notes={notes}
        overview={overview}
        reviewed={{ id: entry.id, version: entry.installed ?? null }}
        initialTab={showReviews ? "reviews" : undefined}
      />
    </div>
  );
}

/** Each marketplace plugin the open project has a suggestion for (id → path or `*.ext`). */
function useSuggestions(market: readonly MarketPlugin[] | null): Map<string, string> {
  const root = useProject((s) => s.project?.root);
  const [present, setPresent] = useState<ReadonlySet<string>>(new Set());
  const paths = useMemo(() => suggestionPaths(market ?? []), [market]);
  useEffect(() => {
    let live = true;
    if (!root || paths.length === 0) {
      setPresent(new Set());
      return;
    }
    const check = () =>
      void projectHas(paths).then((found) => {
        if (live) setPresent(found);
      });
    check();
    // Extension patterns read the index, which may still be scanning.
    const stop = onIndexListChanged(check);
    return () => {
      live = false;
      stop();
    };
  }, [root, paths]);
  return useMemo(() => suggestedFor(market ?? [], present), [market, present]);
}

/**
 * Marketplace / Installed tabs in the page header; each lists its plugins in foldable groups.
 * `initialTab` picks the one shown first (the marketplace by default).
 */
export function PluginsPage({ initialTab = "marketplace" }: { initialTab?: Tab } = {}) {
  const tx = useTx();
  const { plugins, loaded, loading, error, installing, catalog, catalogError, market, marketUrl, marketError } =
    usePlugins();
  const downloading = usePlugins((s) => Object.keys(s.downloading).length > 0);
  const [tab, setTab] = useState<Tab>(initialTab);
  const [collapsed, toggleGroup] = useCollapsed();
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedCatalogId, setSelectedCatalogId] = useState<string | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const marketList = useRef<HTMLUListElement>(null);
  const [stacked, setStacked] = useState(false);

  useLayoutEffect(() => {
    const page = pageRef.current;
    if (!page) return;
    const measure = () => setStacked(page.clientWidth < 600);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(page);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    void refreshPlugins();
    void refreshCatalog();
    void refreshMarket(false);
  }, []);
  const [selectedMarketId, setSelectedMarketId] = useState<string | null>(null);
  const [marketSort, setMarketSort] = useState<MarketSort>("relevance");
  const [category, setCategory] = useState<Category | "all">("all");
  // Opened as `plugins#themes` (Appearance › Get more themes): browse the marketplace's themes.
  const { focus, consume } = useSettingsPageFocus();
  useEffect(() => {
    if (focus !== "themes") return;
    setTab("marketplace");
    setCategory("themes");
    consume();
  }, [focus, consume]);
  // `plugins#reviews:<id>`, from a notification about a review.
  const [reviewsOf, setReviewsOf] = useState<string | null>(null);
  useEffect(() => {
    if (!focus?.startsWith(REVIEWS_FOCUS)) return;
    const id = focus.slice(REVIEWS_FOCUS.length);
    consume();
    setTab("marketplace");
    setQuery("");
    setCategory("all");
    setSelectedCatalogId(null);
    setSelectedMarketId(id);
    setReviewsOf(id);
  }, [focus, consume]);
  const marketShown = useMemo(
    () =>
      (market ?? []).filter((m) => {
        const q = query.trim().toLowerCase();
        if (category !== "all" && !categoriesOf(m).includes(category)) return false;
        return !q || matches([m.name, m.id, m.description, m.publisher, ...(m.authors ?? [])], q);
      }),
    [market, query, category],
  );
  const suggestions = useSuggestions(market);
  // Check the entire index so filtering never changes the selected order.
  const canSort = (key: MarketSort) =>
    key === "rating" || key === "updatedAt" || key === "publishedAt"
      ? !!market?.some((entry) => entry[key] != null)
      : true;
  const sort = canSort(marketSort) ? marketSort : "relevance";
  const browsing = !query.trim() && category === "all";
  const groups = useMemo(
    () => groupMarket(marketShown, query, browsing, suggestions, sort),
    [marketShown, query, browsing, suggestions, sort],
  );
  const marketOrder = [...groups.suggested, ...groups.featured, ...groups.community];

  const shown = useMemo(() => filterPlugins(plugins, query), [plugins, query]);
  const downloaded = shown.filter((p) => p.source === "installed");
  const dev = shown.filter((p) => p.source === "dev");
  const linked = shown.filter((p) => p.source === "linked");
  const selected = shown.find((p) => p.id === selectedId) ?? shown[0] ?? null;

  // `settings.open-permissions`: select the plugin, then bring its Permissions into view.
  const [revealPermissionsOf, setRevealPermissionsOf] = useState<string | null>(null);
  useEffect(() => {
    if (!focus?.startsWith(PERMISSIONS_FOCUS)) return;
    const id = focus.slice(PERMISSIONS_FOCUS.length);
    consume();
    setTab("installed");
    setQuery("");
    setSelectedId(id);
    setRevealPermissionsOf(id);
  }, [focus, consume]);
  useEffect(() => {
    if (!revealPermissionsOf || selected?.id !== revealPermissionsOf) return;
    const section = pageRef.current?.querySelector('[data-anchor="permissions"]');
    if (!section) return;
    section.scrollIntoView({ block: "start" });
    setRevealPermissionsOf(null);
  }, [revealPermissionsOf, selected?.id]);

  // Local packages have no categories: shown only without a category filter.
  const catalogShown = useMemo(
    () => (category === "all" ? filterCatalog(catalog ?? [], query) : []),
    [catalog, query, category],
  );
  // The clicked plugin; else the first one listed, so the details are never empty.
  const pickedCatalog = catalogShown.find((c) => c.id === selectedCatalogId) ?? null;
  const selectedMarket = pickedCatalog
    ? null
    : (marketShown.find((m) => m.id === selectedMarketId) ?? marketOrder[0] ?? null);
  const selectedEntry = selectedMarket ? null : (pickedCatalog ?? catalogShown[0] ?? null);
  const updates = (market ?? []).filter(isUpdate).length;
  const selectMarket = (id: string) => {
    setSelectedCatalogId(null);
    setSelectedMarketId(id);
  };
  /** An installed group: its header folds it. */
  const installedGroup = (key: string, title: string, list: readonly PluginInfo[]) =>
    list.length > 0 && (
      <>
        <ListHeader
          title={title}
          count={list.length}
          collapsed={collapsed.has(key)}
          onToggle={() => toggleGroup(key)}
        />
        {!collapsed.has(key) &&
          list.map((p) => (
            <InstalledRow key={p.id} plugin={p} selected={p.id === selected?.id} onSelect={() => setSelectedId(p.id)} />
          ))}
      </>
    );

  const showInstalled = (id: string | null) => {
    if (!id) return;
    setTab("installed");
    setSelectedId(id);
  };

  const openSort = (e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const choice = (key: MarketSort, label: string): MenuItem => ({
      label,
      checked: sort === key,
      disabled: !canSort(key),
      run: () => {
        setMarketSort(key);
        if (collapsed.has("community")) toggleGroup("community");
        if (marketList.current) marketList.current.scrollTop = 0;
      },
    });
    showContextMenu({ x: r.left, y: r.bottom + 2 }, [
      { kind: "header", label: "Sort By" },
      choice("relevance", tx("Relevance")),
      choice("downloads", tx("Downloads")),
      choice("name", tx("Name")),
      choice("rating", tx("Rating")),
      choice("updatedAt", tx("Updated")),
      choice("publishedAt", tx("Newly Published")),
    ]);
  };

  const openGear = (e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    showContextMenu(
      { x: r.left, y: r.bottom + 2 },
      gearMenu(plugins, updates, {
        canImport: useProject.getState().project?.trusted === true,
        install: (packageFile) => void installFromDisk(undefined, packageFile).then(showInstalled),
        importIntellijFile: () => void importIntellijTheme().then(showInstalled),
        importInstalledIntellij: () => showInstalledIntellijThemes(showInstalled),
        editRepository: () => void editMarketUrl(),
      }),
    );
  };

  const headerSlot = useSettingsHeaderSlot();
  const header = (
    <div className={styles.topBar}>
      <Tabs
        variant="compact"
        className={styles.sourceTabs}
        aria-label="Plugin sources"
        activeId={tab}
        onSelect={(id) => setTab(id as Tab)}
        items={[
          { id: "marketplace", label: "Marketplace" },
          {
            id: "installed",
            label: "Installed",
            trailing: updates > 0 ? <span className={styles.tabCount}>{updates}</span> : undefined,
          },
        ]}
      />
      <IconButton icon="settings" title="Manage Plugins" aria-haspopup="menu" onClick={openGear} />
      {(marketUrl || marketError) && <ListStatus checked={tab === "installed"} />}
      {/* Last, so that nothing moves when it comes and goes. A rescan shows in its own button. */}
      {((loading && !loaded) || installing || downloading) && (
        <Spinner size={14} label={installing || downloading ? tx("Installing plugin") : tx("Loading plugins")} />
      )}
    </div>
  );

  return (
    <div ref={pageRef} className={styles.page}>
      {headerSlot && !stacked ? createPortal(header, headerSlot) : header}

      {error && (
        <div className={styles.error} role="alert">
          {error}
        </div>
      )}

      <SplitGroup
        id="plugin-panes"
        className={styles.body}
        orientation={stacked ? "vertical" : "horizontal"}
        storageKey={`openidea.settings.plugins.layout.${stacked ? "stacked" : "sideBySide"}`}
      >
        <SplitPanel id="plugin-list" defaultSize="45%" minSize={stacked ? "28%" : "240px"}>
          <div className={styles.searchRow}>
            <SearchField
              className={styles.searchField}
              value={query}
              onChange={setQuery}
              placeholder={tab === "installed" ? "Search installed plugins" : "Search plugins"}
              aria-label="Filter plugins"
            />
            {tab === "marketplace" && (market?.length ?? 0) > 0 && (
              <div className={styles.marketFilters}>
                <CategoryFilter market={market ?? []} value={category} onChange={setCategory} />
                <IconButton
                  icon="sort"
                  title="Sort By"
                  aria-haspopup="menu"
                  tone={sort === "relevance" ? "default" : "accent"}
                  onClick={openSort}
                />
              </div>
            )}
          </div>
          {tab === "installed" ? (
            <ul className={styles.list} aria-label={tx("Installed plugins")}>
              {installedGroup("installed", tx("Installed"), downloaded)}
              {installedGroup("linked", tx("Linked for development"), linked)}
              {installedGroup("dev", tx("Project (.openidea/plugins)"), dev)}
              {loaded && shown.length === 0 && (
                <li className={styles.listEmpty}>
                  {plugins.length === 0 ? tx("No plugins installed.") : tx("No plugins match.")}
                </li>
              )}
            </ul>
          ) : (
            <ul ref={marketList} className={styles.list} aria-label={tx("Available plugins")}>
              <MarketGroup
                idPrefix="suggested"
                collapsed={collapsed.has("suggested")}
                onToggle={() => toggleGroup("suggested")}
                title={tx("Suggested for This Project")}
                entries={groups.suggested}
                selectedId={selectedMarket?.id}
                onSelect={selectMarket}
              />
              <MarketGroup
                idPrefix="featured"
                collapsed={collapsed.has("featured")}
                onToggle={() => toggleGroup("featured")}
                title={tx("Featured")}
                entries={groups.featured}
                selectedId={selectedMarket?.id}
                onSelect={selectMarket}
              />
              <MarketGroup
                idPrefix="community"
                collapsed={collapsed.has("community")}
                onToggle={() => toggleGroup("community")}
                title={browsing ? tx("All Plugins") : tx("Marketplace")}
                entries={groups.community}
                selectedId={selectedMarket?.id}
                onSelect={selectMarket}
              />
              {catalogShown.length > 0 && (
                <ListHeader
                  title={tx("Local")}
                  count={catalogShown.length}
                  collapsed={collapsed.has("local")}
                  onToggle={() => toggleGroup("local")}
                />
              )}
              {!collapsed.has("local") &&
                catalogShown.map((c) => (
                  <CatalogRow
                    key={c.id}
                    entry={c}
                    selected={c.id === selectedEntry?.id}
                    onSelect={() => {
                      setSelectedMarketId(null);
                      setSelectedCatalogId(c.id);
                    }}
                  />
                ))}
              {catalog && category === "all" && catalogShown.length === 0 && (
                <li className={styles.listEmpty}>
                  {catalog.length === 0 ? tx("No local plugin packages.") : tx("No plugins match.")}
                </li>
              )}
              {catalogError && <li className={clsx(styles.listEmpty, styles.errorText)}>{catalogError}</li>}
            </ul>
          )}
        </SplitPanel>
        <SplitHandle aria-label={tx("Resize plugin panes")} />
        <SplitPanel id="plugin-details" defaultSize="55%" minSize={stacked ? "35%" : "320px"}>
          {tab === "installed" ? (
            selected ? (
              <InstalledDetails key={selected.id} plugin={selected} />
            ) : (
              <EmptyState className={styles.detailsEmpty} title={loaded ? "No plugin selected" : "Loading…"}>
                <T>Plugins are folders with a</T> <code>plugin.toml</code>
                <T>. Use the gear menu to install one from disk, or put dev plugins in</T>{" "}
                <code>.openidea/plugins/</code> <T>inside your project.</T>
              </EmptyState>
            )
          ) : selectedMarket ? (
            <MarketDetails
              key={`market:${selectedMarket.id}${selectedMarket.id === reviewsOf ? "#reviews" : ""}`}
              entry={selectedMarket}
              showReviews={selectedMarket.id === reviewsOf}
              suggestedBy={suggestions.get(selectedMarket.id)}
              onInstalled={(id) => {
                setTab("installed");
                setSelectedId(id);
              }}
            />
          ) : selectedEntry ? (
            <CatalogDetails key={selectedEntry.id} entry={selectedEntry} />
          ) : marketUrl ? (
            <EmptyState className={styles.detailsEmpty} title="No plugin selected" />
          ) : (
            <EmptyState className={styles.detailsEmpty} title={NO_REPOSITORY}>
              <T>Install a plugin folder with</T> <code>plugin.toml</code>{" "}
              <T>via the gear menu › Install Plugin from Disk….</T>
            </EmptyState>
          )}
        </SplitPanel>
      </SplitGroup>
    </div>
  );
}
