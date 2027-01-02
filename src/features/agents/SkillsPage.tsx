/**
 * Settings › Agents › Skills: JetBrains Master-Detail view of discovered SKILL.md
 * folders across workspace, user, agent plugins, and CLI agent folders, honoring
 * the Settings dialog's native Global / This project ScopeSwitch.
 */
import clsx from "clsx";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { AgentSkillMode, AgentSkillState, McpScope } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { revealInFileManager, revealInFileManagerLabel } from "@/platform/fileManager";
import { formatMessage, useTx } from "@/platform/i18n";
import { isTauri, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { Button, EmptyState, Icon, IconButton, SearchField, Select, T, copyText } from "@/ui";
import { useAgentErrorText } from "./agentErrorText";
import {
  AgentMasterDetailShell,
  MasterGroup,
  MasterRow,
  masterStyles,
  openAgentSettingsFile,
  useSettingsMcpScope,
} from "./AgentMasterDetail";
import { InstallSkillDialog } from "./InstallSkillDialog";
import { AGENT_PLUGINS_PAGE, providerIcon } from "./model";
import {
  SKILL_SOURCE_GROUPS,
  defaultSkillsBackend,
  isDiscoveredSource,
  skillMarkdownPath,
  useSkillsCatalog,
  type SkillsBackend,
} from "./skillsModel";
import styles from "./SkillsPage.module.css";

export { defaultSkillsBackend, type SkillsBackend };

type SourceFilter = "all" | "workspace" | "user" | "plugin" | "cli";
type SkillSource = keyof typeof SKILL_SOURCE_GROUPS;

const MODE_OPTIONS: ReadonlyArray<{ value: AgentSkillMode; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "slashOnly", label: "Slash only" },
  { value: "off", label: "Off" },
];

function groupsForFilter(filter: SourceFilter): readonly SkillSource[] {
  const order = Object.keys(SKILL_SOURCE_GROUPS) as SkillSource[];
  if (filter === "all") return order;
  if (filter === "workspace") return order.filter((s) => s === "workspace" || s.endsWith("Workspace"));
  if (filter === "user") return order.filter((s) => s === "user" || s.endsWith("User"));
  if (filter === "plugin") return ["plugin"];
  return order.filter(isDiscoveredSource);
}

function skillKey(state: AgentSkillState): string {
  return `${state.skill.source}:${state.skill.name}`;
}

function modeLabel(mode: AgentSkillMode, tx: (s: string) => string): string {
  return tx(MODE_OPTIONS.find((o) => o.value === mode)?.label ?? mode);
}

