import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { onActionExecuted } from "@/platform/actions";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { setLocale } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { ContextMenuHost, hideContextMenu } from "@/ui/Menu";
import { registerStatusItem, registerToolWindow, type StatusItemContribution } from "./contributions";
import { orderStatusItems, StatusBar, TaskStatus } from "./StatusBar";
import { orderTitleItems } from "./TitleBar";
import { setTabColorOverride, tabColorVars } from "./tabColors";
import { Balloons, NOTIFICATIONS_TOOL_WINDOW, notificationActions, NotificationsToolWindow } from "./Notifications";
import {
  BALLOON_TIMEOUT,
  canSuppress,
  clearNotifications,
  installNotifyEvents,
  STICKY_BALLOON_TIMEOUT,
  notify,
  useNotifications,
} from "./notificationStore";
import { installTaskEvents, useTasks } from "./tasks";
import { ToolWindowLayout, ToolWindowStripe } from "./toolwindows/ToolWindows";
import { installToolWindowActions } from "./toolwindows/actions";
import {
  isToolWindowVisible,
  loadToolWindowLayout,
  showToolWindow,
  slotOfId,
  toggleMaximizeToolWindow,
  useToolWindowLayout,
  type SlotRecord,
} from "./toolwindows/store";

const NO_SLOTS: SlotRecord = {
  left: null,
  "left-split": null,
  bottom: null,
  "bottom-split": null,
  right: null,
  "right-split": null,
};

const item = (id: string, align: "left" | "right", priority: number): StatusItemContribution => ({
  id,
  align,
  priority,
  component: () => <span>{id}</span>,
});

describe("status bar ordering", () => {
  it("puts higher priorities closer to the window edges", () => {
    const { left, right } = orderStatusItems([
      item("a", "left", 1),
      item("b", "left", 5),
      item("c", "right", 5),
      item("d", "right", 1),
      item("e", "right", 3),
    ]);
    expect(left.map((i) => i.id)).toEqual(["b", "a"]);
    expect(right.map((i) => i.id)).toEqual(["d", "e", "c"]);
  });

  it("renders registered items in order", () => {
    const disposers = [
      registerStatusItem(item("caret", "right", 20)),
      registerStatusItem(item("memory", "right", 60)),
      registerStatusItem(item("crumbs", "left", 0)),
      registerStatusItem(item("encoding", "right", 40)),
    ];
    render(<StatusBar />);
    const ids = [...document.querySelectorAll("[data-status-item]")].map((el) => el.getAttribute("data-status-item"));
    expect(ids).toEqual(["crumbs", "caret", "encoding", "memory"]);
    disposers.forEach((d) => d());
  });

  it("title items sort by priority within each side", () => {
    const C = () => null;
    const { left, right } = orderTitleItems([
      { id: "x", align: "right", priority: 10, component: C },
      { id: "y", align: "right", priority: 0, component: C },
      { id: "z", align: "left", priority: 0, component: C },
    ]);
    expect(left.map((i) => i.id)).toEqual(["z"]);
    expect(right.map((i) => i.id)).toEqual(["y", "x"]);
  });
});

describe("background tasks", () => {
  it("tracks task events and shows the current task", () => {
    vi.useFakeTimers();
    const uninstall = installTaskEvents();
    const dispose = registerStatusItem({ id: "workbench.tasks", align: "right", priority: 0, component: TaskStatus });
    render(<StatusBar />);
    act(() => {
      emitLocalIdeEvent({
        type: "task",
        id: 6,
        title: "Publish Diagnostics",
        message: null,
        fraction: null,
        done: false,
        cancellable: false,
      });
      emitLocalIdeEvent({
        type: "task",
        id: 7,
        title: "Building index",
        message: null,
        fraction: 0.5,
        done: false,
        cancellable: false,
      });
    });
    expect(screen.queryByText("Building index")).toBeNull();
    act(() => {
      emitLocalIdeEvent({
        type: "task",
        id: 6,
        title: "Publish Diagnostics",
        message: null,
        fraction: 1,
        done: true,
        cancellable: false,
      });
      vi.advanceTimersByTime(600);
    });
    expect(screen.queryByText("Publish Diagnostics")).toBeNull();
    expect(screen.getByText("Building index")).toBeInTheDocument();
    expect(screen.getAllByRole("progressbar")[0]).toHaveAttribute("aria-valuenow", "50");
    act(() => emitLocalIdeEvent({ type: "indexState", indexing: true, files: 10, symbols: 20 }));
    expect(useTasks.getState().tasks).toHaveLength(2);
    dispose();
    uninstall();
    useTasks.setState({ tasks: [], indexing: null });
    vi.useRealTimers();
  });
});

