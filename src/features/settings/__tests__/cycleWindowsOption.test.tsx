import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { usePlatform } from "@/platform/platformInfo";
import { validateSettings } from "../model/schema";
import { useSettingsDialog } from "../model/staging";
import { BEHAVIOR_PAGES } from "../pages/behavior";

const LABEL = "Switch only between windows on the current desktop";
const savedPlatform = usePlatform.getState();
const savedDialog = useSettingsDialog.getState();
afterEach(() => {
  usePlatform.setState(savedPlatform);
  useSettingsDialog.setState(savedDialog);
});

const option = BEHAVIOR_PAGES.flatMap((p) => p.sections ?? [])
  .flatMap((s) => s.options)
  .find((o) => o.label === LABEL);
if (option?.kind !== "custom") throw new Error("option missing");
const CycleWindowsOption = option.component;

it("is off until turned on, and reads only a boolean", () => {
  const read = (general: unknown) => validateSettings({ general } as never).general.cycleWindowsOnCurrentDesktop;
  expect(read(undefined)).toBe(false);
  expect(read({ cycleWindowsOnCurrentDesktop: "yes" })).toBe(false);
  expect(read({ cycleWindowsOnCurrentDesktop: true })).toBe(true);
});

it("stages the choice on macOS", () => {
  usePlatform.setState({ os: "macos" });
  render(<CycleWindowsOption />);
  const toggle = screen.getByRole("checkbox", { name: LABEL });
  expect(toggle).not.toBeChecked();
  fireEvent.click(toggle);
  expect(useSettingsDialog.getState().staged["global|general.cycleWindowsOnCurrentDesktop"]?.value).toBe(true);
});

it.each(["windows", "linux"])("is not offered on %s", (os) => {
  usePlatform.setState({ os });
  render(<CycleWindowsOption />);
  expect(screen.queryByText(LABEL)).toBeNull();
});