export function SkillsPage({ backend = defaultSkillsBackend }: { backend?: SkillsBackend }) {
  const tx = useTx();
  const errorText = useAgentErrorText();
  const hasTrustedProject = useProject((s) => !!s.project?.root && !!s.project?.trusted);
  const settingsScope = useSettingsMcpScope();

  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [skills, setSkills] = useState<AgentSkillState[]>(() =>
    backend === defaultSkillsBackend && useSkillsCatalog.getState().loaded ? useSkillsCatalog.getState().skills : [],
  );
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [installOpen, setInstallOpen] = useState(false);

  const syncCatalog = useCallback(
    (next: AgentSkillState[]) => {
      setSkills(next);
      if (backend === defaultSkillsBackend) {
        useSkillsCatalog.setState({ skills: next, loaded: true });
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
  }, [backend, syncCatalog]);

  useEffect(() => {
    load();
    if (backend !== defaultSkillsBackend || !isTauri() || typeof onIdeEvent !== "function") return;
    const offSettings = onIdeEvent("settingsChanged", (e) => {
      if (!e.key || e.key.startsWith("agents.skills")) {
        load();
      }
    });
    const offIndex = onIdeEvent("indexState", (e) => {
      if (!e.indexing) {
        load();
      }
    });
    return () => {
      offSettings();
      offIndex();
    };
  }, [load, backend]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(
      (s) =>
        s.skill.name.toLowerCase().includes(q) ||
        s.skill.description.toLowerCase().includes(q) ||
        s.skill.path.toLowerCase().includes(q),
    );
  }, [skills, query]);

  const grouped = useMemo(() => {
    const order = groupsForFilter(sourceFilter);
    const out: Array<[SkillSource, AgentSkillState[]]> = [];
    for (const source of order) {
      const items = filtered.filter((s) => s.skill.source === source);
      if (source === "copilotUser") {
        items.sort(
          (a, b) =>
            (a.skill.pluginId ?? "").localeCompare(b.skill.pluginId ?? "") || a.skill.name.localeCompare(b.skill.name),
        );
      }
      if (items.length > 0) out.push([source, items]);
    }
    return out;
  }, [filtered, sourceFilter]);

  const flatFiltered = useMemo(() => grouped.flatMap(([, items]) => items), [grouped]);
  const selectedSkill = useMemo(
    () => flatFiltered.find((s) => skillKey(s) === selectedKey) ?? flatFiltered[0] ?? null,
    [flatFiltered, selectedKey],
  );

  const setMode = async (state: AgentSkillState, scope: McpScope, mode: AgentSkillMode) => {
    setBusyName(state.skill.name);
    setError(null);
    try {
      syncCatalog(await backend.setMode(state.skill.name, scope, mode));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyName(null);
    }
  };

  const openSkillFile = useCallback((skillDir: string) => {
    const filePath = skillMarkdownPath(skillDir);
    if (!filePath) return;
    void openAgentSettingsFile(filePath).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  const canInstall = !!(backend.browse && backend.preview && backend.install);

  return (
    <>
      <AgentMasterDetailShell
        id="agent-skills"
        error={error && errorText(error)}
        footerNote={tx("Skill mode changes apply immediately without modifying SKILL.md files.")}
        listToolbar={
          <>
            <div className={masterStyles.toolbarRow}>
              <SearchField
                className={masterStyles.searchField}
                value={query}
                onChange={setQuery}
                placeholder={tx("Search skills...")}
                aria-label={tx("Search skills")}
              />
              {canInstall && (
                <IconButton
                  icon="plus"
                  title={tx("Install Skill…")}
                  aria-label={tx("Install Skill…")}
                  onClick={() => setInstallOpen(true)}
                />
              )}
              <IconButton icon="refresh" title={tx("Rescan")} onClick={load} />
            </div>
            <div className={masterStyles.filterRow}>
              <Select
                className={styles.filterSelect}
                aria-label={tx("Filter by source")}
                value={sourceFilter}
                options={[
                  { value: "all", label: tx("All sources") },
                  { value: "workspace", label: tx("Workspace") },
                  { value: "user", label: tx("User") },
                  { value: "plugin", label: tx("Agent Plugins") },
                  { value: "cli", label: tx("Agent Folders") },
                ]}
                onChange={(v) => setSourceFilter(v as SourceFilter)}
              />
            </div>
          </>
        }
        listContent={
          grouped.length === 0 ? (
            <div className={masterStyles.emptyList}>
              <T>No skills found in .agents/skills, ~/.agents/skills or the agents' own folders.</T>
            </div>
          ) : (
            grouped.map(([source, items]) => {
              const group = SKILL_SOURCE_GROUPS[source];
              const isCollapsed = !!collapsed[source];
              return (
                <MasterGroup
                  key={source}
                  title={tx(group.label)}
                  count={items.length}
                  collapsed={isCollapsed}
                  titleTooltip={group.paths}
                  onToggle={() => setCollapsed((prev) => ({ ...prev, [source]: !prev[source] }))}
                >
                  {items.map((state, index) => {
                    const previous = items[index - 1];
                    const showPluginHeader =
                      source === "copilotUser" &&
                      state.skill.pluginId != null &&
                      previous?.skill.pluginId !== state.skill.pluginId;
                    const key = skillKey(state);
                    const hasWarn = !state.skill.valid || state.origin === "trust";
                    return (
                      <div key={key}>
                        {showPluginHeader && (
                          <div
                            className={styles.pluginGroupHeader}
                            aria-label={`Plugin ${state.skill.pluginName ?? state.skill.pluginId}`}
                          >
                            {formatMessage(tx("from plugin {id}"), {
                              id: state.skill.pluginName ?? state.skill.pluginId!,
                            })}
                          </div>
                        )}
                        <MasterRow
                          selected={selectedSkill ? skillKey(selectedSkill) === key : false}
                          disabled={state.mode === "off"}
                          icon={<Icon name={group.agent ? providerIcon(group.agent) : "file-md"} size={14} />}
                          title={state.skill.name}
                          subtitle={state.skill.description}
                          trailing={
                            <>
                              {hasWarn && (
                                <span
                                  className={clsx(masterStyles.statusDot, masterStyles.statusDotWarn)}
                                  title={!state.skill.valid ? tx("Invalid SKILL.md") : tx("Untrusted workspace")}
                                />
                              )}
                              <span
                                className={clsx(
                                  masterStyles.pill,
                                  state.origin === "workspace" && masterStyles.pillAccent,
                                )}
                              >
                                {modeLabel(state.mode, tx)}
                              </span>
                            </>
                          }
                          onSelect={() => setSelectedKey(key)}
                        />
                      </div>
                    );
                  })}
                </MasterGroup>
              );
            })
          )
        }
        detailContent={
          selectedSkill ? (
            <SkillDetail
              state={selectedSkill}
              activeScope={settingsScope}
              busy={busyName === selectedSkill.skill.name}
              onModeChange={(mode) => void setMode(selectedSkill, settingsScope, mode)}
              onOpenSkillFile={() => openSkillFile(selectedSkill.skill.path)}
            />
          ) : (
            <EmptyState
              title={tx("No skill selected")}
              icon="file"
              actions={
                canInstall ? (
                  <Button size="small" variant="primary" onClick={() => setInstallOpen(true)}>
                    <T>Install Skill…</T>
                  </Button>
                ) : undefined
              }
            />
          )
        }
      />

      {installOpen && (
        <InstallSkillDialog
          backend={backend}
          hasTrustedProject={hasTrustedProject}
          onInstalled={(next) => {
            syncCatalog(next);
            setInstallOpen(false);
          }}
          onClose={() => setInstallOpen(false)}
        />
      )}
    </>
  );
}

function SkillDetail({
  state,
  activeScope,
  busy,
  onModeChange,
  onOpenSkillFile,
}: {
  state: AgentSkillState;
  activeScope: McpScope;
  busy: boolean;
  onModeChange: (mode: AgentSkillMode) => void;
  onOpenSkillFile: () => void;
}) {
  const tx = useTx();
  const { skill } = state;
  const group = SKILL_SOURCE_GROUPS[skill.source];

  return (
    <>
      <div className={masterStyles.detailHeader}>
        <div className={masterStyles.detailHeading}>
          <div className={masterStyles.detailTitleLine}>
            <h3 className={masterStyles.detailTitle}>{skill.name}</h3>
            {state.origin === "workspace" && (
              <span className={clsx(masterStyles.pill, masterStyles.pillAccent)}>
                <T>Project override</T>
              </span>
            )}
          </div>
          <div className={masterStyles.detailMeta}>
            {group.agent && <Icon name={providerIcon(group.agent)} size={13} />}
            <span>{tx(group.label)}</span>
            {skill.pluginId && (
              <>
                <span>·</span>
                <button
                  type="button"
                  className={masterStyles.linkButton}
                  onClick={() => void executeAction("file.settings", AGENT_PLUGINS_PAGE)}
                >
                  {formatMessage(tx("from plugin {id}"), { id: skill.pluginName ?? skill.pluginId })}
                </button>
              </>
            )}
          </div>
        </div>
        <div className={masterStyles.detailActions}>
          <Select
            className={styles.modeSelect}
            aria-label={tx`Mode for ${skill.name}`}
            value={state.mode}
            disabled={busy}
            options={MODE_OPTIONS.map((o) => ({ value: o.value, label: tx(o.label) }))}
            onChange={onModeChange}
          />
        </div>
      </div>

      {state.origin === "trust" && (
        <div className={clsx(masterStyles.callout, masterStyles.calloutWarn)}>
          <Icon name="warning" size={14} />
          <span>
            <T>Untrusted workspace: trust this project before enabling workspace skills.</T>
          </span>
        </div>
      )}

      {!skill.valid && (
        <div className={clsx(masterStyles.callout, masterStyles.calloutWarn)}>
          <Icon name="warning" size={14} />
          <span>{(skill.warnings.length > 0 ? skill.warnings : [tx("SKILL.md failed validation")]).join("; ")}</span>
        </div>
      )}

      {skill.description && <p className={masterStyles.detailDescription}>{skill.description}</p>}

      <div className={masterStyles.detailSection}>
        <h4 className={masterStyles.detailSectionTitle}>
          <T>Details</T>
        </h4>
        <div className={masterStyles.metaGrid}>
          <span className={masterStyles.metaLabel}>
            <T>Editing scope</T>
          </span>
          <span className={masterStyles.metaValue}>
            {activeScope === "workspace" ? tx("This project") : tx("Global")}
          </span>
          <span className={masterStyles.metaLabel}>
            <T>Location</T>
          </span>
          <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>{skill.path}</span>
          {(skill.alsoIn?.length ?? 0) > 0 && (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Also linked in</T>
              </span>
              <span className={masterStyles.metaValue}>
                {skill.alsoIn
                  ?.map((s) => `${tx(SKILL_SOURCE_GROUPS[s].label)} (${SKILL_SOURCE_GROUPS[s].paths})`)
                  .join(" · ")}
              </span>
            </>
          )}
          {(skill.paths?.length ?? 0) > 0 && (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Applies to</T>
              </span>
              <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>{skill.paths?.join(", ")}</span>
            </>
          )}
          {skill.contextFork && (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Context</T>
              </span>
              <span className={masterStyles.metaValue}>{tx("Runs in a subagent where supported (context: fork)")}</span>
            </>
          )}
          <span className={masterStyles.metaLabel}>
            <T>Validation</T>
          </span>
          <span className={masterStyles.metaValue}>
            {skill.valid
              ? tx("SKILL.md is valid")
              : (skill.warnings.length > 0 ? skill.warnings : [tx("SKILL.md failed validation")]).join("; ")}
          </span>
        </div>

        {isDiscoveredSource(skill.source) && group.agent && (
          <span className={styles.nativeHint}>
            <Icon name={providerIcon(group.agent)} size={12} />
            <span>
              <T>
                The agent finds this folder itself. Off hides the skill from the / menu; the agent may still load it.
              </T>
            </span>
          </span>
        )}
      </div>

      <div className={masterStyles.actionBar}>
        <Button size="small" variant="primary" onClick={onOpenSkillFile}>
          <T>Open SKILL.md</T>
        </Button>
        <Button size="small" onClick={() => void revealInFileManager(skill.path)}>
          {tx(revealInFileManagerLabel())}
        </Button>
        <Button size="small" onClick={() => void copyText(skill.path)}>
          <T>Copy Path</T>
        </Button>
      </div>
    </>
  );
}
