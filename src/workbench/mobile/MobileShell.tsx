/**
 * The workbench on a phone: one page at a time above a bottom bar, instead of
 * tool window stripes and side panels around the editor. Pages are the
 * registered tool windows themselves (`ToolWindowView`, header and all) and the
 * editor area; More lists the pages without a place in the bar.
 */
import {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { flushSync } from "react-dom";
import clsx from "clsx";
import { T } from "@/ui/T";
import { Icon } from "@/ui";
import { backFromPopup, isPopupOpen, topPopupElement } from "@/ui/popupState";
import { installSwipe, isIOSDevice } from "@/ui/swipe";
import { dismissPhoneSurface, phoneDetail } from "@/ui/phoneMotion";
import { installAndroidPredictiveBack } from "@/phone/androidEvents";
import { triggerHaptic } from "@/platform/haptics";
import { tx } from "@/platform/i18n";
import { executeAction } from "@/platform/actions";
import { Balloons } from "../Notifications";
import { EditorArea } from "../EditorArea";
import { ProjectButton, TitleItem, VcsFallback } from "../TitleBar";
import { useToolbarLabelWidth } from "../toolbarLabelWidth";
import { useContributions, type ToolWindowContribution } from "../contributions";
import { showToolWindow } from "../toolwindows/store";
import { ToolWindowAsPage, ToolWindowView, useToolWindowPageNavs } from "../toolwindows/ToolWindows";
import { toolWindowTitle } from "../toolwindows/title";
import { toolWindowApplies, useToolWindowAvailability } from "../toolwindows/availability";
import {
  GIT_VIEWS,
  installMobileShellFollow,
  PAGE_OF_TOOL_WINDOW,
  PhoneControls,
  popEditor,
  setMobilePage,
  toolWindowOfPage,
  useMobileShell,
  type GitView,
  type MobilePage,
} from "./store";
import {
  compareSlots,
  isTabSlot,
  MAX_TABS,
  moveTab,
  setEditingTabs,
  toggleTab,
  useMobileTabs,
  type TabSlot,
} from "./tabs";
import { startDeferredFeatures } from "./deferredFeatures";
import styles from "./MobileShell.module.css";

interface Tab {
  page: MobilePage;
  label: string;
  icon: string;
  /** The tool window whose badge the tab shows. */
  badgeOf?: ToolWindowContribution;
}

const PAGE_TOOL_WINDOW: Partial<Record<MobilePage, string>> = { agents: "agents", database: "database" };

function Badge({ tw }: { tw: ToolWindowContribution }) {
  const value = tw.useBadge!();
  if (value == null || value === 0) return null;
  return <span className={styles.badge}>{value}</span>;
}

function TabButton({
  tab,
  current,
  editing,
  dragged,
  shift,
}: {
  tab: Tab;
  current: boolean;
  editing: boolean;
  dragged: boolean;
  shift: number;
}) {
  const tw = tab.badgeOf;
  const movable = editing && tab.page !== "more";
  return (
    <button
      type="button"
      className={clsx(styles.tab, movable && styles.tabMovable, dragged && styles.tabDragged)}
      style={shift ? { translate: `${shift * 100}% 0` } : undefined}
      data-tab={movable ? tab.page : undefined}
      aria-current={current ? "page" : undefined}
      onClick={() => {
        if (editing) return;
        if (!current) triggerHaptic("selection");
        if (isTabSlot(tab.page)) openDestination(tab.page);
        else setMobilePage(tab.page);
      }}
    >
      <span className={styles.tabIcon}>
        <Icon name={tab.icon} size={22} />
        {tw?.useBadge && <Badge key={tw.id} tw={tw} />}
      </span>
      <span className={styles.tabLabel}>{tab.label}</span>
    </button>
  );
}

/** How far from the screen's left edge a touch starts the back swipe, as iOS's own. */
const EDGE_SWIPE_WIDTH = 20;

const asTab = (d: Destination): Tab => ({ page: d.slot, label: d.label, icon: d.icon, badgeOf: d.badgeOf });

/**
 * The bottom bar; while More edits it (Edit Tab Bar, or a long press on the bar) its tabs
 * (all but More) drag to a new place.
 */
function TabBar({ tabs, current, editing }: { tabs: Tab[]; current: MobilePage; editing: boolean }) {
  const drag = useRef<{
    pointer: number;
    startX: number;
    width: number;
    from: number;
    to: number;
    tab: HTMLElement;
  } | null>(null);
  const [preview, setPreview] = useState<{ from: number; to: number } | null>(null);
  const end = () => {
    drag.current?.tab.style.removeProperty("translate");
    drag.current = null;
    setPreview(null);
  };
  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (drag.current) return end();
    const tab = (e.target as Element).closest<HTMLElement>("[data-tab]");
    if (!editing || !tab || e.button !== 0 || !e.isPrimary) return;
    const from = tabs.findIndex((item) => item.page === tab.dataset.tab);
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = {
      pointer: e.pointerId,
      tab,
      from,
      to: from,
      startX: e.clientX,
      width: tab.getBoundingClientRect().width,
    };
    setPreview({ from, to: from });
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointer) return;
    // Keep the grabbed spot under the finger. Only the neighbours animate into their new places.
    const offset = Math.max(-d.from * d.width, Math.min((tabs.length - 2 - d.from) * d.width, e.clientX - d.startX));
    d.tab.style.translate = `${offset}px 0`;
    const to = d.from + Math.round(offset / d.width);
    if (d.to !== to) {
      d.to = to;
      setPreview({ from: d.from, to });
    }
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointer) return;
    const order = useMobileTabs.getState().tabs as MobilePage[];
    const from = d.tab.dataset.tab as MobilePage | undefined;
    const to = tabs[d.to]?.page;
    if (editing && from && to && from !== to) moveTab(order.indexOf(from), order.indexOf(to));
    end();
  };
  return (
    <nav
      className={clsx(styles.tabBar, editing && styles.tabBarEditing)}
      aria-label={tx("Tool Windows")}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onLostPointerCapture={end}
      onPointerCancel={end}
      // A long press on the bar edits it (on More).
      onContextMenu={(e) => {
        e.preventDefault();
        triggerHaptic("longPress");
        setMobilePage("more");
        setEditingTabs(true);
      }}
    >
      {tabs.map((tab, i) => (
        <TabButton
          key={tab.page}
          tab={tab}
          current={tab.page === current}
          editing={editing}
          dragged={preview?.from === i}
          shift={
            preview && i > preview.from && i <= preview.to ? -1 : preview && i < preview.from && i >= preview.to ? 1 : 0
          }
        />
      ))}
    </nav>
  );
}

