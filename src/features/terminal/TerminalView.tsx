import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { shortcutLabel } from "@/platform/keymap";
import { writeClipboardText } from "@/platform/clipboard";
import { useFormFactor } from "@/platform/formFactor";
import { useProject } from "@/platform/project";
import { isRemoteWindow, projectLocation, useRemote } from "@/platform/remote";
import { EDITOR_TAB_MIME, toolWindowService } from "@/workbench/contributions";
import { ToolWindowHeader, useOwnToolWindowHeader } from "@/workbench/toolwindows/ToolWindows";
import { usePlatform } from "@/platform/platformInfo";
import { commands, isTauri } from "@/platform/ipc";
import { useTx } from "@/platform/i18n";
import { sshSessionConfigs, sshSessionName } from "@/platform/sshSessions";
import type { SshConfigValid } from "@/platform/remoteSettings";
import { useWorkflowSettings, workflowSettings } from "@/platform/workflowSettings";
import {
  Badge,
  Button,
  T,
  dropZoneAt,
  IconButton,
  Input,
  Menu,
  Popup,
  registerDropTarget,
  showContextMenu,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tabs,
  type DropEdge,
  type MenuItem,
  type TabItem,
} from "@/ui";
import {
  activateGroup,
  activeSession,
  getSession,
  groupDropIndex,
  groupTabs,
  layoutGroups,
  moveTab,
  moveTabToSplit,
  newTab,
  publishFocus,
  refitSessions,
  syncTerminalProject,
  renameTab,
  requestCloseSession,
  requestCloseTabs,
  selectTab,
  startDirectory,
  tabFullTitle,
  tabTitle,
  topRightGroup,
  useTerminals,
  waitForTerminalRestore,
  type GroupLayout,
  type TerminalTab,
} from "./store";
import { TERMINAL_TAB_MIME, cliEditorPayload, moveEditorToTerminal } from "./cli";
import { openTerminalFind, TerminalFindBar, useTerminalFind } from "./FindBar";
import { TerminalFontZoomIndicator } from "./TerminalFontZoomIndicator";
import { CompletionPopup } from "./CompletionPopup";
import styles from "./Terminal.module.css";

const TAB_PREFIX = "openidea-terminal";
const TAB_MIME = TERMINAL_TAB_MIME;

/** Session title and working directory, even when available space trims the label. */
function tabTooltip(tab: TerminalTab, sessions: Parameters<typeof tabTitle>[1]): string | undefined {
  const full = tabFullTitle(tab, sessions);
  const cwd = sessions?.[tab.session]?.cwd;
  if (full === tab.name) return cwd;
  return cwd ? `${full}\n${cwd}` : full;
}

