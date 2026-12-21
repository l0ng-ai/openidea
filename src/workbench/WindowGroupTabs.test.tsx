import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { executeAction } from "@/platform/actions";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { useWindowGroup } from "@/platform/windowGroups";
import { setDragRequiresAlt } from "@/ui";
import { useContextMenuStore } from "@/ui/Menu";
import { projectTabDropTarget, WindowGroupTabs } from "./WindowGroupTabs";
import styles from "./WindowGroupTabs.module.css";

vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction: vi.fn(async () => {}),
}));

beforeEach(() => {
  vi.mocked(executeAction).mockClear();
  localStorage.clear();
  useProject.setState({ settings: null });
  useRemote.setState({ session: null, lost: null, takenOver: false, reconnecting: false, irohLink: null });
  useWindowGroup.setState({
    tabs: [
      { label: "main", name: "Frontend", root: "/front", current: true },
      { label: "project-1", name: "Backend", root: "/back", current: false },
    ],
  });
});

it("switches and closes the intended project with mouse and keyboard", () => {
  render(<WindowGroupTabs />);
  const first = screen.getByRole("tab", { name: "Frontend" });
  expect(first).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("tab", { name: "Backend" })).toHaveAttribute("tabindex", "-1");
  fireEvent.keyDown(first, { key: "ArrowLeft" });
  expect(executeAction).toHaveBeenLastCalledWith("window.selectTab", "project-1");
  fireEvent.click(screen.getByRole("button", { name: "Close Backend" }));
  expect(executeAction).toHaveBeenLastCalledWith("window.closeTab", "project-1");
  fireEvent.click(first);
  expect(executeAction).toHaveBeenLastCalledWith("window.selectTab", "main");
});

it("blurs a tab after mouse click so the outgoing window does not keep hover/focus controls visible", () => {
  render(<WindowGroupTabs />);
  const backend = screen.getByRole("tab", { name: "Backend" });
  backend.focus();
  expect(document.activeElement).toBe(backend);
  fireEvent.click(backend, { detail: 1 });
  expect(document.activeElement).not.toBe(backend);
  expect(executeAction).toHaveBeenLastCalledWith("window.selectTab", "project-1");

  backend.focus();
  fireEvent.click(backend, { detail: 0 });
  expect(document.activeElement).toBe(backend);
});

it("removes the tab row when the group dissolves", () => {
  useWindowGroup.setState({ tabs: [] });
  render(<WindowGroupTabs />);
  expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
});

it("hides the tab row when Show project window tabs is off", () => {
  useProject.setState({ settings: { appearance: { showProjectTabs: false } } as unknown as Settings });
  render(<WindowGroupTabs />);
  expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
});

it("offers closing the other tabs and those on either side of the clicked tab", () => {
  useWindowGroup.setState({
    tabs: [
      { label: "main", name: "Frontend", root: "/front", current: true },
      { label: "project-1", name: "Backend", root: "/back", current: false },
      { label: "project-2", name: "Docs", root: "/docs", current: false },
    ],
  });
  render(<WindowGroupTabs />);
  const menuFor = (name: string) => {
    fireEvent.contextMenu(screen.getByRole("tab", { name }));
    const items = useContextMenuStore.getState().menu!.items;
    return (label: string) =>
      items.find((i) => "label" in i && i.label === label) as { disabled?: boolean; run?: () => unknown };
  };
  const first = menuFor("Frontend");
  expect(first("Close Tabs to the Left").disabled).toBe(true);
  expect(first("Close Tabs to the Right").disabled).toBe(false);
  const middle = menuFor("Backend");
  void middle("Close Other Tabs").run?.();
  expect(executeAction).toHaveBeenLastCalledWith("window.closeOtherTabs", "project-1");
  void middle("Close Tabs to the Left").run?.();
  expect(executeAction).toHaveBeenLastCalledWith("window.closeTabsToLeft", "project-1");
  expect(menuFor("Docs")("Close Tabs to the Right").disabled).toBe(true);
});

it("moves any tab to a new window from its own arrow, without selecting it first", () => {
  render(<WindowGroupTabs />);
  fireEvent.click(screen.getByRole("button", { name: "Move Backend to New Window" }));
  expect(executeAction).toHaveBeenLastCalledWith("window.detachTab", "project-1");
  expect(executeAction).not.toHaveBeenCalledWith("window.selectTab", "project-1");
});

it("offers Move Tab to New Window for every tab in its context menu", () => {
  render(<WindowGroupTabs />);
  fireEvent.contextMenu(screen.getByRole("tab", { name: "Backend" }));
  const item = useContextMenuStore
    .getState()
    .menu!.items.find((i) => "label" in i && i.label === "Move Tab to New Window") as {
    disabled?: boolean;
    run?: () => unknown;
  };
  expect(item.disabled).toBeUndefined();
  void item.run?.();
  expect(executeAction).toHaveBeenLastCalledWith("window.detachTab", "project-1");
});

