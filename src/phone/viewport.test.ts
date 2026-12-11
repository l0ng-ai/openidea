import { expect, it, vi } from "vitest";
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
