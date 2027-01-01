import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { STARTUP_APPEARANCE_KEY } from "@/features/settings/appearanceRuntime";

const boot = readFileSync("public/boot.js", "utf8");
const start = () => new Function(boot)();

const originalCreateObjectURL = URL.createObjectURL;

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

it("restores compact mode on the splash without a background image", () => {
  localStorage.setItem(STARTUP_APPEARANCE_KEY, JSON.stringify({ compact: true }));
  start();
  expect(document.documentElement.dataset.compact).toBe("");
});

it("ignores a missing or malformed saved splash appearance", () => {
  localStorage.setItem(STARTUP_APPEARANCE_KEY, JSON.stringify({ path: "", opacity: 40 }));
  expect(() => start()).not.toThrow();
  expect(document.documentElement.style.getPropertyValue("--splash-background-image-opacity")).toBe("");
  expect(document.documentElement.dataset.splashImage).toBeUndefined();
  localStorage.setItem(STARTUP_APPEARANCE_KEY, "not json");
  expect(() => start()).not.toThrow();
});