it("offers Change Project Color… in the context menu", () => {
  render(<WindowGroupTabs />);
  fireEvent.contextMenu(screen.getByRole("tab", { name: "Backend" }));
  const item = useContextMenuStore
    .getState()
    .menu!.items.find((i) => "label" in i && i.label === "Change Project Color…") as {
    run?: () => unknown;
  };
  void item.run?.();
  expect(executeAction).toHaveBeenLastCalledWith("window.setTabColor", "project-1");
});

it("marks a dormant tab with a moon marker and a Sleeping tooltip", () => {
  useWindowGroup.setState({
    tabs: [
      { label: "main", name: "Frontend", root: "/front", current: true },
      { label: "project-1", name: "Backend", root: "/back", current: false },
      { label: "dormant-1", name: "Docs", root: "/docs", current: false, dormant: true },
    ],
  });
  render(<WindowGroupTabs />);
  const docs = screen.getByRole("tab", { name: "Docs" });
  expect(docs).toHaveAttribute("title", "/docs (Sleeping)");
  const item = docs.closest("[data-project-tab='dormant-1']")!;
  expect(item).toHaveAttribute("data-dormant", "");
  expect(docs.querySelector(`.${styles.dormantIcon}`)).not.toBeNull();
  // Live tabs carry neither the marker nor the state.
  for (const name of ["Frontend", "Backend"]) {
    const tab = screen.getByRole("tab", { name });
    expect(tab.getAttribute("title")).not.toContain("Sleeping");
    expect(tab.querySelector(`.${styles.dormantIcon}`)).toBeNull();
    expect(tab.closest("[data-project-tab]")!.hasAttribute("data-dormant")).toBe(false);
  }
  // Selecting it is the same action as for any tab; the backend wakes the window in place.
  fireEvent.click(docs);
  expect(executeAction).toHaveBeenLastCalledWith("window.selectTab", "dormant-1");
});

it("offers Hibernate Tab on a live local background tab only", () => {
  useWindowGroup.setState({
    tabs: [
      { label: "main", name: "Frontend", root: "/front", current: true },
      { label: "project-1", name: "Backend", root: "/back", current: false },
      { label: "project-2", name: "idea", root: "ssh://box/srv/idea", remoteHost: "box", current: false },
      { label: "dormant-1", name: "Docs", root: "/docs", current: false, dormant: true },
    ],
  });
  render(<WindowGroupTabs />);
  const hibernate = () =>
    useContextMenuStore.getState().menu!.items.find((i) => "label" in i && i.label === "Hibernate Tab") as
      | { run?: () => unknown }
      | undefined;
  fireEvent.contextMenu(screen.getByRole("tab", { name: "Backend" }));
  void hibernate()?.run?.();
  expect(executeAction).toHaveBeenLastCalledWith("window.hibernateTab", "project-1");
  const labels = useContextMenuStore.getState().menu!.items.map((i) => ("label" in i ? i.label : "separator"));
  expect(labels[labels.indexOf("Hibernate Tab") + 1]).toBe("Close Tab");

  // Not the active tab, a remote project or a tab that already sleeps.
  for (const name of ["Frontend", "idea", "Docs"]) {
    fireEvent.contextMenu(screen.getByRole("tab", { name: new RegExp(name) }));
    expect(hibernate()).toBeUndefined();
    // The tab's own actions stay available on a dormant tab.
    expect(useContextMenuStore.getState().menu!.items.some((i) => "label" in i && i.label === "Close Tab")).toBe(true);
  }
});
it("renders a flat remote host label on remote project tabs and leaves local tabs plain", () => {
  useWindowGroup.setState({
    tabs: [
      { label: "main", name: "openidea_all", root: "/Users/me/openidea_all", current: false },
      {
        label: "project-1",
        name: "openidea_all",
        root: "ssh://thinkpad/home/deng/openidea_all",
        remoteHost: "deng@deng-thinkpad.local",
        current: true,
      },
    ],
  });
  render(<WindowGroupTabs />);
  const localItem = document.querySelector('[data-project-tab="main"]')!;
  const remoteItem = document.querySelector('[data-project-tab="project-1"]')!;
  expect(localItem.querySelector("[data-remote-kind]")).toBeNull();
  const chip = remoteItem.querySelector('[data-remote-kind="ssh"]');
  expect(chip?.textContent).toContain("SSH · deng@deng-thinkpad.local");
  expect(remoteItem.querySelector('[role="tab"]')?.getAttribute("title")).toBe(
    "SSH: deng@deng-thinkpad.local — /home/deng/openidea_all",
  );
});

