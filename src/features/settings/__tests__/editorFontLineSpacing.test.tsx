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
const fontHeight = vi.fn(async (_family: string, size: number) => size * 1.2);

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

vi.mock("@/platform/fonts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/fonts")>()),
  measuredFontHeight: (family: string, size: number) => fontHeight(family, size),
}));

import { activate } from "..";
import { DEFAULT_SETTINGS, setAt } from "../model/schema";
import { closeSettings } from "../model/staging";
import { SettingsDialog } from "../dialog/SettingsDialog";

let current: Settings;
let dispose: () => void = () => {};

beforeEach(() => {
  setLocale("en");
  fontHeight.mockClear();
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
});

async function openFontPage() {
  render(
    <>
      <SettingsDialog />
      <MessagesHost />
    </>,
  );
  await act(async () => {
    await executeAction("file.settings", "editor.font");
  });
  return screen.getByRole("dialog", { name: "Settings" });
}

const lineInput = (dialog: HTMLElement) =>
  within(dialog).getByLabelText("Line height", { selector: "input" }) as HTMLInputElement;
const preview = (dialog: HTMLElement) => within(dialog).getByLabelText("Font preview") as HTMLTextAreaElement;

describe("Editor › Font line height multiplier", () => {
  it("keeps the current line height when switching to a multiplier and follows the font size", async () => {
    const dialog = await openFontPage();
    expect(lineInput(dialog)).toHaveValue("22");
    expect(preview(dialog).style.lineHeight).toBe("22px");

    fireEvent.click(within(dialog).getByRole("button", { name: "Line height unit" }));
    fireEvent.click(screen.getByRole("option", { name: "× font height" }));
    await vi.waitFor(() => expect(lineInput(dialog)).toHaveValue("1.41"));
    expect(preview(dialog).style.lineHeight).toBe("22px");

    fireEvent.change(lineInput(dialog), { target: { value: "1.5" } });
    expect(preview(dialog).style.lineHeight).toBe("24px");

    fireEvent.change(within(dialog).getByLabelText("Size", { selector: "input" }), { target: { value: "20" } });
    await vi.waitFor(() => expect(preview(dialog).style.lineHeight).toBe("36px"));

    fireEvent.click(within(dialog).getByRole("button", { name: "Line height unit" }));
    fireEvent.click(screen.getByRole("option", { name: "px" }));
    await vi.waitFor(() => expect(lineInput(dialog)).toHaveValue("36"));
    expect(preview(dialog).style.lineHeight).toBe("36px");
  });
});
