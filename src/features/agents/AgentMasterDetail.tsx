/**
 * Shared JetBrains Islands Master-Detail shell for Agents settings pages
 * (Agent Plugins, Skills, Rules & Memory, MCP External Servers).
 */
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import type { McpScope } from "@/bindings";
import { closeSettings, pendingChanges, useSettingsDialog } from "@/features/settings/model/staging";
import { settingsWindowParent } from "@/features/settings/window/bridge";
import { executeAction, getAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { Icon, SplitGroup, SplitHandle, SplitPanel, useSheetNav } from "@/ui";
import { useFormFactor } from "@/platform/formFactor";
import { PhoneStack } from "@/ui/PhoneStack";
import { SettingsFormContext, editorService, useSettingsHeaderSlot } from "@/workbench/contributions";
import styles from "./AgentMasterDetail.module.css";

/** Opens a file from a Settings › Agents page, closing a clean in-page Settings dialog. */
export async function openAgentSettingsFile(filePath: string): Promise<void> {
  const { project, lightEdit } = useProject.getState();
  const inSeparateWindow = !!settingsWindowParent();
  if (!project && !lightEdit && !inSeparateWindow && getAction("file.openPaths")) {
    await executeAction("file.openPaths", [filePath]);
  } else {
    await editorService().openFile(filePath, { focus: true });
  }
  const dialog = useSettingsDialog.getState();
  if (
    dialog.open &&
    !inSeparateWindow &&
    pendingChanges(dialog).length === 0 &&
    Object.keys(dialog.stagedSecrets).length === 0 &&
    Object.keys(dialog.stagedExternal).length === 0
  ) {
    closeSettings();
  }
}

/**
 * Reads the active Settings dialog scope (`Global` / `This project`) when rendered inside
 * SettingsDialog, falling back to `"user"` in standalone unit tests.
 */
export function useSettingsMcpScope(): McpScope {
  const form = useContext(SettingsFormContext);
  const hasProject = useProject((s) => !!s.project?.root);
  if (!hasProject) return "user";
  return form?.scope === "project" ? "workspace" : "user";
}

/** Portals controls (usually primary page tabs) into SettingsDialog's headerSlot, or renders inline fallback. */
export function SettingsHeaderPortal({ children }: { children: ReactNode }) {
  const slot = useSettingsHeaderSlot();
  if (slot) return createPortal(<div className={styles.headerTabs}>{children}</div>, slot);
  return <div className={styles.inlineTopBar}>{children}</div>;
}

type OpenedRow = { title: string; trigger: HTMLButtonElement };
const OpenDetail = createContext<((detail: OpenedRow) => void) | null>(null);

export function AgentMasterDetailShell({
  id,
  headerControls,
  topStrip,
  error,
  listToolbar,
  listContent,
  detailContent,
  footerNote,
  listDefaultSize = "40%",
  listMinSize = "140px",
  listMaxSize = "56%",
  testId,
}: {
  id: string;
  headerControls?: ReactNode;
  topStrip?: ReactNode;
  error?: string | null;
  listToolbar: ReactNode;
  listContent: ReactNode;
  detailContent: ReactNode;
  footerNote?: string;
  listDefaultSize?: string;
  listMinSize?: string;
  listMaxSize?: string;
  testId?: string;
}) {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const [opened, setOpened] = useState<OpenedRow | null>(null);
  const nav = useMemo(
    () =>
      phone && opened
        ? {
            title: opened.title,
            backLabel: "Back",
            back: () => {
              setOpened(null);
              requestAnimationFrame(() => opened.trigger.focus({ preventScroll: true }));
            },
          }
        : null,
    [phone, opened],
  );
  useSheetNav(nav);
  const list = (
    <div className={styles.listPane}>
      <div className={styles.listToolbar}>{listToolbar}</div>
      <div className={styles.listScroll}>{listContent}</div>
    </div>
  );
  const detail = <div className={styles.detailPane}>{detailContent}</div>;
  return (
    <div className={styles.page} data-testid={testId}>
      {headerControls && <SettingsHeaderPortal>{headerControls}</SettingsHeaderPortal>}
      {topStrip && <div className={styles.topStrip}>{topStrip}</div>}
      {error && (
        <div className={styles.errorBanner} role="alert">
          <Icon name="error" size={14} />
          <span>{error}</span>
        </div>
      )}
      <div className={styles.splitWrap}>
        {phone ? (
          <PhoneStack detail={nav ? detail : null}>
            <OpenDetail.Provider value={setOpened}>{list}</OpenDetail.Provider>
          </PhoneStack>
        ) : (
          <SplitGroup id={id} orientation="horizontal" storageKey={`openidea.settings.${id}`}>
            <SplitPanel id={`${id}-list`} defaultSize={listDefaultSize} minSize={listMinSize} maxSize={listMaxSize}>
              {list}
            </SplitPanel>
            <SplitHandle aria-label={id} />
            <SplitPanel id={`${id}-detail`} minSize="35%">
              {detail}
            </SplitPanel>
          </SplitGroup>
        )}
      </div>
      {footerNote && (
        <div className={styles.footerNote}>
          <Icon name="info" size={12} />
          <span>{footerNote}</span>
        </div>
      )}
    </div>
  );
}

export function MasterGroup({
  title,
  count,
  collapsed,
  onToggle,
  titleTooltip,
  action,
  children,
}: {
  title: string;
  count: number;
  collapsed: boolean;
  onToggle: () => void;
  titleTooltip?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className={styles.group} aria-label={title}>
      <div className={styles.groupHeader}>
        <button
          type="button"
          className={styles.groupToggle}
          aria-expanded={!collapsed}
          title={titleTooltip}
          onClick={onToggle}
        >
          <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={12} />
          <span className={styles.groupTitle}>{title}</span>
          <span className={styles.groupCount}>{count}</span>
        </button>
        {action && <div className={styles.groupAction}>{action}</div>}
      </div>
      {!collapsed && <div role="list">{children}</div>}
    </section>
  );
}

export function MasterRow({
  selected,
  disabled,
  icon,
  title,
  version,
  subtitle,
  trailing,
  onSelect,
}: {
  selected: boolean;
  disabled?: boolean;
  icon?: ReactNode;
  title: string;
  version?: string | null;
  subtitle?: string | null;
  trailing?: ReactNode;
  onSelect: () => void;
}) {
  const openDetail = useContext(OpenDetail);
  return (
    <div role="listitem">
      <button
        type="button"
        className={clsx(styles.row, selected && styles.rowSelected, disabled && styles.rowDisabled)}
        aria-current={selected ? "true" : undefined}
        onClick={(event) => {
          onSelect();
          openDetail?.({ title, trigger: event.currentTarget });
        }}
      >
        {icon && <span className={styles.rowIcon}>{icon}</span>}
        <span className={styles.rowMain}>
          <span className={styles.rowTitleLine}>
            <span className={styles.rowTitle} title={title}>
              {title}
            </span>
            {version && <span className={styles.rowVersion}>{version}</span>}
          </span>
          {subtitle && (
            <span className={styles.rowSubtitle} title={subtitle}>
              {subtitle}
            </span>
          )}
        </span>
        {trailing && <span className={styles.rowTrailing}>{trailing}</span>}
        {openDetail && <Icon name="chevron-right" size={16} />}
      </button>
    </div>
  );
}

export { styles as masterStyles };