it("keeps direct P2P tabs quiet and surfaces relay state with warning tint and link tooltips", () => {
  useWindowGroup.setState({
    tabs: [
      {
        label: "main",
        name: "acme-api",
        root: "iroh://host-1/home/dev/acme-api",
        remoteHost: "dev-box",
        current: true,
      },
      {
        label: "project-1",
        name: "companion",
        root: "iroh://host-1/home/dev/companion",
        remoteHost: "dev-box",
        current: false,
      },
      {
        label: "project-2",
        name: "other",
        root: "iroh://host-2/home/dev/other",
        remoteHost: "lab-box",
        current: false,
      },
    ],
  });

  // Direct P2P: quiet chip label, no warning attribute, tooltip carries path & RTT.
  useRemote.setState({
    irohLink: { hostId: "host-1", direct: true, rttMs: 12, customRelay: false },
  });
  const { rerender } = render(<WindowGroupTabs />);
  const mainChip = () => document.querySelector('[data-project-tab="main"] [data-remote-kind="iroh"]')!;
  const siblingChip = () => document.querySelector('[data-project-tab="project-1"] [data-remote-kind="iroh"]')!;
  const otherChip = () => document.querySelector('[data-project-tab="project-2"] [data-remote-kind="iroh"]')!;

  expect(mainChip().textContent).toBe("P2P · dev-box");
  expect(mainChip()).not.toHaveAttribute("data-remote-relayed");
  expect(mainChip()).not.toHaveClass(styles.remoteChipRelayed!);
  expect(document.querySelector('[data-project-tab="main"] [role="tab"]')).toHaveAttribute(
    "title",
    "P2P: dev-box — /home/dev/acme-api (Direct P2P, 12 ms)",
  );

  // Public relay: host-1 tabs show P2P (Relay) + warning class; other host stays unaffected.
  useRemote.setState({
    irohLink: { hostId: "host-1", direct: false, rttMs: 84, customRelay: false },
  });
  rerender(<WindowGroupTabs />);
  expect(mainChip().textContent).toBe("P2P (Relay) · dev-box");
  expect(mainChip()).toHaveAttribute("data-remote-relayed", "");
  expect(mainChip()).toHaveClass(styles.remoteChipRelayed!);
  expect(siblingChip().textContent).toBe("P2P (Relay) · dev-box");
  expect(siblingChip()).toHaveAttribute("data-remote-relayed", "");
  expect(otherChip().textContent).toBe("P2P · lab-box");
  expect(otherChip()).not.toHaveAttribute("data-remote-relayed");
  expect(document.querySelector('[data-project-tab="main"] [role="tab"]')).toHaveAttribute(
    "title",
    "P2P (Relay): dev-box — /home/dev/acme-api (Public iroh relay, 84 ms)",
  );

  // Custom relay without RTT omits the ms suffix.
  useRemote.setState({
    irohLink: { hostId: "host-1", direct: false, rttMs: null, customRelay: true },
  });
  rerender(<WindowGroupTabs />);
  expect(document.querySelector('[data-project-tab="main"] [role="tab"]')).toHaveAttribute(
    "title",
    "P2P (Relay): dev-box — /home/dev/acme-api (Custom iroh relay)",
  );

  // Lost connection clears relay cue on the tab.
  useRemote.setState({ lost: "dev-box" });
  rerender(<WindowGroupTabs />);
  expect(mainChip().textContent).toBe("P2P · dev-box");
  expect(mainChip()).not.toHaveAttribute("data-remote-relayed");
});

