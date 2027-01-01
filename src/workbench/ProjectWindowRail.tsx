import { useSyncExternalStore } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import type { WindowTab } from "@/platform/ipc";
import { basename, useProject } from "@/platform/project";
import { parseRemoteLocation, targetName } from "@/platform/remote";
import { webTab } from "@/platform/webBridge";
import { useWindowGroup } from "@/platform/windowGroups";
import { showContextMenu, tooltipAttrs } from "@/ui";
import { notifications } from "./contributions";
import { ProjectAvatar } from "./ProjectBadge";
import { subscribeTabColors, tabColorOverride, tabColorVars, tabColorsVersion } from "./tabColors";
import styles from "./ProjectWindowRail.module.css";

const REMOTE_KIND_LABEL = {
  ssh: "SSH",
  wsl: "WSL",
  devContainer: "Dev Container",
  sshDevContainer: "Dev Container",
  iroh: "P2P",
} as const;

/** The project window's tooltip: its path, or where a remote workspace points. */
function tabTooltip(tab: WindowTab, sleepingLabel: string): string {
  const remote = tab.root ? parseRemoteLocation(tab.root) : null;
  const base = !remote
    ? (tab.root ?? tab.name)
    : `${REMOTE_KIND_LABEL[remote.target.kind]}: ${tab.remoteHost || targetName(remote.target)} — ${remote.path}`;
  return tab.dormant ? `${base} (${sleepingLabel})` : base;
}

function run(work: Promise<unknown>) {
  void work.catch((e) =>
    notifications().notify({
      level: "error",
      title: "Window group",
      body: String(e),
    }),
  );
}

/**
 * The current window group's project windows, one badge each, in the left tool window
 * stripe below "…". Selecting one raises its window; right-click offers the same
 * actions as the top project window tabs.
 */
export function ProjectWindowRail({ showNames }: { showNames: boolean }) {
  const web = !!webTab();
  const tabs = useWindowGroup((s) => s.tabs);
  const hidden = useProject((s) => s.settings?.appearance?.showProjectWindowRail !== true);
  const tx = useTx();
  useSyncExternalStore(subscribeTabColors, tabColorsVersion);
  if (hidden || tabs.length < 2) return null;
  return (
    <div className={styles.rail} role="group" aria-label={tx("Project windows")}>
      {tabs.map((tab, index) => {
        const remote = tab.root ? parseRemoteLocation(tab.root) : null;
        const colorName = remote ? basename(remote.path) || tab.name : tab.name;
        return (
          <button
            key={tab.label}
            type="button"
            className={clsx(
              styles.button,
              showNames && styles.named,
              tab.current && styles.current,
              tab.dormant && styles.dormant,
            )}
            aria-label={tab.name}
            aria-current={tab.current ? "true" : undefined}
            data-project-window={tab.label}
            data-dormant={tab.dormant ? "" : undefined}
            data-tooltip-stripe="left"
            {...tooltipAttrs(tabTooltip(tab, tx("Sleeping")), undefined, true)}
            onClick={(e) => {
              // Mouse clicks leave focus in the outgoing window; it would resurface on return.
              if (e.detail > 0) e.currentTarget.blur();
              run(executeAction("window.selectTab", tab.label));
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              showContextMenu(e, [
                ...(!web
                  ? [
                      {
                        label: "Move Tab to New Window",
                        run: () => executeAction("window.detachTab", tab.label),
                      },
                    ]
                  : []),
                {
                  label: tx("Change Project Color…"),
                  run: () => executeAction("window.setTabColor", tab.label),
                },
                { kind: "separator" },
                ...(!web && !tab.current && !tab.dormant && !remote
                  ? [
                      {
                        label: tx("Hibernate Tab"),
                        run: () => executeAction("window.hibernateTab", tab.label),
                      },
                    ]
                  : []),
                {
                  label: "Close Tab",
                  run: () => executeAction("window.closeTab", tab.label),
                },
                {
                  label: "Close Other Tabs",
                  run: () => executeAction("window.closeOtherTabs", tab.label),
                },
                {
                  label: "Close Tabs to the Left",
                  disabled: index <= 0,
                  run: () => executeAction("window.closeTabsToLeft", tab.label),
                },
                {
                  label: "Close Tabs to the Right",
                  disabled: index >= tabs.length - 1,
                  run: () => executeAction("window.closeTabsToRight", tab.label),
                },
              ]);
            }}
          >
            <span
              className={styles.badge}
              style={tabColorVars(colorName, tab.root ? tabColorOverride(tab.root) : null)}
              aria-hidden="true"
            >
              <ProjectAvatar name={tab.name} root={tab.root} />
            </span>
            {showNames && (
              <span className={clsx(styles.label, !/\s/.test(tab.name) && styles.labelWord)} aria-hidden="true">
                {tab.name}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
