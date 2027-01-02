import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { PageContext, type PageContextValue } from "../components/context";
import { applySettings, openSettings, stagedValue, useSettingsDialog, type PersistDeps } from "../model/staging";
import { OptionsPage } from "../pages/OptionsPage";
import type { Settings } from "@/platform/ipc";

import { DEFAULT_SETTINGS, setAt, validateSettings } from "../model/schema";
import { TOOLS_PAGES } from "../pages/tools";

const MOBILE_PAIRING_CONTEXT: PageContextValue = { pageId: "tools.mobilePairing", scope: "global" };

afterEach(cleanup);

describe("mobile pairing custom relay checkbox", () => {
  it("defaults to off and preserves existing relay URLs", () => {
    expect(DEFAULT_SETTINGS.mobile.useOnlyCustomRelays).toBe(false);
    expect(validateSettings({ mobile: { relayUrls: "https://relay.example.net" } }).mobile).toEqual({
      relayUrls: "https://relay.example.net",
      useOnlyCustomRelays: false,
    });
  });

  it("uses an adjacent checkbox and round-trips true and false", () => {
    const page = TOOLS_PAGES.find((page) => page.id === "tools.mobilePairing")!;
    const options = page.sections!.flatMap((section) => section.options);
    expect(options).toMatchObject([
      { kind: "text", key: "mobile.relayUrls" },
      { kind: "toggle", key: "mobile.useOnlyCustomRelays", label: "Use only custom relays" },
    ]);
    const enabled = setAt(DEFAULT_SETTINGS, "mobile.useOnlyCustomRelays", true);
    expect(validateSettings(JSON.parse(JSON.stringify(enabled))).mobile.useOnlyCustomRelays).toBe(true);
    const disabled = setAt(enabled, "mobile.useOnlyCustomRelays", false);
    expect(validateSettings(JSON.parse(JSON.stringify(disabled))).mobile.useOnlyCustomRelays).toBe(false);
  });

  it("renders the adjacent checkbox, stages and applies both states through settings persistence", async () => {
    const page = TOOLS_PAGES.find((p) => p.id === "tools.mobilePairing")!;
    let current: Settings = structuredClone(DEFAULT_SETTINGS) as Settings;
    useProject.setState({ settings: current, project: null });
    openSettings(page.id);
    render(
      <PageContext.Provider value={MOBILE_PAIRING_CONTEXT}>
        <OptionsPage spec={page} />
      </PageContext.Provider>,
    );
    const checkbox = screen.getByRole("checkbox", { name: "Use only custom relays" });
    expect(checkbox).not.toBeChecked();
    expect(screen.getByRole("textbox", { name: "Relay URLs" })).toBeEnabled();
    const deps = {
      set: vi.fn(async (_scope, key, json) => {
        current = setAt(current, key, JSON.parse(json));
        return current;
      }),
      setSecret: vi.fn(async () => {}),
      reload: vi.fn(async () => useProject.setState({ settings: current })),
      backend: true,
    } satisfies PersistDeps;
    fireEvent.click(checkbox);
    expect(stagedValue(useSettingsDialog.getState(), "global", "mobile.useOnlyCustomRelays")).toBe(true);
    await act(async () => expect(await applySettings(deps)).toBe(true));
    expect(deps.set).toHaveBeenCalledWith("global", "mobile.useOnlyCustomRelays", "true");
    expect(useProject.getState().settings?.mobile?.useOnlyCustomRelays).toBe(true);
    fireEvent.click(checkbox);
    await act(async () => expect(await applySettings(deps)).toBe(true));
    expect(deps.set).toHaveBeenLastCalledWith("global", "mobile.useOnlyCustomRelays", "false");
    expect(useProject.getState().settings?.mobile?.useOnlyCustomRelays).toBe(false);
  });
});