describe("notifications", () => {
  afterEach(() => {
    clearNotifications();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("shows balloons; info auto-dismisses, errors stay", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    render(<Balloons />);
    act(() => {
      notify({ level: "info", title: "Saved" });
      notify({ level: "error", title: "Build failed", actions: [{ label: "Show log", run: () => {} }] });
    });
    expect(screen.getByText("Saved")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Build failed");
    act(() => vi.advanceTimersByTime(BALLOON_TIMEOUT.info! + 10));
    expect(screen.queryByText("Saved")).toBeNull();
    expect(screen.getByText("Build failed")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Show log"));
    expect(screen.queryByText("Build failed")).toBeNull();
    expect(useNotifications.getState().items).toHaveLength(2);
  });

  it("explicitly non-sticky errors fade after the ordinary balloon timeout", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    render(<Balloons />);
    act(() => void notify({ level: "error", title: "Formatting failed", sticky: false }));
    expect(screen.getByRole("alert")).toHaveTextContent("Formatting failed");
    act(() => vi.advanceTimersByTime(BALLOON_TIMEOUT.info! + 10));
    expect(screen.queryByText("Formatting failed")).toBeNull();
    expect(useNotifications.getState().items[0]).toMatchObject({ sticky: false, balloon: false });
  });

  it("sticky balloons fade into the tool window after 5 minutes, staying unread", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    render(<Balloons />);
    act(() => void notify({ level: "error", title: "Sync failed" }));
    act(() => vi.advanceTimersByTime(STICKY_BALLOON_TIMEOUT - 1000));
    expect(screen.getByText("Sync failed")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1100));
    expect(screen.queryByText("Sync failed")).toBeNull();
    expect(useNotifications.getState().items[0]).toMatchObject({ title: "Sync failed", read: false, balloon: false });
  });

  it("pauses the balloon timeout while the app window is inactive", () => {
    vi.useFakeTimers();
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      render(<Balloons />);
      act(() => notify({ level: "info", title: "Indexed" }));
      act(() => vi.advanceTimersByTime(BALLOON_TIMEOUT.info! - 1000));
      hasFocus.mockReturnValue(false);
      act(() => void fireEvent.blur(window));
      act(() => vi.advanceTimersByTime(60_000));
      expect(screen.getByText("Indexed")).toBeInTheDocument();
      hasFocus.mockReturnValue(true);
      act(() => void fireEvent.focus(window));
      act(() => vi.advanceTimersByTime(1100));
      expect(screen.queryByText("Indexed")).toBeNull();
    } finally {
      hasFocus.mockRestore();
    }
  });

  it("replaces notifications with the same key and subscribes to backend notify events", () => {
    const uninstall = installNotifyEvents();
    notify({ level: "warning", title: "LSP missing", key: "lsp" });
    notify({ level: "warning", title: "LSP still missing", key: "lsp" });
    act(() => emitLocalIdeEvent({ type: "notify", level: "info", title: "From backend", body: null }));
    expect(useNotifications.getState().items.map((n) => n.title)).toEqual(["From backend", "LSP still missing"]);
    uninstall();
  });

  it.each(["en", "zh"])("adds Gradle JVM recovery before translating backend messages (%s)", async (locale) => {
    await setLocale(locale);
    const uninstall = installNotifyEvents();
    try {
      act(() =>
        emitLocalIdeEvent({
          type: "notify",
          level: "error",
          title: "jdtls",
          body: "Can't use Java 27.0.1.0.3 and Gradle 9.7.1 to import Gradle project kotlin-gradle.",
        }),
      );
      const item = useNotifications.getState().items[0]!;
      expect(item.actions?.map((a) => a.label)).toEqual([locale === "zh" ? "选择 Gradle JVM" : "Choose Gradle JVM"]);
      expect(item.body).toContain(locale === "zh" ? "下载 JDK" : "Download JDK");
    } finally {
      uninstall();
      await setLocale("en");
    }
  });

  it("the Notifications tool window lists history, marks it read and hides balloons", () => {
    const previousProject = useProject.getState().project;
    useProject.setState({ project: { root: "/notifications", name: "notifications" } as never });
    const dispose = registerToolWindow({
      id: NOTIFICATIONS_TOOL_WINDOW,
      title: "Notifications",
      icon: "bell",
      anchor: "right",
      component: NotificationsToolWindow,
    });
    loadToolWindowLayout("/notifications");
    render(
      <>
        <Balloons />
        <NotificationsToolWindow />
      </>,
    );
    act(() => void notify({ level: "info", title: "Hello" }));
    expect(screen.getAllByText("Hello")).toHaveLength(2);
    expect(useNotifications.getState().items.every((n) => n.read)).toBe(false);
    act(() => showToolWindow(NOTIFICATIONS_TOOL_WINDOW));
    expect(screen.getAllByText("Hello")).toHaveLength(1);
    expect(useNotifications.getState().items.every((n) => n.read && !n.balloon)).toBe(true);
    dispose();
    useProject.setState({ project: previousProject });
  });

  it("pops up the answer to a command the user ran even when balloons are off for its group", async () => {
    const { useProject } = await import("@/platform/project");
    useProject.setState({
      settings: { notifications: { balloons: false, groups: { updates: { display: "none", log: true } } } } as never,
    });
    try {
      act(() => {
        notify({ level: "info", title: "Checking for updates…", key: "app.update", userInitiated: true });
        notify({ level: "info", title: "Update available", key: "app.update.background" });
      });
      const balloon = (title: string) => useNotifications.getState().items.find((n) => n.title === title)?.balloon;
      expect(balloon("Checking for updates…")).toBe(true);
      // What the IDE raises on its own still follows the settings.
      expect(balloon("Update available")).toBe(false);
    } finally {
      useProject.setState({ settings: null });
    }
  });
});

