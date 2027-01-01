import { afterEach, expect, it, vi } from "vitest";

const key = "openidea.mobile.tabs";
const oldDefault = ["agents", "editor", "git", "database"];
const newDefault = ["agents", "tool:project", "git", "database"];

afterEach(() => {
  localStorage.removeItem(key);
  vi.resetModules();
});

it("defaults to Project and lets Editor take any of the four slots", async () => {
  const { useMobileTabs, toggleTab, moveTab } = await import("./tabs");
  expect(useMobileTabs.getState().tabs).toEqual(newDefault);
  expect(toggleTab("editor")).toBe(false);
  toggleTab("tool:project");
  expect(toggleTab("editor")).toBe(true);
  moveTab(3, 1);
  expect(useMobileTabs.getState().tabs).toEqual(oldDefault);

  vi.resetModules();
  const reloaded = await import("./tabs");
  expect(reloaded.useMobileTabs.getState().tabs).toEqual(oldDefault);
  expect(reloaded.toggleTab("editor")).toBe(true);
  vi.resetModules();
  expect((await import("./tabs")).useMobileTabs.getState().tabs).toEqual(["agents", "git", "database"]);
});

it("updates the previous default without losing usage", async () => {
  localStorage.setItem(key, JSON.stringify({ tabs: oldDefault, usage: { git: 7 } }));
  const { useMobileTabs } = await import("./tabs");
  expect(useMobileTabs.getState()).toMatchObject({ tabs: newDefault, usage: { git: 7 } });
});

it("keeps a customized bar from the previous version", async () => {
  const tabs = ["tool:terminal", "git", "editor", "tool:project"];
  localStorage.setItem(key, JSON.stringify({ tabs }));
  const { useMobileTabs } = await import("./tabs");
  expect(useMobileTabs.getState().tabs).toEqual(tabs);
});
