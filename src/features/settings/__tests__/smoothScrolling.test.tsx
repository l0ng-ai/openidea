import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { usePlatform } from "@/platform/platformInfo";
import { installSmoothWheel, WHEEL_DEVICE_EVENT } from "@/platform/smoothWheel";
import { applyAppearanceOptions } from "../appearanceRuntime";
import { validateSettings } from "../model/schema";
import { SmoothScrollingRow } from "../pages/behavior";

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

const os = usePlatform.getState().os;
afterEach(() => {
  cleanup();
  usePlatform.setState({ os });
});

it("offers Smooth scrolling on macOS, saying what it leaves alone, and not on Windows", () => {
  usePlatform.setState({ os: "macos" });
  const { unmount } = render(<SmoothScrollingRow />);
  expect(screen.getByText("Smooth scrolling")).toBeTruthy();
  expect(screen.getByText(/Trackpad and Magic Mouse scrolling doesn't change/)).toBeTruthy();
  unmount();
  usePlatform.setState({ os: "windows" });
  render(<SmoothScrollingRow />);
  expect(screen.queryByText("Smooth scrolling")).toBeNull();
});

it("applies the setting to a notched wheel at once", () => {
  usePlatform.setState({ os: "macos" });
  const dispose = installSmoothWheel(window);
  const add = vi.spyOn(window, "addEventListener");
  const remove = vi.spyOn(window, "removeEventListener");
  const types = (spy: typeof add | typeof remove) => spy.mock.calls.map(([type]) => type);
  applyAppearanceOptions(validateSettings({ appearance: { smoothScrolling: false } }));
  window.dispatchEvent(new CustomEvent(WHEEL_DEVICE_EVENT, { detail: true }));
  expect(types(add)).not.toContain("wheel");
  applyAppearanceOptions(validateSettings({}));
  expect(types(add)).toContain("wheel");
  remove.mockClear();
  applyAppearanceOptions(validateSettings({ appearance: { smoothScrolling: false } }));
  expect(types(remove)).toContain("wheel");
  dispose();
});