describe("tool window stripe", () => {
  it("moves More Tool Windows to an empty right stripe and back", () => {
    const disposeActions = installToolWindowActions();
    const disposeWindow = registerToolWindow({
      id: "hidden-tool",
      title: "Hidden Tool",
      icon: "folder",
      anchor: "left",
      stripe: "onUse",
      requiresProject: false,
      component: () => null,
    });
    loadToolWindowLayout("/stripe-more");
    const { unmount } = render(
      <>
        <ToolWindowLayout editor={null} />
        <ContextMenuHost />
      </>,
    );
    const button = () => screen.getByRole("button", { name: "More Tool Windows" });
    const move = (label: string) => {
      fireEvent.contextMenu(button());
      fireEvent.click(screen.getByRole("menuitem", { name: label }));
    };
    try {
      expect(button().closest("[data-stripe-side]")).toHaveAttribute("data-stripe-side", "left");
      expect(screen.queryByRole("toolbar", { name: "Right tool windows" })).not.toBeInTheDocument();
      move("Move to Right");
      expect(button().closest("[data-stripe-side]")).toHaveAttribute("data-stripe-side", "right");
      expect(screen.queryByRole("toolbar", { name: "Tool windows" })).not.toBeInTheDocument();
      fireEvent.click(button());
      const menu = screen.getByRole("menu", { name: "Tool windows" });
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Hidden Tool" }));
      expect(isToolWindowVisible("hidden-tool")).toBe(true);
      expect(screen.getByRole("button", { name: "Hidden Tool" }).closest("[data-stripe-side]")).toHaveAttribute(
        "data-stripe-side",
        "left",
      );
      move("Move to Left");
      expect(button().closest("[data-stripe-side]")).toHaveAttribute("data-stripe-side", "left");
      expect(screen.queryByRole("toolbar", { name: "Right tool windows" })).not.toBeInTheDocument();
    } finally {
      unmount();
      hideContextMenu();
      disposeWindow();
      disposeActions();
    }
  });

  it("renders left + bottom windows on the left stripe and toggles on click", () => {
    const C = () => null;
    const disposers = [
      installToolWindowActions(),
      registerToolWindow({ id: "project", title: "Project", icon: "folder", anchor: "left", component: C }),
      registerToolWindow({ id: "terminal", title: "Terminal", icon: "terminal", anchor: "bottom", component: C }),
    ];
    loadToolWindowLayout("/stripe");
    const windows = [
      { id: "project", title: "Project", icon: "folder", anchor: "left" as const, component: C },
      { id: "terminal", title: "Terminal", icon: "terminal", anchor: "bottom" as const, component: C },
    ];
    render(<ToolWindowStripe side="left" windows={windows} visible={{ ...NO_SLOTS, left: "project" }} />);
    const project = screen.getByRole("button", { name: "Project" });
    expect(project).toHaveAttribute("aria-pressed", "true");
    expect(project).toHaveAttribute("aria-keyshortcuts", "⌘1");
    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    expect(isToolWindowVisible("terminal")).toBe(true);
    disposers.forEach((d) => d());
  });

  it("groups buttons by area as IDEA's New UI stripes do", () => {
    const C = () => null;
    const windows = [
      { id: "project", title: "Project", icon: "folder", anchor: "left" as const, component: C },
      {
        id: "structure",
        title: "Structure",
        icon: "structure",
        anchor: "left" as const,
        secondary: true,
        component: C,
      },
      { id: "terminal", title: "Terminal", icon: "terminal", anchor: "bottom" as const, component: C },
      { id: "db", title: "Database", icon: "db", anchor: "right" as const, component: C },
      { id: "services", title: "Services", icon: "s", anchor: "bottom" as const, secondary: true, component: C },
    ];
    const ids = (slot: string) =>
      [...document.querySelectorAll(`[data-stripe-slot="${slot}"] [data-stripe-button]`)].map((b) =>
        b.getAttribute("data-stripe-button"),
      );
    const { unmount } = render(
      <>
        <ToolWindowStripe side="left" windows={windows} visible={NO_SLOTS} />
        <ToolWindowStripe side="right" windows={windows} visible={NO_SLOTS} />
      </>,
    );
    expect(ids("left")).toEqual(["project"]);
    expect(ids("left-split")).toEqual(["structure"]);
    expect(ids("bottom")).toEqual(["terminal"]);
    expect(ids("right")).toEqual(["db"]);
    expect(ids("bottom-split")).toEqual(["services"]);
    // The separator shows between non-empty primary and split groups (left has both; right has no split).
    expect(document.querySelectorAll('[data-stripe-side="left"] [data-stripe-separator]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-stripe-side="right"] [data-stripe-separator]')).toHaveLength(0);
    unmount();
  });
});