function TerminalPane({ sessionKey, active, autofocus }: { sessionKey: string; active: boolean; autofocus: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const status = useTerminals((s) => s.sessions[sessionKey]?.status);

  // Hidden tabs stay unopened. xterm.open() under display:none measures a 0 cell
  // and the textarea never accepts input, even after the tab is shown.
  useLayoutEffect(() => {
    if (!active) return;
    const el = ref.current;
    const session = getSession(sessionKey);
    if (!el || !session) return;
    session.attach(el);
    return () => session.detach(el);
  }, [sessionKey, active]);

  return (
    <>
      <div
        ref={ref}
        className={clsx(styles.pane, (status === "exited" || status === "error") && styles.exited)}
        tabIndex={-1}
        data-autofocus={autofocus ? "" : undefined}
        onFocus={(e) => {
          // The tool window focuses the pane; hand focus on to xterm's textarea.
          if (e.target === e.currentTarget) getSession(sessionKey)?.focus();
        }}
        onContextMenu={(e) => paneMenu(e, sessionKey)}
      />
      {active && <TerminalFontZoomIndicator session={getSession(sessionKey)} />}
      {active && <CompletionPopup session={getSession(sessionKey)} />}
    </>
  );
}

function paneMenu(e: MouseEvent, key: string) {
  e.preventDefault();
  const session = getSession(key);
  if (!session) return;
  // Right-clicking focuses the terminal, like IDEA; otherwise the menu closing
  // restores focus to whatever was focused before it, often the editor.
  session.focus();
  if (rightClickPastes(e, workflowSettings().terminal.rightClickPaste)) {
    void session.pasteClipboard();
    return;
  }
  const exited = session.state.status === "exited" || session.state.status === "error";
  const mac = usePlatform.getState().os === "macos";
  const items: MenuItem[] = [
    { label: "Find in Terminal", icon: "search", shortcut: mac ? "⌘F" : undefined, run: () => openTerminalFind() },
    { kind: "action", action: "terminal.new" },
    ...(exited ? [{ label: "Restart Session", icon: "rerun", run: () => session.restart() }] : []),
    {
      label: "Close Session",
      icon: "close",
      run: () =>
        void requestCloseSession(key).then((closed) => {
          if (!closed) return;
          if (useTerminals.getState().tabs.length === 0) toolWindowService().hide("terminal");
          else requestAnimationFrame(() => activeSession()?.focus());
        }),
    },
    { kind: "separator" },
    {
      label: "Copy",
      icon: "copy",
      shortcut: mac ? "⌘C" : "Ctrl+Shift+C",
      disabled: !session.hasSelection,
      run: () => session.copySelection(),
    },
    {
      label: "Copy Working Directory",
      icon: "copy",
      disabled: !session.state.cwd,
      run: () => void writeClipboardText(session.state.cwd).catch(() => undefined),
    },
    {
      label: "Paste",
      shortcut: mac ? "⌘V" : "Ctrl+Shift+V",
      run: () => void session.pasteClipboard(),
    },
    {
      label: "Paste from History…",
      shortcut: shortcutLabel("tool.pasteFromHistory"),
      disabled: exited,
      run: () => session.pasteFromHistory(),
    },
    { label: "Select All", run: () => session.term.selectAll() },
    { kind: "separator" },
    { label: "Clear Buffer", shortcut: mac ? "⌘K" : undefined, run: () => session.clear() },
    { kind: "separator" },
    { kind: "action", action: "terminal.splitRight" },
    { kind: "action", action: "terminal.splitDown" },
  ];
  showContextMenu(e, items);
}

/** With Paste on right click on, a plain right-click pastes; Ctrl or Shift + right-click still opens the menu. */
export function rightClickPastes(e: { ctrlKey: boolean; shiftKey: boolean }, enabled: boolean): boolean {
  return enabled && !e.ctrlKey && !e.shiftKey;
}

/** The groups of a split window whose headers show its title and its buttons. */
interface Corners {
  title: string;
  actions: string;
}

function LayoutNode({ node, corners }: { node: GroupLayout; corners: Corners | null }) {
  if (typeof node === "string") return <TabGroup group={node} corners={corners} />;
  return (
    <SplitGroup orientation={node.orientation} className={styles.split} id={`terminal-split-${node.id}`}>
      {node.children.map((child, i) => {
        const id = typeof child === "string" ? child : child.id;
        return (
          <Fragment key={id}>
            {i > 0 && <SplitHandle />}
            <SplitPanel id={id} minSize={60} className={styles.splitPanel}>
              <LayoutNode node={child} corners={corners} />
            </SplitPanel>
          </Fragment>
        );
      })}
    </SplitGroup>
  );
}

function TerminalKeys({ sessionKey }: { sessionKey: string }) {
  const tx = useTx();
  const running = useTerminals((s) => s.sessions[sessionKey]?.status === "running");
  const searching = useTerminalFind((s) => s.open);
  if (!running || searching) return null;
  const send = (key: string) => void executeAction("terminal.sendKey", key);
  return (
    <div className={styles.keys} role="group" aria-label={tx("Terminal Keys")} onMouseDown={(e) => e.preventDefault()}>
      <Button size="small" onClick={() => send("Escape")}>
        <T>Esc</T>
      </Button>
      <Button size="small" onClick={() => send("Tab")}>
        <T>Tab</T>
      </Button>
      <Button size="small" onClick={() => send("Ctrl+C")}>
        <T>Ctrl+C</T>
      </Button>
      <IconButton icon="arrow-left" title="Left Arrow" onClick={() => send("ArrowLeft")} />
      <IconButton icon="arrow-up" title="Up Arrow" onClick={() => send("ArrowUp")} />
      <IconButton icon="arrow-down" title="Down Arrow" onClick={() => send("ArrowDown")} />
      <IconButton icon="arrow-right" title="Right Arrow" onClick={() => send("ArrowRight")} />
    </div>
  );
}

/** A tab group: its own header while the window is split, then its selected tab's terminal. */
function TabGroup({ group, corners }: { group: string; corners: Corners | null }) {
  const allTabs = useTerminals((s) => s.tabs);
  const selected = useTerminals((s) => s.selected[group] ?? null);
  const activeTab = useTerminals((s) => s.activeTab);
  const tabs = useMemo(() => groupTabs(allTabs, group), [allTabs, group]);
  const active = tabs.find((t) => t.id === activeTab);
  const phone = useFormFactor((s) => s.formFactor === "phone");

  // A tab dropped on this group, like an editor tab on a pane: an edge of the terminal
  // splits off a new group, the middle (and the header's empty part) joins at the end.
  // The strip, the innermost target, still picks the exact slot.
  const ref = useRef<HTMLDivElement>(null);
  const panelsRef = useRef<HTMLDivElement>(null);
  const [dropZone, setDropZone] = useState<DropEdge | "center" | null>(null);
  const focusRaf = useRef(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const zoneAt = (id: string, x: number, y: number): DropEdge | "center" | null => {
      const { tabs } = useTerminals.getState();
      const rect = panelsRef.current?.getBoundingClientRect();
      const zone = rect && y >= rect.top ? dropZoneAt(x, y, rect) : "center";
      if (zone === "center") return groupDropIndex(tabs, id, group) === null ? null : zone;
      const tab = tabs.find((t) => t.id === id);
      return tab && (tab.group !== group || groupTabs(tabs, group).length > 1) ? zone : null;
    };
    const editorZoneAt = (x: number, y: number): DropEdge | "center" => {
      const rect = panelsRef.current?.getBoundingClientRect();
      const zone = rect && y >= rect.top ? dropZoneAt(x, y, rect) : "center";
      return zone !== "center" && groupTabs(useTerminals.getState().tabs, group).length === 0 ? "center" : zone;
    };
    return registerDropTarget(el, {
      accepts: (type, data) =>
        type === TAB_MIME || (type === EDITOR_TAB_MIME && cliEditorPayload(data.payload) !== null),
      over: (data, x, y) =>
        setDropZone(data.type === EDITOR_TAB_MIME ? editorZoneAt(x, y) : zoneAt(data.payload, x, y)),
      leave: () => setDropZone(null),
      drop: (data, x, y) => {
        setDropZone(null);
        if (data.type === EDITOR_TAB_MIME) {
          const input = cliEditorPayload(data.payload);
          if (!input) return;
          const zone = editorZoneAt(x, y);
          void moveEditorToTerminal(input, zone === "center" ? { group } : { group, edge: zone });
          return;
        }
        const zone = zoneAt(data.payload, x, y);
        if (!zone) return;
        if (zone === "center") moveTab(data.payload, group, groupTabs(useTerminals.getState().tabs, group).length);
        else moveTabToSplit(data.payload, group, zone);
        focusActiveTab(focusRaf);
      },
    });
  }, [group]);

  return (
    <div ref={ref} className={styles.group}>
      {corners && (
        <ToolWindowHeader title={corners.title === group} actions={corners.actions === group} closeTarget={!!active}>
          <GroupTabs group={group} />
        </ToolWindowHeader>
      )}
      <div className={styles.output}>
        {active && <TerminalFindBar sessionKey={active.session} />}
        <div ref={panelsRef} className={styles.panels}>
          {dropZone && <div className={clsx(styles.dropZone, styles[`drop-${dropZone}`])} />}
          {tabs.map((t) => (
            <div
              key={t.id}
              role="tabpanel"
              id={`${TAB_PREFIX}-panel-${t.id}`}
              aria-labelledby={`${TAB_PREFIX}-tab-${t.id}`}
              className={styles.panel}
              hidden={t.id !== selected}
            >
              <TerminalPane sessionKey={t.session} active={t.id === selected} autofocus={t.id === activeTab} />
            </div>
          ))}
        </div>
        {phone && active && <TerminalKeys sessionKey={active.session} />}
      </div>
    </div>
  );
}

