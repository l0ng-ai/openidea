import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useProject } from "@/platform/project";
import { isMuted, suppressKeyInProject } from "@/workbench/notificationStore";
import { validateSettings } from "../model/schema";
import { applySettings, useSettingsDialog } from "../model/staging";
import { BEHAVIOR_PAGES } from "../pages/behavior";

const savedDialog = useSettingsDialog.getState();
const savedProject = useProject.getState();

const option = BEHAVIOR_PAGES.find((p) => p.id === "notifications")
  ?.sections?.flatMap((s) => s.options)
  .find((o) => o.kind === "custom" && o.label === "Popup type");
if (option?.kind !== "custom") throw new Error("option missing");
const NotificationGroups = option.component;

const rows = () =>
  within(screen.getByRole("region", { name: "Muted notifications" }))
    .getAllByRole("listitem")
    .map((row) => row.textContent);

beforeEach(() => {
  localStorage.clear();
  useProject.setState({ project: { root: "/work/a", name: "a" } as never });
  suppressKeyInProject({ key: "npm.install", title: "Dependencies changed" });
  const base = validateSettings({
    notifications: { muted: [{ id: "npm.install", title: "Dependencies changed" }] },
  } as never);
  useSettingsDialog.setState({ base, globalBase: base });
});

afterEach(() => {
  localStorage.clear();
  useSettingsDialog.setState(savedDialog, true);
  useProject.setState(savedProject, true);
});

it("lists notifications muted everywhere and in this project, with their scope", () => {
  render(<NotificationGroups />);
  expect(rows()).toEqual(["Dependencies changedGlobalRestore", "Dependencies changedThis projectRestore"]);
});

it("restores a notification muted in this project on Apply", async () => {
  useSettingsDialog.setState({ globalBase: validateSettings({} as never), base: validateSettings({} as never) });
  render(<NotificationGroups />);
  expect(rows()).toEqual(["Dependencies changedThis projectRestore"]);

  fireEvent.click(screen.getByRole("button", { name: "Restore" }));
  expect(screen.queryByRole("region", { name: "Muted notifications" })).toBeNull();
  expect(isMuted({ key: "npm.install" })).toBe(true);

  await act(async () => {
    await applySettings();
  });
  expect(isMuted({ key: "npm.install" })).toBe(false);
  expect(screen.queryByRole("region", { name: "Muted notifications" })).toBeNull();
});

it("lists only what is muted everywhere without a project", () => {
  useProject.setState({ project: null });
  render(<NotificationGroups />);
  expect(rows()).toEqual(["Dependencies changedGlobalRestore"]);
});