function toolWindowOfGit(): string | null {
  const windows = useContributions.getState().toolWindows;
  return toolWindowOfPage("git", useMobileShell.getState().gitView, (id) => windows.has(id));
}

/** A page the bar or More can open: a built-in page or a tool window. */
interface Destination {
  slot: TabSlot;
  label: string;
  icon: string;
  badgeOf?: ToolWindowContribution;
}

function openDestination(slot: TabSlot) {
  const id = slot.startsWith("tool:")
    ? slot.slice("tool:".length)
    : slot === "git"
      ? toolWindowOfGit()
      : PAGE_TOOL_WINDOW[slot];
  if (id) showToolWindow(id, slot.startsWith("tool:"));
  setMobilePage(slot);
}

function MorePage({ destinations }: { destinations: Destination[] }) {
  const tabs = useMobileTabs((s) => s.tabs);
  const editing = useMobileTabs((s) => s.editing);
  const [full, setFull] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (editing && list.current) list.current.scrollTop = 0;
  }, [editing]);
  // Editing shows the pages in the bar too, to take them off.
  const shown = editing ? destinations : destinations.filter((d) => !tabs.includes(d.slot));
  return (
    <div ref={list} className={styles.more}>
      {editing && (
        <div className={styles.moreHead}>
          <p className={clsx(styles.editHint, full && styles.editHintFull)}>
            {tx`Choose up to ${MAX_TABS} pages for the tab bar. Drag tabs to reorder them.`}
          </p>
          <button type="button" className={styles.editLink} onClick={() => setEditingTabs(false)}>
            <T>Done</T>
          </button>
        </div>
      )}
      <div className={styles.grid}>
        {shown.map((d) => {
          const pinned = tabs.includes(d.slot);
          return (
            <button
              key={d.slot}
              type="button"
              className={clsx(styles.tile, editing && pinned && styles.tilePinned)}
              aria-pressed={editing ? pinned : undefined}
              onClick={() => (editing ? setFull(!toggleTab(d.slot)) : openDestination(d.slot))}
            >
              <span className={styles.tileIcon}>
                <Icon name={d.icon} size={22} />
                {editing ? (
                  <span className={clsx(styles.tileMark, pinned && styles.tileMarkOn)} aria-hidden="true">
                    <Icon name={pinned ? "check" : "plus"} size={10} />
                  </span>
                ) : (
                  d.badgeOf?.useBadge && <Badge tw={d.badgeOf} />
                )}
              </span>
              <span className={styles.tileLabel}>{d.label}</span>
            </button>
          );
        })}
      </div>
      {!editing && (
        <button
          type="button"
          className={styles.editLink}
          onClick={() => {
            setFull(false);
            setEditingTabs(true);
          }}
        >
          <T>Edit Tab Bar</T>
        </button>
      )}
    </div>
  );
}