function RenamePopup({ tab, anchor, onClose }: { tab: TerminalTab; anchor: Element; onClose: () => void }) {
  const [value, setValue] = useState(() => tabTitle(tab, useTerminals.getState().sessions));
  return (
    <Popup open anchor={anchor} onClose={onClose} placement="bottom-start" aria-label="Rename tab" trapFocus>
      <form
        className={styles.rename}
        onSubmit={(e) => {
          e.preventDefault();
          renameTab(tab.id, value);
          onClose();
        }}
      >
        <Input
          data-autofocus=""
          aria-label="Tab name"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
        />
      </form>
    </Popup>
  );
}

export function TerminalView() {
  const layout = useTerminals((s) => s.layout);
  const root = useProject((s) => s.project?.root);
  const remoteSession = useRemote((s) => s.session);
  const scope = projectLocation(root);
  const rootRef = useRef<HTMLDivElement>(null);
  const split = typeof layout !== "string";
  // Split, each group shows a header of its own, as in IDEA.
  useOwnToolWindowHeader(split);

  // Showing an empty terminal window opens a "Local" tab, like IDEA. The window stays
  // mounted while hidden, so wait until it takes space again (not right after the last
  // tab closed and hid it).
  useEffect(() => {
    const el = rootRef.current;
    if (!root || !el) return;
    let alive = true;
    const ensureTab = () => {
      if (!alive || el.clientHeight <= 0) return;
      // Restore this project's tabs once the pane is actually visible. A project
      // switch while the runtime is loaded restores from the project subscription.
      syncTerminalProject(root, scope);
      if (useTerminals.getState().tabs.length === 0) {
        if (isRemoteWindow()) {
          void waitForTerminalRestore().then(() => {
            if (!alive || el.clientHeight <= 0 || useProject.getState().project?.root !== root) return;
            if (useTerminals.getState().tabs.length === 0) newTab(startDirectory(root));
            refitSessions();
          });
          return;
        }
        newTab(startDirectory(root));
      }
      // Sessions created while this window was hidden open once it actually has a box.
      refitSessions();
    };
    ensureTab();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(ensureTab);
    ro.observe(el);
    return () => {
      alive = false;
      ro.disconnect();
    };
  }, [root, scope, remoteSession]);

  return (
    <div
      ref={rootRef}
      className={styles.root}
      onFocusCapture={(e) => publishFocus(!!(e.target as Element).closest?.("[data-terminal-session]"))}
      onBlurCapture={() => publishFocus(false)}
    >
      <LayoutNode
        node={layout}
        corners={split ? { title: layoutGroups(layout)[0]!, actions: topRightGroup(layout) } : null}
      />
    </div>
  );
}

