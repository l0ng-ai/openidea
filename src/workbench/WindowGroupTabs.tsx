import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import type { RemoteTarget } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { parseRemoteLocation, recentRemotes, sameTarget, targetName, useRemote } from "@/platform/remote";
import { webTab } from "@/platform/webBridge";
import { refreshWindowGroup, reorderedTabs, useWindowGroup } from "@/platform/windowGroups";
import { dropIndex, Icon, IconButton, registerDropTarget, showContextMenu, startPointerDrag } from "@/ui";
import { notifications } from "./contributions";
import styles from "./WindowGroupTabs.module.css";

const REMOTE_KIND_LABEL: Record<RemoteTarget["kind"], string> = {
  ssh: "SSH",
  wsl: "WSL",
  devContainer: "Dev Container",
  sshDevContainer: "Dev Container",
  iroh: "P2P",
};

function resolveTabRemote(root: string | null, remoteHost: string | null | undefined) {
  const parsed = root ? parseRemoteLocation(root) : null;
  if (!parsed) return null;
  const host =
    remoteHost ||
    recentRemotes().find((x) => sameTarget(x.target, parsed.target) && x.path === parsed.path)?.host ||
    targetName(parsed.target);
  return {
    kind: parsed.target.kind,
    hostId: parsed.target.kind === "iroh" ? parsed.target.host : null,
    kindLabel: REMOTE_KIND_LABEL[parsed.target.kind],
    host,
    path: parsed.path,
  };
}

const PROJECT_TAB_DRAG = "application/x-openidea-project-tab";

function directChildWithAttr(parent: Element, attr: string, value?: string): Element | null {
  for (const child of parent.children) {
    const actual = child.getAttribute(attr);
    if (actual !== null && (value === undefined || actual === value)) return child;
  }
  return null;
}

/**
 * Resolves an insertion slot (`0..count`) into a tab index to move `fromIndex`
 * onto, or `null` when dropping there would leave the order unchanged.
 */
