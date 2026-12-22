import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const page = vi.hoisted(() => ({ focus: null as string | null, listeners: new Set<() => void>() }));
vi.mock("@/workbench/contributions", async (original) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await original<typeof import("@/workbench/contributions")>()),
    useSettingsPageFocus: () => {
      const focus = useSyncExternalStore(
        (listener) => (page.listeners.add(listener), () => page.listeners.delete(listener)),
        () => page.focus,
      );
      return {
        focus,
        consume: () => {
          page.focus = null;
          page.listeners.forEach((listener) => listener());
        },
      };
    },
  };
});

import { useSettingFocus } from "./settingFocus";
import styles from "./SettingFocus.module.css";

function Page() {
  const ref = useRef<HTMLDivElement>(null);
  useSettingFocus("fontSize", ref, (root) => root.querySelector("input"));
  return (
    <div ref={ref} data-testid="row">
      <input aria-label="Size" />
    </div>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.useRealTimers();
  page.focus = null;
});

it("marks the setting until the highlight ends, though consuming the focus renders again", () => {
  page.focus = "fontSize";
  const { getByTestId, getByLabelText } = render(<Page />);
  const row = getByTestId("row");
  expect(page.focus).toBeNull();
  act(() => vi.advanceTimersToNextFrame());
  expect(row.classList.contains(styles.focused!)).toBe(true);
  expect(getByLabelText("Size")).toHaveFocus();
  expect(row.scrollIntoView).toHaveBeenCalledOnce();
  act(() => vi.advanceTimersByTime(2200));
  expect(row.classList.contains(styles.focused!)).toBe(false);
});

it("ignores another setting's key", () => {
  page.focus = "lineHeight";
  const { getByTestId } = render(<Page />);
  act(() => vi.advanceTimersToNextFrame());
  expect(getByTestId("row").classList.contains(styles.focused!)).toBe(false);
  expect(page.focus).toBe("lineHeight");
});
