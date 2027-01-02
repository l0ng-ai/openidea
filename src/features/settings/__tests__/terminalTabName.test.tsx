import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "@/platform/ipc";
import { setLocale } from "@/platform/i18n";
import { executeAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";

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
import { DEFAULT_SETTINGS, setAt } from "../model/schema";
import { closeSettings } from "../model/staging";
import { SettingsDialog } from "../dialog/SettingsDialog";

let current: Settings;
let dispose: () => void = () => {};

beforeEach(() => {
  setLocale("en");
  current = structuredClone(DEFAULT_SETTINGS) as Settings;
  settingsSet.mockReset().mockImplementation(async (_scope: string, key: string, json: string) => {
    current = setAt(current, key, JSON.parse(json)) as Settings;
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
  useRemote.setState({ session: null });
});

async function openTabName() {
  render(<SettingsDialog />);
  await act(async () => {
    await executeAction("file.settings", "tools.terminal");
  });
  const dialog = screen.getByRole("dialog", { name: "Settings" });
  return { dialog, field: within(dialog).getByLabelText(/^Default Tab name/, { selector: "input" }) };
}

describe("Tools › Terminal › Default Tab name", () => {
  it("is empty by default and saves a typed Local", async () => {
    const { dialog, field } = await openTabName();
    expect(field).toHaveValue("");
    expect(field).toHaveAttribute("placeholder", "Local");

    fireEvent.change(field, { target: { value: "Local" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    });
    expect(settingsSet).toHaveBeenCalledExactlyOnceWith("global", "terminal.tabName", JSON.stringify("Local"));
  });

  it("shows the host an empty name stands for in a remote window", async () => {
    useRemote.setState({ session: { host: "devbox", os: "linux", root: "/repo", commands: [] } as never });
    const { field } = await openTabName();
    expect(field).toHaveAttribute("placeholder", "devbox");
  });
});
