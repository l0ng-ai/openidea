import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { create } from "zustand";
import { useProject } from "@/platform/project";
import { ToolWindowStripe } from "./ToolWindows";
import { resetToolWindowLayout, useToolWindowLayout } from "./store";

beforeEach(() => {
  resetToolWindowLayout();
  useProject.setState({ settings: null });
});

afterEach(() => useProject.setState({ settings: null }));

it("hides stripe counts immediately and restores the current count when enabled", () => {
  const useCount = create(() => ({ count: 3 }));
  render(
    <ToolWindowStripe
      side="left"
      visible={useToolWindowLayout.getState().visible}
      windows={[
        {
          id: "git",
          title: "Git",
          icon: "folder",
          anchor: "left",
          component: () => null,
          useBadge: () => useCount((s) => s.count),
        },
      ]}
    />,
  );
  const button = screen.getByRole("button", { name: "Git" });
  expect(button).toHaveTextContent("3");
  act(() => useProject.setState({ settings: { appearance: { showToolWindowBadges: false } } }));
  expect(button).not.toHaveTextContent("3");
  act(() => useCount.setState({ count: 7 }));
  expect(button).not.toHaveTextContent("7");
  act(() => useProject.setState({ settings: { appearance: { showToolWindowBadges: true } } }));
  expect(button).toHaveTextContent("7");
  act(() => useCount.setState({ count: 0 }));
  expect(button).not.toHaveTextContent("0");
});

it("caps numeric counts above 99 and renders short string badges while respecting showToolWindowBadges", () => {
  const useBadgeValue = create<{ value: number | string | null }>(() => ({ value: 150 }));
  render(
    <ToolWindowStripe
      side="left"
      visible={useToolWindowLayout.getState().visible}
      windows={[
        {
          id: "plugin.demo.findings",
          title: "Findings",
          icon: "warning",
          anchor: "left",
          component: () => null,
          useBadge: () => useBadgeValue((s) => s.value),
        },
      ]}
    />,
  );
  const button = screen.getByRole("button", { name: "Findings" });
  expect(button).toHaveTextContent("99+");
  act(() => useBadgeValue.setState({ value: "!" }));
  expect(button).toHaveTextContent("!");
  act(() => useProject.setState({ settings: { appearance: { showToolWindowBadges: false } } }));
  expect(button).not.toHaveTextContent("!");
  act(() => useProject.setState({ settings: { appearance: { showToolWindowBadges: true } } }));
  expect(button).toHaveTextContent("!");
  act(() => useBadgeValue.setState({ value: "" }));
  expect(button).not.toHaveTextContent("!");
});
