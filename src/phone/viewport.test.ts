import { expect, it, vi } from "vitest";
import { applyPhoneZoom, resetPhoneZoomForTests } from "@/platform/zoom";
import { installPhoneViewport } from "./viewport";

it("fills the safe areas at startup and restores them after the keyboard closes", () => {
  const viewport = Object.assign(new EventTarget(), { height: 778 });
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("innerHeight", 874);
  const root = document.documentElement;
  const uninstall = installPhoneViewport();
  try {
    expect(root.style.height).toBe("100vh");
    expect(root.hasAttribute("data-keyboard")).toBe(false);
    viewport.height = 540;
    viewport.dispatchEvent(new Event("resize"));
    expect(root.style.height).toBe("540px");
    expect(root.hasAttribute("data-keyboard")).toBe(true);
    viewport.height = 874;
    viewport.dispatchEvent(new Event("resize"));
    expect(root.style.height).toBe("100vh");
    expect(root.style.getPropertyValue("--visible-height")).toBe("100vh");
    expect(root.hasAttribute("data-keyboard")).toBe(false);
  } finally {
    uninstall();
    vi.unstubAllGlobals();
  }
});

it("keeps the tab bar when iOS reports portrait screen dimensions in landscape", () => {
  const viewport = Object.assign(new EventTarget(), { height: 874 });
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("screen", { width: 402, height: 874 });
  vi.stubGlobal("innerWidth", 402);
  vi.stubGlobal("innerHeight", 874);
  const root = document.documentElement;
  const uninstall = installPhoneViewport();
  try {
    vi.stubGlobal("innerWidth", 874);
    vi.stubGlobal("innerHeight", 402);
    viewport.height = 402;
    viewport.dispatchEvent(new Event("resize"));
    expect(root.hasAttribute("data-keyboard")).toBe(false);
    viewport.height = 180;
    viewport.dispatchEvent(new Event("resize"));
    expect(root.hasAttribute("data-keyboard")).toBe(true);
    expect(root.style.height).toBe("180px");
    viewport.height = 402;
    viewport.dispatchEvent(new Event("resize"));
    expect(root.hasAttribute("data-keyboard")).toBe(false);
  } finally {
    uninstall();
    vi.unstubAllGlobals();
  }
});

it("detects a keyboard that resizes the Android layout viewport too", () => {
  const viewport = Object.assign(new EventTarget(), { height: 320 });
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("screen", { width: 412, height: 900 });
  vi.stubGlobal("innerWidth", 412);
  vi.stubGlobal("innerHeight", 320);
  const uninstall = installPhoneViewport();
  try {
    expect(document.documentElement.hasAttribute("data-keyboard")).toBe(true);
  } finally {
    uninstall();
    vi.unstubAllGlobals();
  }
});

it.each(["input", "shadow textarea"])("fits the iOS keyboard accessory for a focused %s", (kind) => {
  const viewport = Object.assign(new EventTarget(), { height: 806 });
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("innerHeight", 874);
  const host = document.createElement("div");
  document.body.append(host);
  const field = kind === "input" ? document.createElement("input") : document.createElement("textarea");
  const parent = kind === "input" ? host : host.attachShadow({ mode: "open" });
  parent.append(field);
  const uninstall = installPhoneViewport();
  try {
    field.focus();
    expect(document.documentElement.style.height).toBe("806px");
    field.blur();
    viewport.height = 874;
    viewport.dispatchEvent(new Event("resize"));
    expect(document.documentElement.style.height).toBe("100vh");
  } finally {
    uninstall();
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("compensates viewport and keyboard heights when Android CSS zoom is active", () => {
  const viewport = Object.assign(new EventTarget(), { height: 852 });
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("screen", { width: 393, height: 852 });
  vi.stubGlobal("innerWidth", 393);
  vi.stubGlobal("innerHeight", 852);
  const root = document.documentElement;
  resetPhoneZoomForTests();
  const uninstall = installPhoneViewport();
  try {
    expect(root.style.height).toBe("100vh");
    applyPhoneZoom(125, root);
    expect(root.style.height).toBe("100%");
    expect(root.style.getPropertyValue("--visible-height")).toBe("100%");

    viewport.height = 500;
    viewport.dispatchEvent(new Event("resize"));
    expect(root.style.height).toBe("400px");
    expect(root.style.getPropertyValue("--visible-height")).toBe("400px");

    viewport.height = 852;
    viewport.dispatchEvent(new Event("resize"));
    expect(root.style.height).toBe("100%");

    applyPhoneZoom(100, root);
    expect(root.style.height).toBe("100vh");
  } finally {
    applyPhoneZoom(100, root);
    resetPhoneZoomForTests();
    uninstall();
    vi.unstubAllGlobals();
  }
});

it("follows the Android app's keyboard rather than the height of a bubble or split screen", () => {
  const viewport = Object.assign(new EventTarget(), { height: 648 });
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("screen", { width: 412, height: 915 });
  vi.stubGlobal("innerWidth", 379);
  vi.stubGlobal("innerHeight", 648);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Linux; Android 17; wv) Mobile");
  const root = document.documentElement;
  const report = (visible: boolean) =>
    window.dispatchEvent(new CustomEvent("openidea:android-keyboard", { detail: visible }));
  const uninstall = installPhoneViewport();
  try {
    expect(root.hasAttribute("data-keyboard")).toBe(false);
    viewport.height = 380;
    vi.stubGlobal("innerHeight", 380);
    report(true);
    expect(root.hasAttribute("data-keyboard")).toBe(true);
    expect(root.style.height).toBe("380px");
    report(false);
    expect(root.hasAttribute("data-keyboard")).toBe(false);
    expect(root.style.height).toBe("100vh");
  } finally {
    uninstall();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
