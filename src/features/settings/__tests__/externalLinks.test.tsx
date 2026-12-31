import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { PageContext } from "../components/context";
import { DEFAULT_SETTINGS } from "../model/schema";
import { openSettings, stagedValue, useSettingsDialog } from "../model/staging";
import { BuiltInServer, ExternalLinks } from "../pages/execution";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true };
});

const pageId = "build.debugger";
const contexts = { global: { pageId, scope: "global" }, project: { pageId, scope: "project" } } as const;
const key = "debugger.allowExternalLinks";
const serverKey = "debugger.builtInServerEnabled";

function show(scope: "global" | "project") {
  render(
    <PageContext.Provider value={contexts[scope]}>
      <BuiltInServer />
      <ExternalLinks />
    </PageContext.Provider>,
  );
}

beforeEach(() => {
  useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS), project: null });
  openSettings(pageId);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("stages the global switch until Apply", () => {
  show("global");
  const toggle = screen.getByRole("checkbox", { name: "Allow external applications to open links" });
  expect(toggle).toBeChecked();
  fireEvent.click(toggle);
  expect(stagedValue(useSettingsDialog.getState(), "global", key)).toBe(false);
  expect(useProject.getState().settings?.debugger?.allowExternalLinks).toBe(true);
});

it("turns off the built-in server, and the links that need it", () => {
  show("global");
  const links = screen.getByRole("checkbox", { name: "Allow external applications to open links" });
  expect(links).toBeEnabled();
  fireEvent.click(screen.getByRole("checkbox", { name: "Enable built-in server" }));
  expect(stagedValue(useSettingsDialog.getState(), "global", serverKey)).toBe(false);
  expect(links).toBeDisabled();
});

it("does not offer a per-project override", () => {
  show("project");
  expect(screen.queryByRole("checkbox")).toBeNull();
});