describe("WindowGroupTabs drag reordering", () => {
  let hit: Element | null;
  const pointer = (el: Element | Window, type: string, x: number, y = 15, extra: MouseEventInit = {}) =>
    fireEvent(
      el,
      new MouseEvent(type, {
        bubbles: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
        ...extra,
      }),
    );

  beforeEach(() => {
    hit = null;
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => hit });
    setDragRequiresAlt(() => false);
    useWindowGroup.setState({
      tabs: [
        { label: "a", name: "Alpha", root: "/a", current: true },
        { label: "b", name: "Beta", root: "/b", current: false },
        { label: "c", name: "Gamma", root: "/c", current: false },
      ],
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const parent = this.parentElement;
      if (parent?.getAttribute("role") === "tablist") {
        const index = [...parent.children].indexOf(this);
        return new DOMRect(index * 202, 0, 200, 30);
      }
      return new DOMRect(0, 0, 606, 30);
    });
  });

  afterEach(() => {
    setDragRequiresAlt(() => false);
    vi.restoreAllMocks();
  });

  it("ignores no-op slots adjacent to the dragged tab and maps insertion points to target indices", () => {
    expect(projectTabDropTarget(0, 0)).toBeNull();
    expect(projectTabDropTarget(0, 1)).toBeNull();
    expect(projectTabDropTarget(0, 2)).toBe(1);
    expect(projectTabDropTarget(0, 3)).toBe(2);
    expect(projectTabDropTarget(2, 0)).toBe(0);
    expect(projectTabDropTarget(2, 1)).toBe(1);
    expect(projectTabDropTarget(2, 2)).toBeNull();
    expect(projectTabDropTarget(2, 3)).toBeNull();
  });

  it("shows a ghost and accent insertion marker while dragging, and commits the new order on drop", () => {
    render(<WindowGroupTabs />);
    const tablist = screen.getByRole("tablist");
    const alpha = screen.getByRole("tab", { name: "Alpha" }).parentElement!;
    const gamma = screen.getByRole("tab", { name: "Gamma" }).parentElement!;

    hit = tablist;
    pointer(screen.getByRole("tab", { name: "Alpha" }), "pointerdown", 100);
    // Still within Alpha's own position: dimmed source + ghost, but no noisy insertion line.
    pointer(window, "pointermove", 120);
    expect(alpha).toHaveClass(styles.dragging!);
    expect(tablist).toHaveAttribute("data-dragging", "");
    expect(document.querySelector(`.${styles.dropBefore}, .${styles.dropAfter}`)).toBeNull();
    const ghostContext = document.body.lastElementChild as HTMLElement;
    expect(ghostContext.firstElementChild).toHaveAttribute("aria-hidden", "true");

    // Past Beta's midpoint: insertion line appears before Gamma.
    pointer(window, "pointermove", 350);
    expect(gamma).toHaveClass(styles.dropBefore!);
    expect(gamma).not.toHaveClass(styles.dropAfter!);

    // Past Gamma's midpoint: insertion line moves to the trailing edge of Gamma.
    pointer(window, "pointermove", 550);
    expect(gamma).not.toHaveClass(styles.dropBefore!);
    expect(gamma).toHaveClass(styles.dropAfter!);

    pointer(window, "pointerup", 550);
    // Swallows the click following pointerup so dragging never triggers a tab switch.
    fireEvent.click(screen.getByRole("tab", { name: "Alpha" }));
    expect(executeAction).toHaveBeenCalledTimes(1);
    expect(executeAction).toHaveBeenCalledWith("window.reorderTabs", ["b", "c", "a"]);
    expect(useWindowGroup.getState().tabs.map((t) => t.label)).toEqual(["b", "c", "a"]);
    expect(tablist).not.toHaveAttribute("data-dragging");
    expect(ghostContext.isConnected).toBe(false);
  });

  it("clears the marker when leaving the bar and cancels on Escape", () => {
    render(<WindowGroupTabs />);
    const tablist = screen.getByRole("tablist");
    const gamma = screen.getByRole("tab", { name: "Gamma" }).parentElement!;

    hit = tablist;
    pointer(screen.getByRole("tab", { name: "Alpha" }), "pointerdown", 100);
    pointer(window, "pointermove", 350);
    expect(gamma).toHaveClass(styles.dropBefore!);

    hit = null;
    pointer(window, "pointermove", 350, 200);
    expect(gamma).not.toHaveClass(styles.dropBefore!);

    hit = tablist;
    pointer(window, "pointermove", 350);
    expect(gamma).toHaveClass(styles.dropBefore!);
    fireEvent.keyDown(window, { key: "Escape" });
    pointer(window, "pointerup", 350);
    expect(executeAction).not.toHaveBeenCalled();
    expect(gamma).not.toHaveClass(styles.dropBefore!);
    expect(useWindowGroup.getState().tabs.map((t) => t.label)).toEqual(["a", "b", "c"]);
  });

  it("ignores reordered macOS taps and respects dragRequiresAlt", () => {
    render(<WindowGroupTabs />);
    const tablist = screen.getByRole("tablist");
    hit = tablist;

    pointer(screen.getByRole("tab", { name: "Alpha" }), "pointerdown", 100);
    pointer(window, "pointermove", 350, 15, { buttons: 0 });
    expect(tablist).not.toHaveAttribute("data-dragging");

    setDragRequiresAlt(() => true);
    pointer(screen.getByRole("tab", { name: "Alpha" }), "pointerdown", 100, 15, { altKey: false });
    pointer(window, "pointermove", 350, 15);
    expect(tablist).not.toHaveAttribute("data-dragging");

    pointer(screen.getByRole("tab", { name: "Alpha" }), "pointerdown", 100, 15, { altKey: true });
    pointer(window, "pointermove", 350, 15);
    expect(tablist).toHaveAttribute("data-dragging", "");
    pointer(window, "pointerup", 350, 15);
    expect(executeAction).toHaveBeenCalledWith("window.reorderTabs", ["b", "a", "c"]);
  });
});
