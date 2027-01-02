import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerActions } from "@/platform/actions";
import { PageContext } from "../components/context";
import { validateSettings } from "../model/schema";
import { useSettingsDialog } from "../model/staging";
import { SETTINGS_SYNC_PAGE } from "../pages/settingsSync";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true };
});

// The local confirmation in the Settings window; held pending so the test can assert the sync is
// forwarded only after the user answers it here, not in the project window behind this one.
const { ask, answerAsk } = vi.hoisted(() => {
  const answerAsk = { current: (_r: { button: string; checked: boolean }) => {} };
  const ask = vi.fn(
    (_request: { title: string; focusCancel?: boolean }) =>
      new Promise<{ button: string; checked: boolean }>((resolve) => {
        answerAsk.current = resolve;
      }),
  );
  return { ask, answerAsk };
});
vi.mock("@/workbench/messages", () => ({ ask }));

const replaceLocal = vi.fn();
const replaceRemote = vi.fn();
let disposeActions = () => {};
const savedDialog = useSettingsDialog.getState();
const CONTEXT = { pageId: "general.settingsSync", scope: "global" } as const;

const syncOption = (SETTINGS_SYNC_PAGE.sections ?? [])
  .flatMap((s) => s.options)
  .find((o) => o.kind === "custom" && o.label === "Sync Now");
const SyncNowRow = (syncOption as Extract<NonNullable<typeof syncOption>, { kind: "custom" }>).component;

beforeEach(() => {
  const settings = validateSettings({
    settingsSync: { backend: "git", repository: "https://example.com/settings.git" },
  });
  useSettingsDialog.setState({ base: settings, globalBase: settings, staged: {} });
  disposeActions = registerActions([
    { id: "file.syncSettings", title: "Sync Settings Now", run: vi.fn() },
    { id: "file.syncSettingsReplaceLocal", title: "Overwrite This Computer's Settings…", run: replaceLocal },
    { id: "file.syncSettingsReplaceRemote", title: "Overwrite Repository Settings…", run: replaceRemote },
  ]);
});

afterEach(() => {
  cleanup();
  disposeActions();
  useSettingsDialog.setState(savedDialog, true);
  ask.mockClear();
  replaceLocal.mockClear();
  replaceRemote.mockClear();
});

function mount() {
  render(
    <PageContext.Provider value={CONTEXT}>
      <SyncNowRow />
    </PageContext.Provider>,
  );
}

async function openMenuAndPick(name: RegExp) {
  await userEvent.click(screen.getByRole("button", { name: "Overwrite Settings" }));
  await userEvent.click(await screen.findByRole("menuitem", { name }));
}

describe("Settings Sync overwrite confirmation", () => {
  it("confirms in this window, then forwards the local overwrite with the skip-confirm flag", async () => {
    mount();
    await openMenuAndPick(/Overwrite This Computer's Settings/);

    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]?.[0].title).toBe("Settings Sync");
    expect(ask.mock.calls[0]?.[0].focusCancel).toBe(true);
    expect(replaceLocal).not.toHaveBeenCalled();

    answerAsk.current({ button: "ok", checked: false });
    await waitFor(() => expect(replaceLocal).toHaveBeenCalledTimes(1));
    expect(replaceLocal.mock.calls[0]?.[0].arg).toBe(true);
    expect(replaceRemote).not.toHaveBeenCalled();
  });

  it("forwards the repository overwrite the same way", async () => {
    mount();
    await openMenuAndPick(/Overwrite Repository Settings/);

    expect(ask).toHaveBeenCalledTimes(1);
    expect(replaceRemote).not.toHaveBeenCalled();

    answerAsk.current({ button: "ok", checked: false });
    await waitFor(() => expect(replaceRemote).toHaveBeenCalledTimes(1));
    expect(replaceRemote.mock.calls[0]?.[0].arg).toBe(true);
    expect(replaceLocal).not.toHaveBeenCalled();
  });

  it("syncs nothing when the local confirmation is cancelled", async () => {
    mount();
    await openMenuAndPick(/Overwrite This Computer's Settings/);
    expect(ask).toHaveBeenCalledTimes(1);

    answerAsk.current({ button: "cancel", checked: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(replaceLocal).not.toHaveBeenCalled();
    expect(replaceRemote).not.toHaveBeenCalled();
  });
});