describe("actions run from the tool window stripe", () => {
  const executed = vi.fn();
  let disposers: Array<() => void> = [];

  beforeEach(() => {
    executed.mockReset();
    localStorage.clear();
    const common = { icon: "folder", anchor: "left", requiresProject: false, component: () => null } as const;
    disposers = [
      installToolWindowActions(),
      registerToolWindow({ ...common, id: "project", title: "Project" }),
      registerToolWindow({ ...common, id: "hidden-tool", title: "Hidden Tool", stripe: "onUse" }),
      onActionExecuted(executed),
    ];
    loadToolWindowLayout("/stripe-actions");
    render(
      <>
        <ToolWindowLayout editor={null} />
        <ContextMenuHost />
      </>,
    );
  });

  afterEach(() => {
    hideContextMenu();
    disposers.forEach((dispose) => dispose());
    Reflect.deleteProperty(document, "elementFromPoint");
  });

  const projectButton = () => screen.getByRole("button", { name: "Project" });

  it("a click toggles the window through its action", () => {
    fireEvent.click(projectButton());
    expect(executed.mock.calls).toEqual([["toolwindow.project", "toggle", "toolbar"]]);
    expect(isToolWindowVisible("project")).toBe(false);

    fireEvent.click(projectButton());
    expect(executed).toHaveBeenCalledTimes(2);
    expect(isToolWindowVisible("project")).toBe(true);
    expect(useToolWindowLayout.getState().focusRequest?.id).toBe("project");
  });

  it("picking a window from More Tool Windows runs its action", () => {
    fireEvent.click(screen.getByRole("button", { name: "More Tool Windows" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Hidden Tool" }));
    expect(executed.mock.calls).toEqual([["toolwindow.hidden-tool", undefined, "menu"]]);
    expect(isToolWindowVisible("hidden-tool")).toBe(true);
    expect(useToolWindowLayout.getState().focusRequest?.id).toBe("hidden-tool");
  });

  it("dragging a button moves it without running its action", () => {
    const button = projectButton();
    const stripe = button.closest("[data-stripe-side]");
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => stripe });
    fireEvent.pointerDown(button, { button: 0, buttons: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { buttons: 1, clientX: 10, clientY: 60 });
    fireEvent.pointerUp(window, { clientX: 10, clientY: 60 });
    fireEvent.click(projectButton());
    expect(slotOfId("project")).toBe("bottom");
    expect(executed).not.toHaveBeenCalled();
  });

  it("a right-click opens the button's menu without running its action", () => {
    fireEvent.contextMenu(projectButton());
    expect(screen.getByRole("menuitem", { name: "Hide" })).toBeInTheDocument();
    expect(executed).not.toHaveBeenCalled();
    expect(isToolWindowVisible("project")).toBe(true);
  });
});

describe("tool window split areas", () => {
  it("renders both areas of a side with a splitter", () => {
    const disposers = [
      registerToolWindow({
        id: "project",
        title: "Project",
        icon: "folder",
        anchor: "left",
        requiresProject: false,
        component: () => <div>tree</div>,
      }),
      registerToolWindow({
        id: "structure",
        title: "Structure",
        icon: "structure",
        anchor: "left",
        secondary: true,
        requiresProject: false,
        component: () => <div>members</div>,
      }),
    ];
    loadToolWindowLayout("/split");
    const { container, unmount } = render(<ToolWindowLayout editor={<div>editor</div>} />);
    const splitter = container.querySelector('[data-split-handle="left"]')!;
    const grow = (slot: string) => container.querySelector<HTMLElement>(`[data-slot="${slot}"]`)!.style.flexGrow;
    expect(splitter).toHaveAttribute("hidden");
    act(() => showToolWindow("project"));
    // Alone, the area fills its side whatever the stored ratio.
    expect(grow("left")).toBe("1");
    act(() => showToolWindow("structure"));
    expect(Number(grow("left")) + Number(grow("left-split"))).toBeCloseTo(1);
    expect(screen.getByText("tree")).toBeVisible();
    expect(screen.getByText("members")).toBeInTheDocument();
    expect(splitter).not.toHaveAttribute("hidden");
    expect(container.querySelector('[data-slot="left"]')!.nextElementSibling).toBe(splitter);
    expect(container.querySelector('[data-slot="left-split"]')).not.toHaveAttribute("hidden");
    unmount();
    disposers.forEach((d) => d());
  });

  it("unhides the editor and other tool windows if a maximized window unregisters", () => {
    useProject.setState({ project: { root: "/max", name: "max", trusted: true, isGit: false, settings: {} } });
    const disposeProject = registerToolWindow({
      id: "project",
      title: "Project",
      icon: "folder",
      anchor: "left",
      component: () => <div>project-tree</div>,
    });
    const disposeK8s = registerToolWindow({
      id: "plugin.k8s.view:kubernetes",
      title: "Kubernetes",
      icon: "cloud",
      anchor: "right",
      secondary: true,
      component: () => <div>k8s-explorer</div>,
    });
    loadToolWindowLayout("/max");
    const { container, unmount } = render(<ToolWindowLayout editor={<div>editor-surface</div>} />);
    try {
      act(() => {
        showToolWindow("plugin.k8s.view:kubernetes", true);
        toggleMaximizeToolWindow("plugin.k8s.view:kubernetes");
      });
      expect(screen.getByText("editor-surface").parentElement).toHaveAttribute("hidden");
      expect(container.querySelector('[data-anchor="left"]')).toHaveAttribute("hidden");

      act(() => disposeK8s());

      expect(screen.getByText("editor-surface").parentElement).not.toHaveAttribute("hidden");
      expect(container.querySelector('[data-anchor="left"]')).not.toHaveAttribute("hidden");
      expect(container.querySelector("[data-maximized]")).toBeNull();
    } finally {
      unmount();
      disposeProject();
      useProject.setState({ project: null });
    }
  });
});

describe("tool window resize drags", () => {
  const pointer = (el: Element, type: string, init: MouseEventInit) =>
    fireEvent(
      el,
      new MouseEvent(type, {
        bubbles: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        ...init,
      }),
    );
  const pointerCapture = (el: Element) =>
    Object.defineProperty(el, "setPointerCapture", { configurable: true, value: vi.fn() });
  const frames: FrameRequestCallback[] = [];
  const spyFrames = () => {
    frames.length = 0;
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});
  };
  const runFrame = () => act(() => frames.shift()?.(0));

  afterEach(() => vi.restoreAllMocks());

  it("writes a gap drag's track size once per frame and stores it on release", () => {
    const dispose = registerToolWindow({
      id: "project",
      title: "Project",
      icon: "folder",
      anchor: "left",
      requiresProject: false,
      component: () => <div>tree</div>,
    });
    loadToolWindowLayout("/resize-gap");
    const { container, unmount } = render(<ToolWindowLayout editor={<div>editor</div>} />);
    const gap = container.querySelector<HTMLElement>('[data-gap="left"]')!;
    const grid = gap.parentElement!;
    pointerCapture(gap);
    spyFrames();
    const sizeChanges: number[] = [];
    const unsubscribe = useToolWindowLayout.subscribe((s, prev) => {
      if (s.sizes !== prev.sizes) sizeChanges.push(s.sizes.left);
    });
    try {
      pointer(gap, "pointerdown", { clientX: 100, clientY: 50 });
      for (const x of [110, 120, 130]) pointer(gap, "pointermove", { clientX: x, clientY: 50 });
      // Three pointer moves: one pending frame, no store update yet.
      expect(frames).toHaveLength(1);
      expect(sizeChanges).toEqual([]);
      expect(grid.style.getPropertyValue("--tw-left")).toBe("240px");
      runFrame();
      expect(grid.style.getPropertyValue("--tw-left")).toBe("430px");
      expect(sizeChanges).toEqual([]);
      pointer(gap, "pointermove", { clientX: 140, clientY: 50 });
      pointer(gap, "pointerup", { clientX: 140, clientY: 50 });
      expect(grid.style.getPropertyValue("--tw-left")).toBe("440px");
      expect(sizeChanges).toEqual([440]);
      expect(useToolWindowLayout.getState().sizes.left).toBe(440);
    } finally {
      unsubscribe();
      unmount();
      dispose();
    }
  });

  it("writes a split drag once per frame and stores the ratio on release", () => {
    const disposers = [
      registerToolWindow({
        id: "project",
        title: "Project",
        icon: "folder",
        anchor: "left",
        requiresProject: false,
        component: () => <div>tree</div>,
      }),
      registerToolWindow({
        id: "structure",
        title: "Structure",
        icon: "structure",
        anchor: "left",
        secondary: true,
        requiresProject: false,
        component: () => <div>members</div>,
      }),
    ];
    loadToolWindowLayout("/resize-split");
    const { container, unmount } = render(<ToolWindowLayout editor={<div>editor</div>} />);
    const splitter = container.querySelector<HTMLElement>('[data-split-handle="left"]')!;
    const grow = (slot: string) => container.querySelector<HTMLElement>(`[data-slot="${slot}"]`)!.style.flexGrow;
    pointerCapture(splitter);
    spyFrames();
    try {
      act(() => {
        showToolWindow("project");
        showToolWindow("structure");
      });
      const initial = grow("left");
      pointer(splitter, "pointerdown", { clientX: 50, clientY: 300 });
      for (const y of [320, 340, 360]) pointer(splitter, "pointermove", { clientX: 50, clientY: y });
      expect(frames).toHaveLength(1);
      expect(grow("left")).toBe(initial);
      expect(useToolWindowLayout.getState().splits.left).toBe(0.5);
      runFrame();
      expect(Number(grow("left"))).toBeCloseTo(0.55);
      expect(useToolWindowLayout.getState().splits.left).toBe(0.5);
      pointer(splitter, "pointerup", { clientX: 50, clientY: 360 });
      expect(useToolWindowLayout.getState().splits.left).toBe(0.55);
      expect(Number(grow("left"))).toBeCloseTo(0.55);
    } finally {
      unmount();
      disposers.forEach((d) => d());
    }
  });
});

