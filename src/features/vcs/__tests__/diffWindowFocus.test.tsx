import { act, render, screen, waitFor } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, expect, it, vi } from "vitest";
import { installInitialFocus } from "@/platform/initialFocus";

vi.mock("../DiffEditor", () => ({
  DiffEditor: (props: { input: { data: { path: string } } }) => (
    <div data-testid="diff-view" data-path={props.input.data.path}>
      <div data-testid="diff-text" tabIndex={-1} />
    </div>
  ),
}));
vi.mock("../store", async (original) => ({
  ...(await original<typeof import("../store")>()),
  refreshNow: async () => {},
}));
vi.mock("@/editor/core/embeddedDocuments", () => ({
  activateEmbeddedDocuments: () => ({ dirty: () => false, save: async () => {}, dispose: async () => {} }),
}));

import { activateDiffWindow, DiffWindow } from "../DiffWindow";
import { workingDiffData, type DiffData } from "../diffInput";

let uninstallFocus: (() => void) | undefined;
afterEach(() => {
  uninstallFocus?.();
  clearMocks();
});

/** Answers the diff window's start-up requests; each `openidea://launch` takes the next of `launches`. */
function mockDiffWindowHost(launches: DiffData[]) {
  mockWindows("diff-main-1");
  mockIPC(
    (command) => {
      switch (command) {
        case "window_take_launch": {
          const pending = launches.shift();
          return pending ? { diffWindow: pending } : null;
        }
        case "project_current":
          return { name: "repo", root: "/repo", settings: { files: { autoSave: false } } };
        case "vcs_roots":
          return [{ root: "/repo" }];
      }
      return null;
    },
    { shouldMockEvents: true },
  );
}

/** The element the diff's text takes focus from: DiffEditor hands a focused host on to its text. */
const host = (view: HTMLElement) => view.closest<HTMLElement>("[data-editor-focus]");

/** Boots the window as `bootAuxiliaryWindow` does: the shared focus rule, then the diff window. */
function bootDiffWindow() {
  uninstallFocus = installInitialFocus(window, () => {});
  return activateDiffWindow("main");
}

it("focuses the diff as soon as it shows, so the first F7 goes to it (#7250's separate window)", async () => {
  mockDiffWindowHost([workingDiffData("/repo/a.ts")]);
  const stop = bootDiffWindow();
  render(<DiffWindow />);

  const view = await screen.findByTestId("diff-view");
  expect(host(view)).not.toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(host(view)));
  stop();
});

it("focuses the next diff the window is handed in place of the one that had focus", async () => {
  const launches = [workingDiffData("/repo/a.ts")];
  mockDiffWindowHost(launches);
  const stop = bootDiffWindow();
  render(<DiffWindow />);
  await waitFor(() => expect(document.activeElement).toBe(host(screen.getByTestId("diff-view"))));
  // As after F7 or a click: focus in the first diff's text.
  act(() => screen.getByTestId("diff-text").focus());

  launches.push(workingDiffData("/repo/b.ts"));
  await act(() => emit("openidea://launch"));

  await waitFor(() => expect(screen.getByTestId("diff-view").dataset.path).toBe("/repo/b.ts"));
  await waitFor(() => expect(document.activeElement).toBe(host(screen.getByTestId("diff-view"))));
  stop();
});