let shellList: Promise<string[]> | null = null;

/** Installed shells, looked up once. */
function availableShells(): Promise<string[]> {
  if (!isTauri()) return Promise.resolve([]);
  shellList ??= commands.termAvailableShells().catch(() => {
    shellList = null;
    return [];
  });
  return shellList;
}

/** The saved SSH connections, one click each; "SSH Session…" below them leads to editing. */
export function sshItems(configs: readonly SshConfigValid[]): MenuItem[] {
  return configs
    .filter((c) => c.host.trim())
    .map((c) => ({
      kind: "action",
      action: "ssh.startSession",
      arg: c.id,
      label: sshSessionName(c),
      verbatim: true,
    }));
}

/** "zsh", or "bash (/opt/homebrew/bin/bash)" when several shells share a name. */
export function shellItems(paths: string[]): MenuItem[] {
  const name = (p: string) =>
    p
      .split(/[\\/]/)
      .pop()!
      .replace(/\.exe$/i, "");
  return paths.map((p) => ({
    kind: "action",
    action: "terminal.newPredefinedSession",
    arg: p,
    label: paths.filter((q) => name(q) === name(p)).length > 1 ? `${name(p)} (${p})` : name(p),
    verbatim: true,
    icon: "",
  }));
}

/** Session tabs shown in the tool window header while it isn't split: "Local ×  +  ▾". */
export function TerminalTabs() {
  const group = useTerminals((s) => layoutGroups(s.layout)[0]!);
  return <GroupTabs group={group} />;
}

