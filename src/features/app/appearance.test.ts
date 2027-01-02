import { afterEach, expect, it, vi } from "vitest";
import { sandboxFrameTheme } from "@/platform/sandboxFrame";
import { applyThemeAttributes, resolveThemeId } from "@/workbench/theme";
import { currentAppearance, installAppearanceSync } from "./appearance";

const { pluginSetUiAppearance } = vi.hoisted(() => ({ pluginSetUiAppearance: vi.fn(() => Promise.resolve(null)) }));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, pluginSetUiAppearance } };
});

const root = document.documentElement;
const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  for (const name of ["data-theme", "data-contrast", "data-color-theme", "data-plugin-theme-kind"])
    root.removeAttribute(name);
  pluginSetUiAppearance.mockClear();
});

it.each([
  ["a light theme", { theme: "light" }, true, "light"],
  ["a dark theme", { theme: "dark" }, true, "dark"],
  ["High Contrast", { theme: "dark-hc" }, true, "dark"],
  ["a light palette theme", { theme: "solarized-light" }, false, "light"],
  ["a dark palette theme", { theme: "solarized-dark" }, true, "dark"],
  ["Sync with OS in light mode", { syncWithOs: true }, true, "light"],
  ["Sync with OS in dark mode", { syncWithOs: true }, false, "dark"],
  ["legacy system theme in dark mode", { theme: "system" }, false, "dark"],
  [
    "the preferred light theme",
    { syncWithOs: true, preferredLightTheme: "solarized-light", preferredDarkTheme: "dark-hc" },
    true,
    "light",
  ],
  [
    "the preferred dark theme",
    { syncWithOs: true, preferredLightTheme: "solarized-light", preferredDarkTheme: "dark-hc" },
    false,
    "dark",
  ],
] as const)("reports %s as HTML views see it", (_name, appearance, systemLight, expected) => {
  applyThemeAttributes(resolveThemeId(appearance, systemLight), root);
  expect(currentAppearance(root)).toBe(expected);
  expect(sandboxFrameTheme(root).dark).toBe(expected === "dark");
});

it("follows a plugin theme's kind over the base theme", () => {
  root.dataset.pluginThemeKind = "dark";
  applyThemeAttributes("light", root);
  expect(currentAppearance(root)).toBe("dark");
  root.dataset.pluginThemeKind = "light";
  applyThemeAttributes("dark", root);
  expect(currentAppearance(root)).toBe("light");
});

it("sends the appearance once, then on each light/dark change only", async () => {
  applyThemeAttributes("light", root);
  const dispose = installAppearanceSync();
  try {
    expect(pluginSetUiAppearance.mock.calls).toEqual([["light"]]);
    applyThemeAttributes("solarized-light", root);
    await flush();
    expect(pluginSetUiAppearance).toHaveBeenCalledTimes(1);
    applyThemeAttributes("dark-hc", root);
    await flush();
    applyThemeAttributes("dark", root);
    await flush();
    applyThemeAttributes("light", root);
    await flush();
    expect(pluginSetUiAppearance.mock.calls).toEqual([["light"], ["dark"], ["light"]]);
  } finally {
    dispose();
  }
  applyThemeAttributes("dark", root);
  await flush();
  expect(pluginSetUiAppearance).toHaveBeenCalledTimes(3);
});