describe("workbench shell", () => {
  it("covers the old project with the opening target and keeps its views mounted and inert", async () => {
    const { useProject } = await import("@/platform/project");
    const { Workbench } = await import("./Workbench");
    const dispose = registerToolWindow({
      id: "project",
      title: "Project",
      icon: "folder",
      anchor: "left",
      component: () => <input aria-label="old project input" />,
    });
    useProject.setState({
      project: { root: "/old", name: "old", trusted: true, isGit: false, settings: {} },
      opening: false,
      openingPath: null,
    });
    loadToolWindowLayout("/old");
    setTabColorOverride("/old", "1");
    setTabColorOverride("/work/new-project", "2");
    const { container, unmount } = render(<Workbench />);
    const input = screen.getByRole("textbox", { name: "old project input" });
    const color = () => (container.firstElementChild as HTMLElement).style.getPropertyValue("--project-color");
    try {
      act(() => useProject.setState({ opening: true, openingPath: "/work/new-project" }));
      expect(screen.getByRole("status", { name: "Opening new-project…" })).toBeVisible();
      expect(screen.getByRole("button", { name: "new-project" })).toBeVisible();
      expect(screen.getByText("/work/new-project")).toBeVisible();
      expect(color()).toBe(tabColorVars("new-project", "2")["--project-color"]);
      expect(input.closest("[inert]")).not.toBeNull();
      expect(input).toBeInTheDocument();
      act(() => useProject.setState({ opening: false, openingPath: null }));
      expect(screen.queryByText("Opening new-project…")).toBeNull();
      expect(color()).toBe(tabColorVars("old", "1")["--project-color"]);
      expect(input.closest("[inert]")).toBeNull();
      expect(screen.getByRole("textbox", { name: "old project input" })).toBe(input);
    } finally {
      unmount();
      dispose();
      setTabColorOverride("/old", null);
      setTabColorOverride("/work/new-project", null);
      useProject.setState({ project: null, opening: false, openingPath: null });
    }
  });

  it("keeps the title bar and project tabs visible while a project opens", async () => {
    const { useProject } = await import("@/platform/project");
    const { useWindowGroup } = await import("@/platform/windowGroups");
    const { Workbench } = await import("./Workbench");
    useProject.setState({ project: null, opening: true, openingPath: "/work/new-project" });
    useWindowGroup.setState({
      tabs: [
        { label: "main", name: "old", root: "/old", current: false },
        { label: "project-1", name: "new-project", root: "/work/new-project", current: true },
      ],
    });
    const { unmount } = render(<Workbench />);
    try {
      expect(screen.getByRole("status", { name: "Opening new-project…" })).toBeVisible();
      expect(screen.getByRole("button", { name: "new-project" })).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: "new-project" })).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("tab", { name: "old" })).toBeInTheDocument();
    } finally {
      unmount();
      useProject.setState({ project: null, opening: false, openingPath: null });
      useWindowGroup.setState({ tabs: [] });
    }
  });

  it("shows remote download progress inside the new tab instead of the welcome chrome", async () => {
    const { useProject } = await import("@/platform/project");
    const { useRemoteProgress } = await import("@/platform/remote");
    const { useWindowGroup } = await import("@/platform/windowGroups");
    const { Workbench } = await import("./Workbench");
    const location = "ssh://mac@100.89.104.17/Users/mac/repo/idea";
    useProject.setState({ project: null, opening: true, openingPath: location });
    useRemoteProgress.setState({
      location,
      progress: { stage: "uploading", fraction: 0.68 },
    });
    useWindowGroup.setState({
      tabs: [
        { label: "main", name: "opengui", root: "/Users/me/opengui", current: false },
        { label: "project-2", name: "idea", root: location, current: true },
      ],
    });
    const { container, unmount } = render(<Workbench />);
    try {
      const opening = container.querySelector<HTMLElement>("[data-project-opening]")!;
      expect(opening).not.toBeNull();
      expect(within(opening).queryByText("Welcome to OpenIDEA")).toBeNull();
      expect(screen.getByText("Welcome to OpenIDEA").closest("[inert]")).not.toBeNull();
      expect(within(opening).getByRole("status", { name: "Opening idea…" })).toBeVisible();
      expect(within(opening).getByRole("button", { name: "idea" })).toBeInTheDocument();
      expect(within(opening).getByRole("tab", { name: "opengui" })).toBeInTheDocument();
      expect(within(opening).getByRole("tab", { name: /idea/ })).toHaveAttribute("aria-selected", "true");
      expect(within(opening).getByText("Installing the IDE backend on the host… 68%")).toBeVisible();
      expect(within(opening).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "68");
      expect(within(opening).getByText("SSH: mac@100.89.104.17 — /Users/mac/repo/idea")).toBeVisible();
      fireEvent.click(within(opening).getByRole("button", { name: "Cancel" }));
      expect(useRemoteProgress.getState()).toEqual({ progress: null, location: null });
      expect(useProject.getState()).toMatchObject({ opening: false, openingPath: null });
    } finally {
      unmount();
      useProject.setState({ project: null, opening: false, openingPath: null });
      useRemoteProgress.setState({ progress: null, location: null });
      useWindowGroup.setState({ tabs: [] });
    }
  });

  it("keeps project tabs visible if a grouped tab falls back to the welcome view", async () => {
    const { useProject } = await import("@/platform/project");
    const { useWindowGroup } = await import("@/platform/windowGroups");
    const { Workbench } = await import("./Workbench");
    useProject.setState({ project: null, opening: false, openingPath: null });
    useWindowGroup.setState({
      tabs: [
        { label: "main", name: "opengui", root: "/Users/me/opengui", current: false },
        { label: "project-2", name: "idea", root: "ssh://box/srv/idea", current: true },
      ],
    });
    const { unmount } = render(<Workbench />);
    try {
      expect(screen.getByRole("tab", { name: "opengui" })).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: /idea/ })).toHaveAttribute("aria-selected", "true");
    } finally {
      unmount();
      useWindowGroup.setState({ tabs: [] });
    }
  });

  it("lets the user switch to another project tab while a remote backend is installing", async () => {
    const { registerActions } = await import("@/platform/actions");
    const { windowActions } = await import("@/features/app/windows");
    const { useProject } = await import("@/platform/project");
    const { useRemoteProgress } = await import("@/platform/remote");
    const { useWindowGroup } = await import("@/platform/windowGroups");
    const { Workbench } = await import("./Workbench");
    const invoke = vi.fn().mockResolvedValue(null);
    const tauriWindow = window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> };
    const previousTauri = tauriWindow.__TAURI_INTERNALS__;
    tauriWindow.__TAURI_INTERNALS__ = {
      invoke,
      metadata: { currentWindow: { label: "project-2" }, currentWebview: { windowLabel: "project-2" } },
    };
    const dispose = registerActions(windowActions());
    const location = "ssh://mac@100.89.104.17/Users/mac/repo/idea";
    useWindowGroup.setState({
      tabs: [
        { label: "main", name: "opengui", root: "/Users/me/opengui", current: false },
        { label: "project-2", name: "idea", root: location, current: true },
      ],
    });
    useProject.setState({ project: null, opening: true, openingPath: location });
    useRemoteProgress.setState({ location, progress: { stage: "uploading", fraction: 0.74 } });
    const { container, unmount } = render(<Workbench />);
    try {
      const opening = container.querySelector<HTMLElement>("[data-project-opening]")!;
      fireEvent.click(within(opening).getByRole("tab", { name: "opengui" }));
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("window_group_select", { label: "main" }, undefined));
    } finally {
      unmount();
      dispose();
      if (previousTauri === undefined) delete tauriWindow.__TAURI_INTERNALS__;
      else tauriWindow.__TAURI_INTERNALS__ = previousTauri;
      useProject.setState({ project: null, opening: false, openingPath: null });
      useRemoteProgress.setState({ progress: null, location: null });
      useWindowGroup.setState({ tabs: [] });
    }
  });

  it("closes an empty grouped tab when cancelling a remote open, but keeps a window with an open project", async () => {
    const { useProject } = await import("@/platform/project");
    const { useRemoteProgress } = await import("@/platform/remote");
    const { useWindowGroup } = await import("@/platform/windowGroups");
    const { Workbench } = await import("./Workbench");
    const invoke = vi.fn().mockResolvedValue(null);
    const tauriWindow = window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> };
    const previousTauri = tauriWindow.__TAURI_INTERNALS__;
    tauriWindow.__TAURI_INTERNALS__ = {
      invoke,
      metadata: { currentWindow: { label: "project-2" }, currentWebview: { windowLabel: "project-2" } },
    };
    const location = "ssh://box/srv/idea";
    useWindowGroup.setState({
      tabs: [
        { label: "main", name: "opengui", root: "/Users/me/opengui", current: false },
        { label: "project-2", name: "idea", root: location, current: true },
      ],
    });
    useProject.setState({ project: null, opening: true, openingPath: location });
    useRemoteProgress.setState({ location, progress: { stage: "downloading", fraction: 0.4 } });
    const { container, unmount } = render(<Workbench />);
    try {
      fireEvent.click(
        within(container.querySelector<HTMLElement>("[data-project-opening]")!).getByRole("button", { name: "Cancel" }),
      );
      await vi.waitFor(() =>
        expect(invoke).toHaveBeenCalledWith(
          "plugin:window|close",
          expect.objectContaining({ label: "project-2" }),
          undefined,
        ),
      );
      invoke.mockClear();
      act(() => {
        useProject.setState({
          project: { root: "/Users/me/opengui", name: "opengui", trusted: true, isGit: false, settings: {} },
          opening: true,
          openingPath: location,
        });
        useRemoteProgress.setState({ location, progress: { stage: "downloading", fraction: 0.4 } });
      });
      fireEvent.click(
        within(container.querySelector<HTMLElement>("[data-project-opening]")!).getByRole("button", { name: "Cancel" }),
      );
      await new Promise((r) => setTimeout(r, 0));
      expect(invoke).not.toHaveBeenCalledWith("plugin:window|close", expect.anything(), expect.anything());
      expect(useProject.getState().project?.root).toBe("/Users/me/opengui");
    } finally {
      unmount();
      if (previousTauri === undefined) delete tauriWindow.__TAURI_INTERNALS__;
      else tauriWindow.__TAURI_INTERNALS__ = previousTauri;
      useProject.setState({ project: null, opening: false, openingPath: null });
      useRemoteProgress.setState({ progress: null, location: null });
      useWindowGroup.setState({ tabs: [] });
    }
  });

  it("renders the welcome view without a project and the frame with one", async () => {
    const { useProject } = await import("@/platform/project");
    const { Workbench } = await import("./Workbench");
    const C = () => <div>project view</div>;
    const dispose = registerToolWindow({
      id: "project",
      title: "Project",
      icon: "folder",
      anchor: "left",
      component: C,
    });
    useProject.setState({ project: null });
    const { unmount } = render(<Workbench />);
    expect(screen.getByRole("button", { name: /Open/ })).toBeInTheDocument();
    act(() =>
      useProject.setState({
        project: { root: "/shell", name: "shell-demo", trusted: true, isGit: false, settings: {} },
      }),
    );
    loadToolWindowLayout("/shell");
    expect(await screen.findByText("shell-demo")).toBeInTheDocument();
    expect(screen.getByText("project view")).toBeInTheDocument();
    expect(screen.getByText("Search Everywhere", { selector: "dt, dt *" })).toBeInTheDocument();
    expect(document.documentElement.dataset.theme).toBe("light");
    unmount();
    dispose();
    useProject.setState({ project: null });
  });
});

