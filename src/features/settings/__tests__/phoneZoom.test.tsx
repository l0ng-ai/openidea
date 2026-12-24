import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { setCommandsRunElsewhere } from "@/platform/choosePath";
import { useFormFactor } from "@/platform/formFactor";
import { useProject } from "@/platform/project";
import { setMachineRoute } from "@/platform/tauriCore";
import { loadPhoneZoom, PHONE_ZOOM_KEY, resetPhoneZoomForTests, savePhoneZoom } from "@/platform/zoom";

const mocks = vi.hoisted(() => ({
  tauri: false,
  settingsSet: vi.fn(),
  settingsGetGlobal: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => mocks.tauri,
    commands: {
      ...real.commands,
      settingsSet: (...args: unknown[]) => mocks.settingsSet(...args),
      settingsGetGlobal: (...args: unknown[]) => mocks.settingsGetGlobal(...args),
    },
  };
});

import { applyAppearanceOptions, zoomActions } from "../appearanceRuntime";
import { SettingsDialog } from "../dialog/SettingsDialog";
import { validateSettings } from "../model/schema";
import { closeSettings, openSettings, useSettingsDialog } from "../model/staging";
import { registerBuiltinPages } from "../pages/registry";

let unregisterPages: (() => void) | undefined;

beforeEach(() => {
  localStorage.clear();
  mocks.tauri = false;
  mocks.settingsSet.mockReset();
  mocks.settingsGetGlobal.mockReset().mockResolvedValue({});
  setCommandsRunElsewhere(true);
  setMachineRoute(() => null);
  useFormFactor.setState({ formFactor: "phone", touch: true });
  useProject.setState({ project: null, settings: { appearance: { zoom: 175 } } as never });
  resetPhoneZoomForTests();
  document.documentElement.style.removeProperty("zoom");
  document.documentElement.style.removeProperty("--phone-zoom");
  unregisterPages = registerBuiltinPages();
});

afterEach(() => {
  closeSettings();
  unregisterPages?.();
  cleanup();
  localStorage.clear();
  setCommandsRunElsewhere(false);
  setMachineRoute(null);
  useFormFactor.setState({ formFactor: "desktop", touch: false });
  resetPhoneZoomForTests();
  document.documentElement.style.removeProperty("zoom");
  document.documentElement.style.removeProperty("--phone-zoom");
});

describe("mobile device-local zoom", () => {
  it("ignores desktop appearance.zoom and applies the phone's own saved zoom instead", () => {
    savePhoneZoom(110);
    applyAppearanceOptions(validateSettings({ appearance: { zoom: 200 } }), document.documentElement);
    expect(document.documentElement.style.zoom).toBe("1.1");
    expect(document.documentElement.style.getPropertyValue("--phone-zoom")).toBe("1.1");
    expect(loadPhoneZoom()).toBe(110);
  });

  it("steps local phone zoom via zoomActions without writing desktop appearance.zoom", async () => {
    const actions = zoomActions();
    const zoomIn = actions.find((a) => a.id === "view.zoomIn")!;
    const reset = actions.find((a) => a.id === "view.resetZoom")!;

    await act(async () => {
      await zoomIn.run({} as never);
    });
    expect(loadPhoneZoom()).toBe(110);
    expect(document.documentElement.style.zoom).toBe("1.1");
    expect(mocks.settingsSet).not.toHaveBeenCalled();

    await act(async () => {
      await reset.run({} as never);
    });
    expect(loadPhoneZoom()).toBe(100);
    expect(document.documentElement.style.zoom).toBe("");
    expect(mocks.settingsSet).not.toHaveBeenCalled();
  });

  it("previews phone zoom live in Settings, reverts on Cancel, and persists locally on Apply without mutating desktop settings", async () => {
    render(<SettingsDialog />);
    await act(async () => openSettings("appearance"));

    const dialog = screen.getByRole("dialog");
    const appearanceItem = within(dialog).getByRole("treeitem", { name: "Appearance" });
    fireEvent.mouseDown(appearanceItem);
    fireEvent.click(appearanceItem);
    expect(within(dialog).getByText("Applies to this device only.")).toBeVisible();

    const zoomButton = within(dialog).getByRole("button", { name: "Zoom" });
    expect(zoomButton).toHaveTextContent("100%");
    fireEvent.click(zoomButton);
    fireEvent.click(screen.getByRole("option", { name: "125%" }));

    // Live preview applied immediately, but not yet persisted.
    expect(document.documentElement.style.zoom).toBe("1.25");
    expect(localStorage.getItem(PHONE_ZOOM_KEY)).toBeNull();

    // Cancel discards the preview and restores 100%.
    fireEvent.click(within(dialog).getByRole("button", { name: "Settings" }));
    const [cancelButton] = dialog.querySelectorAll<HTMLButtonElement>("[data-dialog-titlebar] button");
    fireEvent.click(cancelButton!);
    expect(document.documentElement.style.zoom).toBe("");
    expect(localStorage.getItem(PHONE_ZOOM_KEY)).toBeNull();

    // Reopen, pick 125%, and confirm (✓) to persist locally without touching desktop settings.
    await act(async () => openSettings("appearance"));
    const reopened = screen.getByRole("dialog");
    const reopenedAppearance = within(reopened).getByRole("treeitem", { name: "Appearance" });
    fireEvent.mouseDown(reopenedAppearance);
    fireEvent.click(reopenedAppearance);
    fireEvent.click(within(reopened).getByRole("button", { name: "Zoom" }));
    fireEvent.click(screen.getByRole("option", { name: "125%" }));
    expect(document.documentElement.style.zoom).toBe("1.25");

    fireEvent.click(within(reopened).getByRole("button", { name: "Settings" }));
    const titleButtons = reopened.querySelectorAll<HTMLButtonElement>("[data-dialog-titlebar] button");
    await act(async () => {
      fireEvent.click(titleButtons[1]!);
    });
    expect(localStorage.getItem(PHONE_ZOOM_KEY)).toBe("125");
    expect(document.documentElement.style.zoom).toBe("1.25");
    expect(mocks.settingsSet).not.toHaveBeenCalled();
  });

  it("saves device-local phone zoom and closes immediately even when desktop settingsGetGlobal hangs", async () => {
    mocks.tauri = true;
    mocks.settingsGetGlobal.mockImplementation(() => new Promise(() => {}));
    useProject.setState({
      project: { name: "app", root: "/repo/app" } as never,
      settings: { appearance: { zoom: 100 } } as never,
    });

    render(<SettingsDialog />);
    await act(async () => openSettings("appearance"));
    mocks.settingsGetGlobal.mockClear();

    const dialog = screen.getByRole("dialog");
    const appearanceItem = within(dialog).getByRole("treeitem", { name: "Appearance" });
    fireEvent.mouseDown(appearanceItem);
    fireEvent.click(appearanceItem);

    fireEvent.click(within(dialog).getByRole("button", { name: "Zoom" }));
    fireEvent.click(screen.getByRole("option", { name: "125%" }));

    const okButton = dialog.querySelector<HTMLButtonElement>("[data-dialog-default]")!;
    await act(async () => {
      fireEvent.click(okButton);
    });

    expect(mocks.settingsGetGlobal).not.toHaveBeenCalled();
    expect(useSettingsDialog.getState().open).toBe(false);
    expect(useSettingsDialog.getState().saving).toBe(false);
    expect(localStorage.getItem(PHONE_ZOOM_KEY)).toBe("125");
    expect(document.documentElement.style.zoom).toBe("1.25");
  });
});