function GitSwitcher({ windows, view }: { windows: Map<string, ToolWindowContribution>; view: GitView }) {
  const shown = GIT_VIEWS.filter((id) => windows.has(id));
  if (shown.length < 2) return null;
  return (
    <div className={styles.segments} role="tablist" aria-label="Git">
      {shown.map((id) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={id === view}
          className={styles.segment}
          onClick={() => {
            useMobileShell.setState({ gitView: id });
            showToolWindow(id);
          }}
        >
          {id === "git" ? tx("Log") : toolWindowTitle(windows.get(id)!)}
        </button>
      ))}
    </div>
  );
}

export function MobileShell() {
  const phone = useContext(PhoneControls);
  const banners = useContributions((s) => s.workbenchBanners);
  const { page, gitView, returnTo } = useMobileShell();
  const windows = useContributions((s) => s.toolWindows);
  const branchWidget = useContributions((s) => s.titleItems.get("vcs.branch"));
  const current = toolWindowOfPage(page, gitView, (id) => windows.has(id));
  const nav = useToolWindowPageNavs((s) => (current && page !== "editor" ? s.navs.get(current) : undefined));
  // Tool windows stay mounted once shown, so a page keeps its state when the user comes back.
  const [visited, setVisited] = useState<string[]>([]);
  const [switchers, setSwitchers] = useState<HTMLDivElement | null>(null);
  useToolbarLabelWidth(phone ? null : switchers);
  if (current && windows.has(current) && !visited.includes(current)) setVisited([...visited, current]);

  useEffect(() => installMobileShellFollow(), []);
  const pinned = useMobileTabs((s) => s.tabs);
  // Tool windows on the bar or on screen; More needs them all.
  const wanted = [page, ...pinned].filter((t) => t.startsWith("tool:")).map((t) => t.slice("tool:".length));
  const wantedKey = page === "more" ? null : wanted.join(" ");
  useEffect(() => {
    if (wantedKey === null) {
      // Yield a frame so tapping More paints immediately before registering deferred features.
      const timer = window.setTimeout(() => startDeferredFeatures(), 40);
      return () => window.clearTimeout(timer);
    }
    for (const id of wantedKey.split(" ").filter(Boolean)) startDeferredFeatures(id);
  }, [wantedKey]);

  const titled = (id: string, fallback: string) => {
    const tw = windows.get(id);
    return tw ? toolWindowTitle(tw) : tx(fallback);
  };
  const unavailable = useToolWindowAvailability((s) => s.unavailable);
  const destinations: Destination[] = [
    windows.has("agents") && {
      slot: "agents",
      label: titled("agents", "Agents"),
      icon: "toolwindow-agents",
      badgeOf: windows.get("agents"),
    },
    { slot: "editor", label: tx("Editor"), icon: "file-code" },
    GIT_VIEWS.some((id) => windows.has(id)) && {
      slot: "git",
      label: "Git",
      icon: "toolwindow-git",
      badgeOf: windows.get("commit"),
    },
    windows.has("database") && { slot: "database", label: titled("database", "Database"), icon: "toolwindow-database" },
    ...[...windows.values()]
      .filter((tw) => !(tw.id in PAGE_OF_TOOL_WINDOW) && (toolWindowApplies(tw, unavailable) || tw.id === current))
      .map((tw): Destination => ({ slot: `tool:${tw.id}`, label: toolWindowTitle(tw), icon: tw.icon, badgeOf: tw })),
  ].filter((d): d is Destination => !!d);
  const bySlot = new Map(destinations.map((d) => [d.slot, d]));
  destinations.sort(compareSlots);
  const tabs: Tab[] = [
    ...pinned.flatMap((item): Tab[] => {
      const d = bySlot.get(item);
      return d ? [asTab(d)] : [];
    }),
    { page: "more", label: tx("More"), icon: "more-horizontal" },
  ];
  // A page off the bar is reached from More, and leads back there.
  const offBar = isTabSlot(page) && !pinned.includes(page);
  const editing = useMobileTabs((s) => s.editing);
  useEffect(() => {
    if (editing && page !== "more") setEditingTabs(false);
  }, [editing, page]);
  const goToMore = useCallback(() => setMobilePage("more"), []);
  const back = nav?.back ?? (returnTo ? popEditor : offBar ? goToMore : undefined);
  // Android's Back and iOS's swipe from the left edge: the top popup, then editing the bar, then the page.
  const goBack = useEffectEvent((): boolean => {
    if (phone?.covered) return false;
    if (backFromPopup()) return true;
    if (editing) {
      setEditingTabs(false);
      return true;
    }
    if (!back) return false;
    back();
    return true;
  });
  const canGoBack = useEffectEvent(() => !phone?.covered && (isPopupOpen() || (!editing && !!back)));
  useEffect(() => {
    const onAndroidBack = (event: Event) => {
      if (goBack()) event.preventDefault();
    };
    window.addEventListener("openidea:android-back", onAndroidBack);
    return () => window.removeEventListener("openidea:android-back", onAndroidBack);
  }, []);
  const active = useRef<HTMLDivElement>(null);
  const previous = useRef(page);
  const behind = returnTo ? toolWindowOfPage(returnTo, gitView, (id) => windows.has(id)) : null;
  // Keep More mounted through both levels of More → tool → editor.
  const shownPage = returnTo ?? page;
  const tabPage = isTabSlot(shownPage) && !pinned.includes(shownPage) ? "more" : shownPage;
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = page;
    const el = active.current;
    // Only a push has direction. Switching tabs and revealing the page after a swipe are immediate.
    if (!el || page === "editor" || from !== "more" || !offBar) return;
    el.dataset.entering = "";
    const clear = (event?: AnimationEvent) => {
      if (!event || event.target === el) el.removeAttribute("data-entering");
    };
    el.addEventListener("animationend", clear);
    el.addEventListener("animationcancel", clear);
    return () => {
      clear();
      el.removeEventListener("animationend", clear);
      el.removeEventListener("animationcancel", clear);
    };
  }, [page, offBar]);
  useEffect(() => {
    const resolveBackTarget = () => {
      if (!canGoBack()) return null;
      const layer = isPopupOpen() ? topPopupElement() : active.current;
      if (!layer) return null;
      const detail = phoneDetail(layer);
      if (detail) return detail;
      if (layer === active.current) return layer;
      return layer.matches("[data-phone-sheet='page']") ? layer.closest<HTMLElement>("[data-dialog-backdrop]") : null;
    };
    const updateParallax = (progress: number) => {
      const container = active.current?.parentElement;
      if (!container) return;
      if (progress > 0) container.style.setProperty("--swipe-progress", progress.toFixed(3));
      else container.style.removeProperty("--swipe-progress");
    };
    if (!isIOSDevice()) {
      return installAndroidPredictiveBack({
        canGoBack,
        target: resolveBackTarget,
        onProgress: updateParallax,
      });
    }
    return installSwipe(window, {
      axis: "x",
      accept: (touch, event) =>
        touch.clientX <= EDGE_SWIPE_WIDTH &&
        canGoBack() &&
        !(event.target as Element).closest("nav, input, textarea, select, [role=slider]"),
      target: resolveBackTarget,
      onProgress: updateParallax,
      // Commit the pop before the browser can paint the outgoing page back at x = 0.
      complete: () => {
        triggerHaptic("selection");
        flushSync(() => goBack());
      },
    });
  }, []);

  return (
    <div className={clsx(styles.shell, nav && styles.detail, phone && styles.paired)} data-mobile-shell="">
      {nav ? (
        // A tool window at a sub-page: the top bar is its navigation bar.
        <header className={clsx(styles.appBar, styles.navBar)}>
          <button
            type="button"
            className={styles.iconButton}
            aria-label={tx("Back")}
            onClick={() => dismissPhoneSurface(active.current, nav.back, true)}
          >
            <Icon name="chevron-left" size={22} />
          </button>
          <div className={styles.navTitle}>
            <span className={styles.navTitleText}>{nav.title}</span>
            {nav.detail && <span className={styles.navDetail}>{nav.detail}</span>}
          </div>
          <div className={styles.navActions}>
            {current === "agents" && phone?.project}
            {nav.actions}
          </div>
        </header>
      ) : (
        <header className={styles.appBar}>
          {offBar || returnTo ? (
            <button
              type="button"
              className={styles.iconButton}
              aria-label={tx("Back")}
              onClick={returnTo ? back : () => back && dismissPhoneSurface(active.current, back, true)}
            >
              <Icon name="chevron-left" size={22} />
            </button>
          ) : null}
          <div ref={setSwitchers} className={styles.switchers}>
            {phone?.project ?? <ProjectButton />}
            {branchWidget ? <TitleItem item={branchWidget} /> : <VcsFallback />}
          </div>
          <button
            type="button"
            className={styles.iconButton}
            aria-label={tx("Search Everywhere")}
            onClick={() => void executeAction("navigate.searchEverywhere")}
          >
            <Icon name="search" size={20} />
          </button>
          <button
            type="button"
            className={styles.iconButton}
            aria-label={tx("Settings")}
            onClick={() => void executeAction("file.settings")}
          >
            <Icon name="settings" size={20} />
          </button>
        </header>
      )}
      {phone && [...banners.values()].map(({ id, component: Banner }) => <Banner key={id} />)}
      {phone?.notices}
      {page === "git" && <GitSwitcher windows={windows} view={gitView} />}
      <ToolWindowAsPage.Provider value={true}>
        <main className={styles.pages}>
          <div ref={page === "editor" ? active : null} className={styles.page} hidden={page !== "editor"}>
            <EditorArea />
          </div>
          {visited.map((id) => {
            const tw = windows.get(id);
            return tw ? (
              <div
                key={id}
                ref={id === current ? active : null}
                className={clsx(styles.page, id === behind && styles.behind)}
                hidden={id !== current}
                inert={id !== current}
                aria-hidden={id !== current}
              >
                <ToolWindowView tw={tw} hidden={id !== current} />
              </div>
            ) : null;
          })}
          {tabPage === "more" && (
            <div
              ref={page === "more" ? active : null}
              className={clsx(styles.page, (returnTo ? returnTo === "more" : offBar) && styles.behind)}
              hidden={page !== "more"}
              inert={page !== "more"}
              aria-hidden={page !== "more"}
            >
              <MorePage destinations={destinations} />
            </div>
          )}
          <Balloons />
        </main>
      </ToolWindowAsPage.Provider>
      {!nav && <TabBar tabs={tabs} current={tabPage} editing={editing} />}
    </div>
  );
}
