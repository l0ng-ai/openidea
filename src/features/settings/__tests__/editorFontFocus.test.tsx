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
});

describe("Editor › Font focus target", () => {
  it("scrolls to and focuses the Editor font Size input when opened as editor.font#fontSize", async () => {
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      render(
        <>
          <SettingsDialog />
          <MessagesHost />
        </>,
      );
      await act(async () => {
        await executeAction("file.settings", "editor.font#fontSize");
      });
      const dialog = screen.getByRole("dialog", { name: "Settings" });
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", inline: "nearest" });
      await vi.waitFor(() => {
        expect(within(dialog).getByLabelText("Size", { selector: "input" })).toHaveFocus();
      });
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("stages whole-pixel character width and previews its letter spacing", async () => {
    render(
      <>
        <SettingsDialog />
        <MessagesHost />
      </>,
    );
    await act(async () => {
      await executeAction("file.settings", "editor.font");
    });
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    const option = within(dialog).getByRole("checkbox", { name: "Round character width to whole pixels" });
    const preview = within(dialog).getByLabelText("Font preview") as HTMLTextAreaElement;
    expect(option).not.toBeChecked();
    expect(preview.style.letterSpacing).toBe("");
    fireEvent.click(option);
    expect(option).toBeChecked();
    expect(preview.style.letterSpacing).toBe("0px");
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet).toHaveBeenCalledWith("global", "editor.wholePixelWidth", "true");
  });
});
