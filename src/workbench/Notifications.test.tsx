import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { Balloons } from "./Notifications";
import { BALLOON_TIMEOUT, clearNotifications, dismissBalloon, notify, useNotifications } from "./notificationStore";

afterEach(() => {
  clearNotifications();
  useProject.setState({ settings: null });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function balloonTitles() {
  return [...document.querySelectorAll("[data-level]")].map((el) => el.textContent ?? "");
}

describe("balloon queue", () => {
  it("drops info balloons beyond the newest three so they never surface later", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    render(<Balloons />);
    act(() => {
      notify({ level: "info", title: "One" });
      notify({ level: "info", title: "Two" });
      notify({ level: "info", title: "Three" });
      notify({ level: "info", title: "Four" });
      notify({ level: "info", title: "Five" });
    });
    expect(screen.queryByText("One")).toBeNull();
    expect(screen.queryByText("Two")).toBeNull();
    expect(screen.getByText("Three")).toBeInTheDocument();
    expect(screen.getByText("Four")).toBeInTheDocument();
    expect(screen.getByText("Five")).toBeInTheDocument();
    expect(
      useNotifications
        .getState()
        .items.filter((n) => n.balloon)
        .map((n) => n.title),
    ).toEqual(["Five", "Four", "Three"]);
    expect(useNotifications.getState().items.find((n) => n.title === "One")).toMatchObject({
      balloon: false,
      read: false,
    });

    act(() => vi.advanceTimersByTime(BALLOON_TIMEOUT.info! + 10));
    expect(balloonTitles()).toEqual([]);
    expect(screen.queryByText("One")).toBeNull();
    expect(screen.queryByText("Two")).toBeNull();
  });

  it("does not show a waiting info balloon after sticky errors close", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    render(<Balloons />);
    act(() => {
      notify({ level: "info", title: "Indexed" });
      notify({ level: "error", title: "Error A" });
      notify({ level: "error", title: "Error B" });
      notify({ level: "error", title: "Error C" });
    });
    expect(screen.queryByText("Indexed")).toBeNull();
    expect(screen.getByText("Error A")).toBeInTheDocument();
    expect(screen.getByText("Error B")).toBeInTheDocument();
    expect(screen.getByText("Error C")).toBeInTheDocument();

    act(() => vi.advanceTimersByTime(BALLOON_TIMEOUT.info! + 10));
    const errors = useNotifications.getState().items.filter((n) => n.level === "error");
    act(() => {
      for (const n of errors) dismissBalloon(n.id);
    });
    expect(screen.queryByText("Indexed")).toBeNull();
    expect(useNotifications.getState().items.find((n) => n.title === "Indexed")).toMatchObject({
      balloon: false,
      read: false,
      logged: true,
    });
  });

  it("keeps error balloons when a later info notification arrives", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    render(<Balloons />);
    act(() => {
      notify({ level: "error", title: "Error A" });
      notify({ level: "error", title: "Error B" });
      notify({ level: "error", title: "Error C" });
      notify({ level: "info", title: "Saved" });
    });
    expect(screen.queryByText("Saved")).toBeNull();
    expect(screen.getByText("Error A")).toBeInTheDocument();
    expect(screen.getByText("Error B")).toBeInTheDocument();
    expect(screen.getByText("Error C")).toBeInTheDocument();
    expect(useNotifications.getState().items.find((n) => n.title === "Saved")).toMatchObject({
      balloon: false,
      read: false,
    });
  });

  it("lets a sticky balloon give way only to another sticky balloon", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    render(<Balloons />);
    const open = { label: "Open", run: () => {} };
    act(() => {
      notify({ level: "info", title: "Sticky A", sticky: true, actions: [open] });
      notify({ level: "info", title: "Sticky B", sticky: true, actions: [open] });
      notify({ level: "info", title: "Sticky C", sticky: true, actions: [open] });
      notify({ level: "info", title: "Later info" });
    });
    expect(screen.queryByText("Later info")).toBeNull();
    expect(screen.getByText("Sticky A")).toBeInTheDocument();
    expect(screen.getByText("Sticky B")).toBeInTheDocument();
    expect(screen.getByText("Sticky C")).toBeInTheDocument();

    act(() => notify({ level: "error", title: "Build failed" }));
    expect(screen.queryByText("Sticky A")).toBeNull();
    expect(screen.getByText("Sticky B")).toBeInTheDocument();
    expect(screen.getByText("Sticky C")).toBeInTheDocument();
    expect(screen.getByText("Build failed")).toBeInTheDocument();
  });

  it("removes an unlogged balloon that does not fit among the visible three", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    useProject.setState({
      settings: { notifications: { groups: { system: { log: false } } } } as never,
    });
    render(<Balloons />);
    act(() => {
      notify({ level: "info", title: "Unlogged one" });
      notify({ level: "info", title: "Unlogged two" });
      notify({ level: "info", title: "Unlogged three" });
      notify({ level: "info", title: "Unlogged four" });
    });
    expect(screen.queryByText("Unlogged one")).toBeNull();
    expect(useNotifications.getState().items.map((n) => n.title)).toEqual([
      "Unlogged four",
      "Unlogged three",
      "Unlogged two",
    ]);
  });
});