export function projectTabDropTarget(fromIndex: number, insertionIndex: number): number | null {
  if (fromIndex < 0 || insertionIndex === fromIndex || insertionIndex === fromIndex + 1) return null;
  return insertionIndex > fromIndex ? insertionIndex - 1 : insertionIndex;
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

export function WindowGroupTabs() {
  const web = !!webTab();
  const tabs = useWindowGroup((state) => state.tabs);
  const hidden = useProject((s) => s.settings?.appearance?.showProjectTabs === false);
  const irohLink = useRemote((s) => (s.lost === null ? s.irohLink : null));
  const [dragging, setDragging] = useState<string | null>(null);
  const [drop, setDrop] = useState<number | null>(null);
  const tx = useTx();
  const bar = useRef<HTMLDivElement>(null);
  const itemRefs = useRef(new Map<string, HTMLDivElement>());
  const cancelDrag = useRef<(() => void) | undefined>(undefined);
  const dragEnded = useRef(false);
  const latestTabs = useRef(tabs);
  useLayoutEffect(() => {
    latestTabs.current = tabs;
  });
  const grouped = tabs.length > 1;
  const visible = !hidden && grouped;

  useEffect(() => () => cancelDrag.current?.(), [grouped]);

  useEffect(() => {
    const el = bar.current;
    if (!el || !grouped) return;
    const insertionAt = (sourceLabel: string, x: number, y: number): number | null => {
      const current = latestTabs.current;
      const fromIndex = current.findIndex((t) => t.label === sourceLabel);
      if (fromIndex < 0) return null;
      const rects = current.map((t) => {
        const r = itemRefs.current.get(t.label)?.getBoundingClientRect();
        return { left: r?.left ?? 0, top: r?.top ?? 0, width: r?.width ?? 0, height: r?.height ?? 0 };
      });
      const at = dropIndex(x, y, rects);
      return projectTabDropTarget(fromIndex, at) === null ? null : at;
    };
    return registerDropTarget(el, {
      accepts: (type) => type === PROJECT_TAB_DRAG,
      over: (data, x, y) => setDrop(insertionAt(data.payload, x, y)),
      leave: () => setDrop(null),
      drop: (data, x, y) => {
        const at = insertionAt(data.payload, x, y);
        setDrop(null);
        if (at === null) return;
        const current = latestTabs.current;
        const fromIndex = current.findIndex((t) => t.label === data.payload);
        const targetIndex = projectTabDropTarget(fromIndex, at);
        if (targetIndex === null) return;
        const targetLabel = current[targetIndex]?.label;
        if (!targetLabel) return;
        const nextLabels = reorderedTabs(current, data.payload, targetLabel);
        const byLabel = new Map(current.map((t) => [t.label, t]));
        useWindowGroup.setState({ tabs: nextLabels.map((l) => byLabel.get(l)!) });
        run(
          executeAction("window.reorderTabs", nextLabels).catch((err) => {
            void refreshWindowGroup();
            throw err;
          }),
        );
      },
    });
  }, [grouped]);

  useLayoutEffect(() => {
    const element = bar.current;
    if (!element) return;
    const frame = element.parentElement;
    if (!frame) return;
    let host: Element | null = null;
    let observedLeft: Element | null = null;
    let observedRight: Element | null = null;
    let writtenLeft = "";
    let writtenRight = "";
    const stripeFor = (side: "left" | "right") =>
      (host ? directChildWithAttr(host, "data-stripe-side", side) : null) ??
      directChildWithAttr(frame, "data-stripe-side", side);
    const update = () => {
      for (const side of ["left", "right"] as const) {
        const stripe = side === "left" ? observedLeft : observedRight;
        const next = stripe ? `${stripe.getBoundingClientRect().width}px` : "var(--island-gap)";
        if (side === "left") {
          if (next === writtenLeft) continue;
          writtenLeft = next;
        } else {
          if (next === writtenRight) continue;
          writtenRight = next;
        }
        element.style.setProperty(`--window-tabs-${side}`, next);
      }
    };
    const resize = new ResizeObserver(update);
    const syncStripes = () => {
      const nextLeft = stripeFor("left");
      const nextRight = stripeFor("right");
      if (nextLeft !== observedLeft) {
        if (observedLeft) resize.unobserve(observedLeft);
        if (nextLeft) resize.observe(nextLeft);
        observedLeft = nextLeft;
      }
      if (nextRight !== observedRight) {
        if (observedRight) resize.unobserve(observedRight);
        if (nextRight) resize.observe(nextRight);
        observedRight = nextRight;
      }
      update();
    };
    const hostObserver = new MutationObserver(syncStripes);
    const syncHost = () => {
      const nextHost = directChildWithAttr(frame, "data-toolwindow-frame");
      if (nextHost !== host) {
        hostObserver.disconnect();
        host = nextHost;
        if (host) hostObserver.observe(host, { childList: true });
      }
      syncStripes();
    };
    const frameObserver = new MutationObserver(syncHost);
    frameObserver.observe(frame, { childList: true });
    syncHost();
    return () => {
      resize.disconnect();
      hostObserver.disconnect();
      frameObserver.disconnect();
    };
  }, [visible]);

  if (hidden || tabs.length < 2) return null;
  return (
    <div ref={bar} className={styles.bar} data-window-group>
      <div
        className={styles.tabs}
        role="tablist"
        aria-label={tx("Project windows")}
        data-dragging={dragging ? "" : undefined}
      >
        {tabs.map((tab, index) => {
          const remote = resolveTabRemote(tab.root, tab.remoteHost);
          const activeIrohLink =
            !tab.dormant && remote?.kind === "iroh" && irohLink?.hostId === remote.hostId ? irohLink : null;
          const relayed = Boolean(activeIrohLink && !activeIrohLink.direct);
          const kindLabel = remote ? (relayed ? tx("P2P (Relay)") : remote.kindLabel) : null;
          const rttMs = activeIrohLink?.rttMs;
          const linkDetail = activeIrohLink
            ? activeIrohLink.direct
              ? rttMs != null
                ? tx`Direct P2P, ${rttMs} ms`
                : tx("Direct P2P")
              : activeIrohLink.customRelay
                ? rttMs != null
                  ? tx`Custom iroh relay, ${rttMs} ms`
                  : tx("Custom iroh relay")
                : rttMs != null
                  ? tx`Public iroh relay, ${rttMs} ms`
                  : tx("Public iroh relay")
            : null;
          const baseTitle = remote
            ? `${kindLabel}: ${remote.host} — ${remote.path}${linkDetail ? ` (${linkDetail})` : ""}`
            : (tab.root ?? tab.name);
          const tabTitle = tab.dormant ? `${baseTitle} (${tx("Sleeping")})` : baseTitle;
          return (
            <div
              ref={(el) => {
                if (el) itemRefs.current.set(tab.label, el);
                else itemRefs.current.delete(tab.label);
              }}
              className={`${styles.item} ${tab.current ? styles.selected : ""} ${dragging === tab.label ? styles.dragging : ""} ${drop === index ? styles.dropBefore : ""} ${drop === tabs.length && index === tabs.length - 1 ? styles.dropAfter : ""}`}
              key={tab.label}
              data-project-tab={tab.label}
              data-dormant={tab.dormant ? "" : undefined}
              onPointerDown={(e) => {
                if (!(e.target as Element).closest('[role="tab"]')) return;
                cancelDrag.current = startPointerDrag(
                  e,
                  e.currentTarget,
                  { type: PROJECT_TAB_DRAG, payload: tab.label },
                  {
                    ghostContext: styles.tabs,
                    onStart: () => setDragging(tab.label),
                    onEnd: (dragged) => {
                      cancelDrag.current = undefined;
                      setDragging(null);
                      setDrop(null);
                      if (!dragged) return;
                      dragEnded.current = true;
                      window.setTimeout(() => {
                        dragEnded.current = false;
                      }, 0);
                    },
                  },
                );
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
              <button
                className={styles.tab}
                role="tab"
                aria-selected={tab.current}
                tabIndex={tab.current ? 0 : -1}
                title={tabTitle}
                onClick={(e) => {
                  // Mouse clicks leave focus on the clicked tab in the outgoing window, which would
                  // resurface its hover/focus controls when switching back later.
                  if (e.detail > 0) e.currentTarget.blur();
                  if (!dragEnded.current) run(executeAction("window.selectTab", tab.label));
                }}
                onKeyDown={(e) => {
                  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
                  e.preventDefault();
                  const next =
                    e.key === "Home"
                      ? 0
                      : e.key === "End"
                        ? tabs.length - 1
                        : (index + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
                  run(executeAction("window.selectTab", tabs[next]!.label));
                }}
              >
                {tab.dormant && <Icon name="moon" size={12} className={styles.dormantIcon} />}
                <span className={styles.name}>{tab.name}</span>
                {remote && (
                  <span
                    className={`${styles.remoteChip} ${relayed ? styles.remoteChipRelayed : ""}`}
                    data-remote-kind={remote.kind}
                    data-remote-relayed={relayed ? "" : undefined}
                  >
                    <Icon name={remote.kind === "iroh" ? "p2p" : "remote"} size={12} />
                    <span className={styles.remoteHost}>
                      {kindLabel} · {remote.host}
                    </span>
                  </span>
                )}
              </button>
              <IconButton
                icon="close"
                size="small"
                className={styles.close}
                title={tx`Close ${tab.name}`}
                onClick={() => run(executeAction("window.closeTab", tab.label))}
              />
              {!web && (
                <IconButton
                  icon="move-to-window"
                  size="small"
                  className={styles.detach}
                  title={tx`Move ${tab.name} to New Window`}
                  onClick={() => run(executeAction("window.detachTab", tab.label))}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
