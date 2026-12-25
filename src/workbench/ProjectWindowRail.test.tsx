import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { executeAction } from "@/platform/actions";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useWindowGroup } from "@/platform/windowGroups";
import { useContextMenuStore } from "@/ui/Menu";
import { ProjectWindowRail } from "./ProjectWindowRail";
import styles from "./ProjectWindowRail.module.css";

vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction: vi.fn(async () => {}),
}));

beforeEach(() => {
  vi.mocked(executeAction).mockClear();
  localStorage.clear();
  useProject.setState({ settings: { appearance: { showProjectWindowRail: true } } as unknown as Settings });
  useWindowGroup.setState({
    tabs: [
      { label: "main", name: "Frontend", root: "/front", current: true },
      { label: "project-1", name: "Backend", root: "/back", current: false },
    ],
  });
});

it("lists the project windows and raises the one clicked", () => {
  render(<ProjectWindowRail showNames />);
  expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Frontend", "Backend"]);
  expect(screen.getByRole("button", { name: "Frontend" })).toHaveAttribute("aria-current", "true");
  fireEvent.click(screen.getByRole("button", { name: "Backend" }));
  expect(executeAction).toHaveBeenLastCalledWith("window.selectTab", "project-1");
});

it("stays hidden while the group has a single window", () => {
  useWindowGroup.setState({ tabs: [{ label: "main", name: "Frontend", root: "/front", current: true }] });
  render(<ProjectWindowRail showNames />);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it("stays off until the sidebar setting is enabled", () => {
  useProject.setState({ settings: { appearance: { showProjectWindowRail: false } } as unknown as Settings });
  render(<ProjectWindowRail showNames />);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  useProject.setState({ settings: null });
  render(<ProjectWindowRail showNames />);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it("offers the tab row's actions on the clicked project window", () => {
  useWindowGroup.setState({
    tabs: [
      { label: "main", name: "Frontend", root: "/front", current: true },
      { label: "project-1", name: "Backend", root: "/back", current: false },
      { label: "project-2", name: "Docs", root: "/docs", current: false },
    ],
  });
  render(<ProjectWindowRail showNames={false} />);
  fireEvent.contextMenu(screen.getByRole("button", { name: "Backend" }));
  const items = useContextMenuStore.getState().menu!.items;
  const item = (label: string) =>
    items.find((i) => "label" in i && i.label === label) as { disabled?: boolean; run?: () => unknown };
  expect(item("Close Tabs to the Left").disabled).toBe(false);
  expect(item("Close Tabs to the Right").disabled).toBe(false);
  void item("Close Other Tabs").run?.();
  expect(executeAction).toHaveBeenLastCalledWith("window.closeOtherTabs", "project-1");
});

it("offers Hibernate Tab on a live local background project window only", () => {
  useWindowGroup.setState({
    tabs: [
      { label: "main", name: "Frontend", root: "/front", current: true },
      { label: "project-1", name: "Backend", root: "/back", current: false },
      { label: "project-2", name: "idea", root: "ssh://box/srv/idea", remoteHost: "box", current: false },
      { label: "dormant-1", name: "Docs", root: "/docs", current: false, dormant: true },
    ],
  });
  render(<ProjectWindowRail showNames />);
  const hibernate = () =>
    useContextMenuStore.getState().menu!.items.find((i) => "label" in i && i.label === "Hibernate Tab") as
      | { run?: () => unknown }
      | undefined;
  fireEvent.contextMenu(screen.getByRole("button", { name: "Backend" }));
  void hibernate()?.run?.();
  expect(executeAction).toHaveBeenLastCalledWith("window.hibernateTab", "project-1");
  const labels = useContextMenuStore.getState().menu!.items.map((i) => ("label" in i ? i.label : "separator"));
  expect(labels[labels.indexOf("Hibernate Tab") + 1]).toBe("Close Tab");
  for (const name of ["Frontend", "idea", "Docs"]) {
    fireEvent.contextMenu(screen.getByRole("button", { name }));
    expect(hibernate()).toBeUndefined();
  }
});

it("marks a dormant project window with a Sleeping tooltip and keeps its name visible", () => {
  useWindowGroup.setState({
    tabs: [
      { label: "main", name: "Frontend", root: "/front", current: true },
      { label: "dormant-1", name: "Backend", root: "/back", current: false, dormant: true },
    ],
  });
  render(<ProjectWindowRail showNames />);
  const backend = screen.getByRole("button", { name: "Backend" });
  expect(backend).toHaveAttribute("data-dormant", "");
  expect(backend).toHaveClass(styles.dormant!);
  expect(backend).toHaveAttribute("data-tooltip", "/back (Sleeping)");
  expect(backend.textContent).toContain("Backend");
  const front = screen.getByRole("button", { name: "Frontend" });
  expect(front).toHaveAttribute("data-tooltip", "/front");
  expect(front.hasAttribute("data-dormant")).toBe(false);
  expect(front).not.toHaveClass(styles.dormant!);

  fireEvent.click(backend);
  expect(executeAction).toHaveBeenLastCalledWith("window.selectTab", "dormant-1");
  fireEvent.contextMenu(backend);
  const items = useContextMenuStore.getState().menu!.items;
  expect(items.some((i) => "label" in i && i.label === "Hibernate Tab")).toBe(false);
  expect(items.some((i) => "label" in i && i.label === "Close Tab")).toBe(true);
});
