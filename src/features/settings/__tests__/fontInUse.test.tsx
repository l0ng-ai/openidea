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

/** The #8168 reporter's setup: Comic Mono 15 px with Sarasa Fixed SC, for the editor and the interface. */
function reporterSettings(): Settings {
  let s = structuredClone(DEFAULT_SETTINGS) as Settings;
  for (const [key, value] of [
    ["editor.fontFamily", "Comic Mono"],
    ["editor.fallbackFont", "Sarasa Fixed SC"],
    ["editor.fontSize", 15],
    ["appearance.useCustomFont", true],
    ["appearance.uiFontFamily", "Comic Mono"],
    ["appearance.uiFontFallback", "Sarasa Fixed SC"],
    ["appearance.uiFontSize", 15],
  ] as const)
    s = setAt(s, key, value) as Settings;
  return s;
}

beforeEach(() => {
  setLocale("en");
  current = reporterSettings();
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

async function openPage(page: string) {
  render(
    <>
      <SettingsDialog />
      <MessagesHost />
    </>,
  );
  await act(async () => {
    await executeAction("file.settings", page);
  });
  return screen.getByRole("dialog", { name: "Settings" });
}

/** What a font section shows: each field's text (or placeholder when empty) and whether it can be edited. */
function fields(dialog: HTMLElement, names: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(names).map(([label, name]) => {
      const input = within(dialog).getByLabelText(name, { selector: "input" }) as HTMLInputElement;
      return [label, `${input.value || `(${input.placeholder})`}${input.disabled ? ", disabled" : ""}`];
    }),
  );
}

describe("font sections that follow another font show the font in use", () => {
  it("Tools › Terminal with Use editor font", async () => {
    const dialog = await openPage("tools.terminal");
    const terminal = { font: "Terminal font", fallback: "Terminal fallback font", size: "Terminal font size" };
    expect(fields(dialog, terminal)).toEqual({
      font: "Comic Mono, disabled",
      fallback: "(Sarasa Fixed SC)",
      size: "15, disabled",
    });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Use editor font" }));
    expect(fields(dialog, terminal)).toEqual({ font: "JetBrains Mono", fallback: "(None)", size: "13" });
  });

  it("Agents › Chat with Use interface font", async () => {
    const dialog = await openPage("agents.chat");
    const chat = { font: "Chat font", fallback: "Chat fallback font", size: "Chat font size" };
    expect(fields(dialog, chat)).toEqual({
      font: "Comic Mono, disabled",
      fallback: "Sarasa Fixed SC, disabled",
      size: "15, disabled",
    });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Use interface font" }));
    expect(fields(dialog, chat)).toEqual({ font: "Inter", fallback: "(None)", size: "13" });
  });

  it("Agents › Chat with Use default code font", async () => {
    current = setAt(current, "agents.codeFontFamily", "Cascadia Code") as Settings;
    current = setAt(current, "agents.codeFontFallback", "Sarasa Mono SC") as Settings;
    current = setAt(current, "agents.codeFontSize", 17) as Settings;
    useProject.setState({ settings: current });
    const dialog = await openPage("agents.chat");
    const code = { font: "Chat code font", fallback: "Chat code fallback font", size: "Chat code font size" };
    expect(fields(dialog, code)).toEqual({
      font: "JetBrains Mono, disabled",
      fallback: "(None), disabled",
      size: "13, disabled",
    });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Use default code font" }));
    expect(fields(dialog, code)).toEqual({ font: "Cascadia Code", fallback: "Sarasa Mono SC", size: "17" });
  });

  it("scrolls to and focuses the Chat font size control when opened as agents.chat#font", async () => {
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      // Custom chat font enabled: focuses the editable Chat font size input.
      current = setAt(current, "agents.chatUseUiFont", false) as Settings;
      current = setAt(current, "agents.chatFontSize", 16) as Settings;
      useProject.setState({ settings: current });
      const dialog = await openPage("agents.chat#font");
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", inline: "nearest" });
      await vi.waitFor(() => {
        expect(within(dialog).getByLabelText("Chat font size", { selector: "input" })).toHaveFocus();
      });

      // Following interface font: focuses the enabled Use interface font checkbox instead of the disabled size input.
      act(() => closeSettings());
      cleanup();
      scrollIntoView.mockClear();
      current = setAt(current, "agents.chatUseUiFont", true) as Settings;
      useProject.setState({ settings: current });
      const dialogUi = await openPage("agents.chat#font");
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", inline: "nearest" });
      await vi.waitFor(() => {
        expect(within(dialogUi).getByRole("checkbox", { name: "Use interface font" })).toHaveFocus();
      });
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("scrolls to and focuses the Tool Window font size control when opened as agents.chat#toolWindowFont", async () => {
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      // Custom tool window font size enabled: focuses the editable Tool window font size input.
      current = setAt(current, "agents.toolWindowUseUiFont", false) as Settings;
      current = setAt(current, "agents.toolWindowFontSize", 16) as Settings;
      useProject.setState({ settings: current });
      const dialog = await openPage("agents.chat#toolWindowFont");
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", inline: "nearest" });
      const sizeInput = within(dialog).getByLabelText("Tool window font size", { selector: "input" });
      expect(sizeInput).toHaveValue("16");
      await vi.waitFor(() => {
        expect(sizeInput).toHaveFocus();
      });

      // Following interface font: focuses the enabled Follow interface font checkbox and shows the UI font size.
      act(() => closeSettings());
      cleanup();
      scrollIntoView.mockClear();
      current = setAt(current, "agents.toolWindowUseUiFont", true) as Settings;
      useProject.setState({ settings: current });
      const dialogUi = await openPage("agents.chat#toolWindowFont");
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", inline: "nearest" });
      expect(within(dialogUi).getByLabelText("Tool window font size", { selector: "input" })).toBeDisabled();
      expect(within(dialogUi).getByLabelText("Tool window font size", { selector: "input" })).toHaveValue("15");
      await vi.waitFor(() => {
        expect(within(dialogUi).getByRole("checkbox", { name: "Follow interface font" })).toHaveFocus();
      });
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });
});
