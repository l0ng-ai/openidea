/**
 * Collapsed-by-default compact drawer pinned below the Agents task list, offering
 * 1-click access to agent configuration surfaces with lazily synced item counts.
 */
import { useId, useRef, useState, type KeyboardEvent } from "react";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { Icon, T } from "@/ui";
import { useAutomations } from "./automationsModel";
import { useMcpCatalog, useMcpCatalogSync } from "./mcpModel";
import { useMemoryCatalog, useMemoryCatalogSync } from "./memoryModel";
import { AGENT_PLUGINS_PAGE, MCP_PAGE, MEMORY_PAGE, POLICY_PAGE, REGISTRY_PAGE, SKILLS_PAGE } from "./model";
import { usePluginsCatalog, usePluginsCatalogSync } from "./pluginsModel";
import { useSkillsCatalog, useSkillsCatalogSync } from "./skillsModel";
import { useAgents } from "./store";
import styles from "./Agents.module.css";

const OPEN_STORAGE_KEY = "openidea.agents.customizationsOpen";

function readInitialOpen(): boolean {
  try {
    return window.localStorage.getItem(OPEN_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function writeStoredOpen(open: boolean): void {
  try {
    window.localStorage.setItem(OPEN_STORAGE_KEY, String(open));
  } catch {
    /* storage unavailable */
  }
}

interface CustomizationRowItem {
  id: string;
  label: string;
  icon: string;
  count: number | null;
  title?: string;
  run: () => void;
}

/** Collapsed-by-default compact footer offering 1-click access to agent configuration surfaces. */
export function AgentCustomizationsFooter() {
  const tx = useTx();
  const listId = useId();
  const listRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(readInitialOpen);

  // Zero-cost when collapsed: catalog stores only query backend IPC once expanded.
  usePluginsCatalogSync(open);
  useMcpCatalogSync(open);
  useSkillsCatalogSync(open);
  useMemoryCatalogSync(open);

  const providers = useAgents((s) => s.providers);
  const automationsCount = useAutomations((s) => s.snapshot.automations.length);
  const activeSchedules = useAutomations((s) => s.snapshot.host.activeSchedules);
  const pluginsLoaded = usePluginsCatalog((s) => s.loaded);
  const pluginsCount = usePluginsCatalog((s) => s.catalog.plugins.length);
  const mcpLoaded = useMcpCatalog((s) => s.loaded);
  const mcpServersCount = useMcpCatalog((s) => s.servers.length);
  const ideMcpEnabled = useProject((s) => s.settings?.mcpServer?.enabled ?? false);
  const skillsLoaded = useSkillsCatalog((s) => s.loaded);
  const skillsCount = useSkillsCatalog((s) => s.skills.length);
  const memoryLoaded = useMemoryCatalog((s) => s.loaded);
  const memoryCount = useMemoryCatalog((s) => s.catalog.entries.length);

  const installedAgents = providers.filter((p) => p.installed).length;
  const totalMcp = mcpServersCount + (ideMcpEnabled ? 1 : 0);

  const items: CustomizationRowItem[] = [
    {
      id: "automations",
      label: "Automations",
      icon: "clock",
      count: automationsCount > 0 ? automationsCount : null,
      title:
        activeSchedules > 0
          ? activeSchedules === 1
            ? tx("1 active schedule")
            : tx`${activeSchedules} active schedules`
          : undefined,
      run: () => void executeAction("agents.automations"),
    },
    {
      id: "agents",
      label: "Agent Setup",
      icon: "toolwindow-agents",
      count: installedAgents > 0 ? installedAgents : null,
      run: () => void executeAction("file.settings", REGISTRY_PAGE),
    },
    {
      id: "plugins",
      label: "Plugins",
      icon: "plugin",
      count: pluginsLoaded && pluginsCount > 0 ? pluginsCount : null,
      run: () => void executeAction("file.settings", AGENT_PLUGINS_PAGE),
    },
    {
      id: "mcp",
      label: "MCP Connections",
      icon: "layers",
      count: mcpLoaded && totalMcp > 0 ? totalMcp : null,
      run: () => void executeAction("file.settings", MCP_PAGE),
    },
    {
      id: "skills",
      label: "Skills",
      icon: "skills",
      count: skillsLoaded && skillsCount > 0 ? skillsCount : null,
      run: () => void executeAction("file.settings", SKILLS_PAGE),
    },
    {
      id: "memory",
      label: "Memory",
      icon: "list",
      count: memoryLoaded && memoryCount > 0 ? memoryCount : null,
      run: () => void executeAction("file.settings", MEMORY_PAGE),
    },
    {
      id: "policy",
      label: "Command Rules",
      icon: "lock",
      count: null,
      run: () => void executeAction("file.settings", POLICY_PAGE),
    },
  ];

  const toggle = () => {
    setOpen((prev) => {
      const next = !prev;
      writeStoredOpen(next);
      return next;
    });
  };

  const onListKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);
    if (!buttons.length) return;
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    e.preventDefault();
    let next = 0;
    if (e.key === "ArrowDown") next = current < 0 ? 0 : (current + 1) % buttons.length;
    else if (e.key === "ArrowUp") next = current <= 0 ? buttons.length - 1 : current - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = buttons.length - 1;
    buttons[next]?.focus();
  };

  return (
    <div className={styles.customizations} data-testid="agents-customizations">
      <button
        type="button"
        className={styles.customizationsToggle}
        data-testid="agents-customizations-toggle"
        aria-expanded={open}
        aria-controls={listId}
        onClick={toggle}
      >
        <Icon name={open ? "chevron-down" : "chevron-right"} size={13} className={styles.customizationsChevron} />
        <span className={styles.customizationsTitle}>
          <T>Customizations</T>
        </span>
      </button>
      {open && (
        <nav
          id={listId}
          ref={listRef}
          className={styles.customizationsList}
          data-testid="agents-customizations-list"
          aria-label={tx("Customizations")}
          onKeyDown={onListKeyDown}
        >
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              className={styles.customizationRow}
              data-testid={`agents-customization-${item.id}`}
              title={item.title}
              onClick={item.run}
            >
              <Icon name={item.icon} size={14} className={styles.customizationIcon} />
              <span className={styles.customizationLabel}>
                <T>{item.label}</T>
              </span>
              {item.count != null && <span className={styles.customizationCount}>{item.count}</span>}
            </button>
          ))}
        </nav>
      )}
    </div>
  );
}
