/** Status bar widget: tasks waiting for the user / running, plus active scheduler host popover. */
import { useRef, useState } from "react";
import { useTx } from "@/platform/i18n";
import { Button, Icon, Popup, Spinner, T } from "@/ui";
import { notifications, toolWindowService } from "@/workbench/contributions";
import {
  defaultAutomationsBackend,
  formatShortTimestamp,
  openAutomations,
  refreshAutomations,
  useAutomations,
  useAutomationsSync,
} from "./automationsModel";
import { useAiEnabled } from "@/platform/aiPolicy";
import { backgroundTaskIcon, hasBackgroundTasks, isInterrupted, TOOL_WINDOW } from "./model";
import { useAgents } from "./store";
import { useListedTasks } from "./storeState";
import { useAgentSettings } from "@/platform/agentSettings";
import { mirrorTasks, useCrossTasksSubscription } from "./crossTasks";
import { jumpToTask } from "./taskSwitcher/jump";
import { useWindowGroup } from "@/platform/windowGroups";
import styles from "./Agents.module.css";
import autoStyles from "./Automations.module.css";

export function AgentsStatus() {
  useAutomationsSync();
  const aiEnabled = useAiEnabled();
  const tx = useTx();
  const statusBar = useAgentSettings().statusBar;
  const tasks = useListedTasks();
  const unread = useAgents((s) => s.unread);
  const host = useAutomations((s) => s.snapshot.host);
  const tabs = useWindowGroup((s) => s.tabs);
  const schedulerBtnRef = useRef<HTMLButtonElement>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  // The cross-project mirror is only live while the item counts it (scope=all, shown).
  const mirrorVersion = useCrossTasksSubscription(statusBar.show && statusBar.scope === "all");
  if (!statusBar.show) return null;

  const list = [...tasks.values()];
  if (statusBar.scope === "all") {
    void mirrorVersion;
    const localIds = new Set(list.map((t) => t.id));
    for (const t of mirrorTasks()) if (!localIds.has(t.id)) list.push(t);
  }
  const unseen = list
    .filter((t) => unread.has(t.id) || t.unread)
    .sort((a, b) => (b.updatedMs ?? 0) - (a.updatedMs ?? 0));
  const input = list.filter((t) => t.status === "needsInput");
  const interrupted = list.filter(isInterrupted).sort((a, b) => (b.updatedMs ?? 0) - (a.updatedMs ?? 0));
  const running = list.filter((t) => t.status === "running" || t.status === "starting").length;
  const background = list.filter((t) => t.status === "ready" && hasBackgroundTasks(t));
  const hasTasks = !!(input.length || interrupted.length || running || background.length || unseen.length);
  const hasSchedules = host.activeSchedules > 0 || host.unreadRuns > 0 || host.needsInputRuns > 0;
  if (statusBar.onlyWhenActive && !input.length && !interrupted.length && !unseen.length && !running) return null;
  if (!aiEnabled || (!hasTasks && !hasSchedules)) return null;

  const target =
    input[0] ??
    interrupted[0] ??
    unseen[0] ??
    list.find((t) => t.status === "running" || t.status === "starting") ??
    background[0];

  return (
    <>
      {hasTasks && (
        <button
          type="button"
          className={styles.statusItem}
          onClick={() =>
            target
              ? // Counts from every project: a mirrored task goes through the jump rules
                // (focus its window, or switch this window's project); local ones open here.
                jumpToTask({
                  task: target,
                  local: tasks.has(target.id),
                  remote: !tasks.has(target.id),
                  windowLabel: target.cwd ? (tabs.find((t) => t.root === target.cwd)?.label ?? null) : null,
                  unread: unread.has(target.id) || !!target.unread,
                })
              : toolWindowService().show(TOOL_WINDOW, true)
          }
        >
          {input.length > 0 && (
            <span className={styles.statusPart}>
              <Icon name="warning" size={13} />
              {input.length} <T>needs input</T>
            </span>
          )}
          {interrupted.length > 0 && (
            <span className={styles.statusPart}>
              <Icon name="pause" size={13} className={styles.interrupted} />
              {interrupted.length} <T>interrupted</T>
            </span>
          )}
          {running > 0 && (
            <span className={styles.statusPart}>
              <Spinner size={10} />
              {running} <T>running</T>
            </span>
          )}
          {background.length > 0 && (
            <span className={styles.statusPart} title={tx("Running in the background")}>
              <Icon name={backgroundTaskIcon(background[0]!)} size={13} />
              {background.length} <T>in background</T>
            </span>
          )}
          {unseen.length > 0 && (
            <span className={styles.statusPart}>
              <span className={styles.unreadDot} aria-hidden="true" />
              {unseen.length} <T>unread</T>
            </span>
          )}
        </button>
      )}
      {hasSchedules && (
        <>
          <button
            ref={schedulerBtnRef}
            type="button"
            className={styles.statusItem}
            data-testid="status-scheduler-button"
            aria-haspopup="dialog"
            aria-expanded={popoverOpen}
            onClick={() => setPopoverOpen((v) => !v)}
          >
            <span className={styles.statusPart}>
              <Icon name="clock" size={13} />
              {host.activeSchedules > 0 ? (
                <>
                  {host.activeSchedules} <T>scheduled</T>
                </>
              ) : (
                <>
                  {host.unreadRuns} <T>automation unread</T>
                </>
              )}
            </span>
          </button>
          <Popup
            open={popoverOpen}
            anchor={schedulerBtnRef}
            onClose={() => setPopoverOpen(false)}
            aria-label={tx("Agent Automations Scheduler")}
          >
            <div className={autoStyles.statusPopover} data-testid="status-scheduler-popover">
              <div className={autoStyles.statusPopoverHeader}>
                <span>{host.remote ? tx("Remote Daemon Scheduler") : tx("Local Host Scheduler")}</span>
                <span className={autoStyles.tag}>
                  {host.activeSchedules === 1 ? tx("1 active") : tx`${host.activeSchedules} active`}
                </span>
              </div>
              <div className={autoStyles.statusPopoverMeta}>
                <span>
                  <T>Login auto-start:</T> {host.bootServiceRegistered ? tx("Registered") : tx("Idle")}
                </span>
                {host.nextRunMs ? (
                  <span>
                    <T>Next scheduled run:</T> {formatShortTimestamp(host.nextRunMs)}
                  </span>
                ) : null}
                {host.unreadRuns > 0 ? (
                  <span>{host.unreadRuns === 1 ? tx("1 unread run") : tx`${host.unreadRuns} unread runs`}</span>
                ) : null}
              </div>
              <div className={autoStyles.statusPopoverActions}>
                {host.activeSchedules > 0 && (
                  <Button
                    size="small"
                    icon="pause"
                    onClick={() => {
                      void defaultAutomationsBackend
                        .pauseAll(true)
                        .then(() => refreshAutomations())
                        .catch((e: unknown) => {
                          notifications().notify({
                            level: "error",
                            title: tx("Couldn't pause automations"),
                            body: String(e),
                          });
                        });
                      setPopoverOpen(false);
                    }}
                  >
                    <T>Pause All</T>
                  </Button>
                )}
                <Button
                  size="small"
                  variant="primary"
                  onClick={() => {
                    setPopoverOpen(false);
                    openAutomations();
                  }}
                >
                  <T>Open Automations</T>
                </Button>
              </div>
            </div>
          </Popup>
        </>
      )}
    </>
  );
}