describe("Don't Show Again", () => {
  it("is offered for non-error notifications of groups still shown as balloons", async () => {
    const { useProject } = await import("@/platform/project");
    const base = { id: 1, time: 0, read: false, balloon: true, sticky: false, logged: true, title: "x" } as const;
    const own = [{ label: "Open", run: () => {} }];
    expect(notificationActions({ ...base, level: "info", group: "vcs", actions: own }).map((a) => a.label)).toEqual([
      "Open",
      "Don't Show Again",
    ]);
    expect(notificationActions({ ...base, level: "error", group: "vcs" })).toEqual([]);
    expect(
      notificationActions({ ...base, level: "info", group: "vcs", actions: own, suppressGroupAction: false }),
    ).toEqual(own);
    useProject.setState({ settings: { notifications: { groups: { vcs: { display: "none" } } } } as never });
    try {
      expect(canSuppress({ level: "warning", group: "vcs" })).toBe(false);
      expect(canSuppress({ level: "warning", group: "run" })).toBe(true);
    } finally {
      useProject.setState({ settings: null });
    }
  });

  it("is followed by its project-only variant while a project is open", async () => {
    const { useProject } = await import("@/platform/project");
    const base = { id: 1, time: 0, read: false, balloon: true, sticky: false, logged: true, title: "x" } as const;
    const own = [{ label: "Open", run: () => {} }];
    useProject.setState({ project: { root: "/work/a", name: "a" } } as never);
    try {
      expect(notificationActions({ ...base, level: "info", group: "vcs", actions: own }).map((a) => a.label)).toEqual([
        "Open",
        "Don't Show Again",
        "Don't Show Again for This Project",
      ]);
      expect(notificationActions({ ...base, level: "info", group: "updates" }).map((a) => a.label)).toEqual([
        "Don't Show Again",
      ]);
    } finally {
      useProject.setState({ project: null });
    }
  });

  it("is not offered for a notification muted by Don't Show Again", async () => {
    const { useProject } = await import("@/platform/project");
    const base = {
      id: 1,
      time: 0,
      read: false,
      balloon: true,
      sticky: false,
      logged: true,
      level: "info",
      group: "distractionFree",
      key: "distractionFree.hint",
      title: "Distraction Free Mode",
    } as const;
    useProject.setState({
      settings: { notifications: { muted: [{ id: "distractionFree.hint", title: "Distraction Free Mode" }] } },
    } as never);
    try {
      expect(
        canSuppress({
          level: "info",
          group: "distractionFree",
          key: "distractionFree.hint",
          title: "Distraction Free Mode",
        }),
      ).toBe(false);
      expect(notificationActions(base)).toEqual([]);
    } finally {
      useProject.setState({ settings: null });
    }
  });
});