/** Focuses the active tab's terminal once the panes have (re-)mounted. */
function focusActiveTab(raf: { current: number }) {
  cancelAnimationFrame(raf.current);
  raf.current = requestAnimationFrame(() => activeSession()?.focus());
}

/** A tab group's session tabs. */
function GroupTabs({ group }: { group: string }) {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  // tabTitle and tabFullTitle also depend on settings when the PTY is idle.
  useWorkflowSettings((s) => s.terminal.appTitleAsTabName);
  useWorkflowSettings((s) => s.terminal.keepSshTabName);
  const allTabs = useTerminals((s) => s.tabs);
  const selected = useTerminals((s) => s.selected[group] ?? null);
  const sessions = useTerminals((s) => s.sessions);
  const split = useTerminals((s) => typeof s.layout !== "string");
  const tabs = useMemo(() => groupTabs(allTabs, group), [allTabs, group]);
  const [renaming, setRenaming] = useState<{ id: string; anchor: Element } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [connections, setConnections] = useState<SshConfigValid[]>([]);
  useEffect(() => {
    if (!menuOpen) return;
    let live = true;
    void sshSessionConfigs().then(
      (configs) => live && setConnections(configs),
      () => live && setConnections([]),
    );
    return () => {
      live = false;
    };
  }, [menuOpen]);
  const [shells, setShells] = useState<string[]>([]);
  const menuRef = useRef<HTMLButtonElement>(null);
  const focusRaf = useRef(0);
  const tx = useTx();

  const items: TabItem[] = tabs.map((t) => {
    const session = sessions[t.session];
    const status = session?.status;
    const dead = status === "exited" || status === "error";
    // Running / done marker (#2233): a command at work spins, a finished one
    // shows a filled dot, an idle shell at the prompt shows none. Nor does a
    // program waiting for input, such as an agent CLI between turns (#3831):
    // by its own progress report (OSC 9;4), else by whether it keeps drawing.
    const busy = !!session?.working || status === "starting";
    const mark = busy ? (
      <Spinner size={10} variant="spokes" label={tx("Running")} />
    ) : dead ? (
      <Badge dot tone={status === "error" ? "danger" : "neutral"}>
        {status === "error" ? "Failed" : "Exited"}
      </Badge>
    ) : session?.unseenDone ? (
      // A finished command not seen yet (#3712): clears when the tab is focused
      // or opened from its notification.
      <Badge dot tone="accent">
        {tx("Finished")}
      </Badge>
    ) : null;
    return {
      id: t.id,
      label: tabTitle(t, sessions, tx),
      verbatim: true,
      closable: true,
      italic: dead,
      color: dead ? "var(--fg-subtle)" : undefined,
      tooltip: tabTooltip(t, sessions),
      trailing: mark ?? undefined,
    };
  });

  const closeTabs = async (ids: string[]) => {
    if (!(await requestCloseTabs(ids))) return;
    if (useTerminals.getState().tabs.length === 0) toolWindowService().hide("terminal");
    else focusActiveTab(focusRaf);
  };
  const onClose = (id: string) => closeTabs([id]);

  const tabMenu = (id: string, e: MouseEvent) => {
    e.preventDefault();
    const anchor = (e.currentTarget as Element) ?? null;
    const others = tabs.length > 1;
    showContextMenu(e, [
      { label: "Rename Session…", icon: "edit", run: () => setRenaming({ id, anchor }) },
      { kind: "action", action: "terminal.moveToEditor", arg: id },
      { kind: "separator" },
      // IDEA's content tab menu: Close Tab, Close All Tabs, Close Other Tabs.
      { label: "Close Tab", icon: "close", run: () => void onClose(id) },
      { label: "Close All Tabs", run: () => void closeTabs(tabs.map((t) => t.id)) },
      {
        label: "Close Other Tabs",
        disabled: !others,
        run: () => void closeTabs(tabs.filter((x) => x.id !== id).map((t) => t.id)),
      },
      { kind: "separator" },
      // IDEA's tool window splits: each part gets its own tabs.
      { kind: "action", action: "terminal.splitRight", arg: id },
      ...(others ? [{ kind: "action" as const, action: "terminal.splitAndMoveRight", arg: id }] : []),
      { kind: "action", action: "terminal.splitDown", arg: id },
      ...(others ? [{ kind: "action" as const, action: "terminal.splitAndMoveDown", arg: id }] : []),
      ...(split ? [{ kind: "action" as const, action: "terminal.unsplit", arg: group }] : []),
    ]);
  };

  const renameTarget = renaming && tabs.find((t) => t.id === renaming.id);
  const sessionItems: MenuItem[] = [
    ...shellItems(shells),
    ...sshItems(connections),
    { kind: "action", action: "ssh.startSession", label: "SSH Session…" },
    { kind: "separator" },
    { kind: "action", action: "file.settings", arg: "tools.terminal", label: "Settings", icon: "settings" },
  ];

  return (
    <div
      className={styles.tabs}
      onDoubleClick={(e) => {
        const tabEl = (e.target as Element).closest?.<HTMLElement>("[role=tab]");
        const id = tabEl?.id.startsWith(`${TAB_PREFIX}-tab-`) ? tabEl.id.slice(`${TAB_PREFIX}-tab-`.length) : null;
        if (tabEl && id) {
          cancelAnimationFrame(focusRaf.current);
          setRenaming({ id, anchor: tabEl });
        }
      }}
    >
      <Tabs
        variant="compact"
        layout="fit"
        className={styles.tabStrip}
        aria-label="Terminal sessions"
        items={items}
        activeId={selected}
        onSelect={(id) => {
          selectTab(id);
          focusActiveTab(focusRaf);
        }}
        onClose={(id) => void onClose(id)}
        onContextMenu={tabMenu}
        panelIdPrefix={TAB_PREFIX}
        dnd={{
          type: TAB_MIME,
          payload: (id) => id,
          onDrop: (id, index) => {
            moveTab(id, group, index);
            focusActiveTab(focusRaf);
          },
          accepts: (data) => data.type === EDITOR_TAB_MIME && cliEditorPayload(data.payload) !== null,
          onExternalDrop: (data, index) => {
            const input = cliEditorPayload(data.payload);
            if (input) void moveEditorToTerminal(input, { group, index });
          },
        }}
        trailing={
          <div className={styles.tabActions}>
            {phone && selected && (
              <IconButton
                icon="search"
                size="small"
                title="Find in Terminal"
                onClick={() => {
                  activateGroup(group);
                  openTerminalFind();
                }}
              />
            )}
            {/* New Tab and the menu's actions go to this group. */}
            <IconButton
              icon="plus"
              size="small"
              action="terminal.new"
              title="New Tab"
              onClick={() => activateGroup(group)}
            />
            <IconButton
              ref={menuRef}
              icon="toolbar-expand"
              size="small"
              title="New Predefined Session"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => {
                if (!menuOpen) {
                  activateGroup(group);
                  void availableShells().then(setShells);
                }
                setMenuOpen((v) => !v);
              }}
            />
            <Menu
              open={menuOpen}
              anchor={menuRef}
              items={sessionItems}
              aria-label={tx("New Predefined Session")}
              onClose={() => setMenuOpen(false)}
            />
          </div>
        }
      />
      {renaming && renameTarget && (
        <RenamePopup tab={renameTarget} anchor={renaming.anchor} onClose={() => setRenaming(null)} />
      )}
    </div>
  );
}
