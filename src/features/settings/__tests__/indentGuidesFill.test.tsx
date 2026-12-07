import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessagesHost } from "@/workbench/messages";
import type { Settings } from "@/platform/ipc";
import { setLocale } from "@/platform/i18n";
import { executeAction } from "@/platform/actions";
import { useProject } from "@/platform/project";

const settingsSet = vi.fn();
const settingsGet = vi.fn();
const settingsGetGlobal = vi.fn();

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      settingsSet: (...a: unknown[]) => settingsSet(...a),
      settingsGet: () => settingsGet(),
      settingsGetGlobal: () => settingsGetGlobal(),
    },
  };
});

import { activate } from "..";
import { DEFAULT_SETTINGS, setAt, validateSettings } from "../model/schema";
import { closeSettings } from "../model/staging";
import { SettingsDialog } from "../dialog/SettingsDialog";

let current: Settings;
let dispose: () => void = () => {};

beforeEach(() => {
  setLocale("en");
  current = structuredClone(DEFAULT_SETTINGS) as Settings;
  settingsSet.mockReset().mockImplementation(async (_scope: string, key: string, json: string) => {
    current = setAt(current, key, JSON.parse(json));
    return { status: "ok", data: current };
  });
  settingsGet.mockReset().mockImplementation(async () => current);
  settingsGetGlobal.mockReset().mockImplementation(async () => current);
  useProject.setState({ settings: current, project: null });
  dispose = activate();
});

afterEach(() => {
  act(() => closeSettings());
  cleanup();
  dispose();
});

async function openDialog() {
  render(
    <>
      <SettingsDialog />
      <MessagesHost />
    </>,
  );
  await act(async () => {
    await executeAction("file.settings", "editor.general.appearance");
  });
  return screen.getByRole("dialog", { name: "Settings" });
}

const fillBox = (dialog: HTMLElement) => within(dialog).getByRole("checkbox", { name: "Fill indent levels" });
const rainbowBox = (dialog: HTMLElement) => within(dialog).getByRole("checkbox", { name: "Rainbow indent guides" });

describe("Fill indent levels (Rainbow indent guides)", () => {
  it("is off by default and disabled while Rainbow indent guides is off", async () => {
    const dialog = await openDialog();
    expect(rainbowBox(dialog)).not.toBeChecked();
    expect(fillBox(dialog)).toBeDisabled();
    fireEvent.click(rainbowBox(dialog));
    expect(fillBox(dialog)).toBeEnabled();
    expect(fillBox(dialog)).not.toBeChecked();
  });

  it("stages and applies the setting when checked", async () => {
    const dialog = await openDialog();
    fireEvent.click(rainbowBox(dialog));
    fireEvent.click(fillBox(dialog));
    expect(fillBox(dialog)).toBeChecked();
    const apply = within(dialog).getByRole("button", { name: "Apply" });
    await act(async () => fireEvent.click(apply));
    const call = settingsSet.mock.calls.find(([, key]) => key === "editor.appearance.rainbowIndentGuidesFill");
    expect(call).toBeTruthy();
    expect(call![2]).toBe("true");
    expect(validateSettings(current).editor.appearance.rainbowIndentGuidesFill).toBe(true);
  });
});
