import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { STARTUP_APPEARANCE_KEY } from "@/features/settings/appearanceRuntime";

const boot = readFileSync("public/boot.js", "utf8");
const start = () => new Function(boot)();

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("data-glass");
  document.documentElement.removeAttribute("data-splash-image");
  document.documentElement.removeAttribute("data-compact");
  for (const name of [
    "--splash-background-image",
    "--splash-background-image-opacity",
    "--splash-background-image-size",
    "--splash-background-image-repeat",
    "--splash-background-image-position",
    "--glass-ui-solidity",
    "--glass-popup-solidity",
    "--glass-blur",
    "--glass-saturation",
  ])
    document.documentElement.style.removeProperty(name);
});

afterEach(() => {
  window.dispatchEvent(new Event("openidea:boot-ready"));
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  vi.restoreAllMocks();
});

it("restores the background image and glass on the splash before settings load", async () => {
  const invoke = vi.fn(async () => "data:image/png;base64,AAAA");
  Object.assign(window, { __TAURI_INTERNALS__: { invoke } });
  URL.createObjectURL = vi.fn(() => "blob:splash");
  localStorage.setItem(
    STARTUP_APPEARANCE_KEY,
    JSON.stringify({
      path: "/pics/bg.jpg",
      opacity: 40,
      fill: "tile",
      anchor: "top-left",
      compact: true,
      glass: { enabled: true, uiSolidity: 25, popupSolidity: 75, blur: 20, saturation: 160 },
    }),
  );
  start();
  await vi.waitFor(() => {
    expect(document.documentElement.style.getPropertyValue("--splash-background-image")).toBe('url("blob:splash")');
  });
  expect(invoke).toHaveBeenCalledWith("fs_read_image", { path: "/pics/bg.jpg" });
  const root = document.documentElement;
  expect(root.dataset.glass).toBe("");
  expect(root.dataset.splashImage).toBe("");
  expect(root.dataset.compact).toBe("");
  expect(root.style.getPropertyValue("--splash-background-image-opacity")).toBe("0.4");
  expect(root.style.getPropertyValue("--splash-background-image-size")).toBe("auto");
  expect(root.style.getPropertyValue("--splash-background-image-repeat")).toBe("repeat");
  expect(root.style.getPropertyValue("--splash-background-image-position")).toBe("top left");
  expect(root.style.getPropertyValue("--glass-ui-solidity")).toBe("0.25");
  expect(root.style.getPropertyValue("--glass-popup-solidity")).toBe("0.75");
  expect(root.style.getPropertyValue("--glass-blur")).toBe("20px");
  expect(root.style.getPropertyValue("--glass-saturation")).toBe("160%");
  expect(root.style.getPropertyValue("--background-image")).toBe("");
});

it("does not restore compact mode on the splash without a background image", () => {
  localStorage.setItem(STARTUP_APPEARANCE_KEY, JSON.stringify({ compact: true }));
  start();
  expect(document.documentElement.dataset.compact).toBeUndefined();
});

it("releases the splash image URL when the splash is removed", async () => {
  const invoke = vi.fn(async () => "data:image/png;base64,AAAA");
  const revoke = vi.fn();
  Object.assign(window, { __TAURI_INTERNALS__: { invoke } });
  URL.createObjectURL = vi.fn(() => "blob:splash");
  URL.revokeObjectURL = revoke;
  localStorage.setItem(STARTUP_APPEARANCE_KEY, JSON.stringify({ path: "/pics/bg.jpg", opacity: 40 }));
  start();
  await vi.waitFor(() => {
    expect(document.documentElement.dataset.splashImage).toBe("");
  });
  window.dispatchEvent(new Event("openidea:splash-removed"));
  expect(revoke).toHaveBeenCalledWith("blob:splash");
  expect(document.documentElement.style.getPropertyValue("--splash-background-image")).toBe("");
  expect(document.documentElement.dataset.splashImage).toBeUndefined();
});

it("does not create a splash image URL after the splash is gone", async () => {
  let resolve!: (value: string) => void;
  const invoke = vi.fn((cmd: string) =>
    cmd === "fs_probe" ? Promise.resolve({ size: 100 }) : new Promise<string>((r) => (resolve = r)),
  );
  const create = vi.fn(() => "blob:late");
  Object.assign(window, { __TAURI_INTERNALS__: { invoke } });
  URL.createObjectURL = create;
  localStorage.setItem(STARTUP_APPEARANCE_KEY, JSON.stringify({ path: "/pics/bg.jpg", opacity: 40 }));
  start();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("fs_read_image", { path: "/pics/bg.jpg" }));
  window.dispatchEvent(new Event("openidea:splash-removed"));
  resolve("data:image/png;base64,AAAA");
  await Promise.resolve();
  await Promise.resolve();
  expect(create).not.toHaveBeenCalled();
  expect(document.documentElement.dataset.splashImage).toBeUndefined();
});

it("skips a splash image above the size limit", async () => {
  const invoke = vi.fn(async (cmd: string) =>
    cmd === "fs_probe" ? { size: 5 * 1024 * 1024 } : "data:image/png;base64,AAAA",
  );
  const create = vi.fn(() => "blob:splash");
  Object.assign(window, { __TAURI_INTERNALS__: { invoke } });
  URL.createObjectURL = create;
  localStorage.setItem(STARTUP_APPEARANCE_KEY, JSON.stringify({ path: "/pics/bg.jpg", opacity: 40 }));
  start();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(invoke).toHaveBeenCalledWith("fs_probe", { path: "/pics/bg.jpg" });
  expect(invoke).not.toHaveBeenCalledWith("fs_read_image", { path: "/pics/bg.jpg" });
  expect(create).not.toHaveBeenCalled();
  expect(document.documentElement.dataset.splashImage).toBeUndefined();
});

it("only uses the strong splash text colour and compact metrics over a background image", () => {
  const css = readFileSync("public/splash.css", "utf8");
  expect(css).toContain("--splash-fg: var(--fg-muted, var(--boot-fg, #6c707e));");
  expect(css).toContain(":root[data-splash-image] .splash {\n  --splash-fg: var(--fg-strong");
  expect(css).toContain(':root[data-theme^="dark"][data-splash-image] .splash {');
  expect(css).toContain(":root[data-compact][data-splash-image] .splash {");
});

it("ignores a missing or malformed saved splash appearance", () => {
  localStorage.setItem(STARTUP_APPEARANCE_KEY, JSON.stringify({ path: "", opacity: 40 }));
  expect(() => start()).not.toThrow();
  expect(document.documentElement.style.getPropertyValue("--splash-background-image-opacity")).toBe("");
  expect(document.documentElement.dataset.splashImage).toBeUndefined();
  localStorage.setItem(STARTUP_APPEARANCE_KEY, "not json");
  expect(() => start()).not.toThrow();
});
