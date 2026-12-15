import { describe, expect, it } from "vitest";
import { DEFAULT_GLASS, effectiveGlass, validateAppearanceExtras } from "@/features/settings/model/behaviorSchema";
import { applyGlassAppearance, applySettingsGlass } from "../appearanceRuntime";
import { validateSettings } from "../model/schema";

const enabled = { enabled: true, uiSolidity: 25, popupSolidity: 75, blur: 20, saturation: 160 };

describe("glass appearance", () => {
  it("applies the glass variables without replacing background image variables", () => {
    const root = document.createElement("div");
    root.style.setProperty("--background-image", 'url("blob:test")');
    root.style.setProperty("--background-image-opacity", "0.4");
    applyGlassAppearance(enabled, root);
    expect(root.dataset.glass).toBe("");
    expect(root.style.getPropertyValue("--glass-ui-solidity")).toBe("0.25");
    expect(root.style.getPropertyValue("--glass-popup-solidity")).toBe("0.75");
    expect(root.style.getPropertyValue("--glass-blur")).toBe("20px");
    expect(root.style.getPropertyValue("--glass-saturation")).toBe("160%");
    expect(root.style.getPropertyValue("--background-image")).toBe('url("blob:test")');
    expect(root.style.getPropertyValue("--background-image-opacity")).toBe("0.4");
  });

  it("clears the glass state when it is turned off", () => {
    const root = document.createElement("div");
    applyGlassAppearance(enabled, root);
    applyGlassAppearance({ ...enabled, enabled: false }, root);
    expect(root.dataset.glass).toBeUndefined();
    expect(root.style.getPropertyValue("--glass-blur")).toBe("");
    expect(root.style.getPropertyValue("--glass-saturation")).toBe("");
  });

  it("follows the theme until the user sets their own glass", () => {
    expect(validateAppearanceExtras({}).glass).toBeNull();
    expect(effectiveGlass(null, undefined)).toEqual(DEFAULT_GLASS);
    expect(DEFAULT_GLASS.enabled).toBe(false);
    expect(effectiveGlass(null, { enabled: true, blur: 12 })).toEqual({ ...DEFAULT_GLASS, enabled: true, blur: 12 });
    expect(effectiveGlass(null, { enabled: true, uiSolidity: 400 }).uiSolidity).toBe(100);
    const own = { ...enabled, enabled: false };
    expect(effectiveGlass(own, { enabled: true })).toEqual(own);
  });

  it("applies a theme's glass only over a background image", () => {
    const root = document.createElement("div");
    const theme = { enabled: true, blur: 12 };
    applySettingsGlass(validateSettings({}), theme, root);
    expect(root.dataset.glass).toBeUndefined();
    const withImage = validateSettings({ appearance: { backgroundImage: { path: "/tmp/bg.png" } } });
    applySettingsGlass(withImage, theme, root);
    expect(root.dataset.glass).toBe("");
    expect(root.style.getPropertyValue("--glass-blur")).toBe("12px");
    applySettingsGlass(withImage, undefined, root);
    expect(root.dataset.glass).toBeUndefined();
  });

  it("clamps stored values into range", () => {
    expect(validateAppearanceExtras({ glass: enabled }).glass).toEqual(enabled);
    const clamped = validateAppearanceExtras({
      glass: { enabled: "yes", uiSolidity: 101, popupSolidity: -1, blur: 41, saturation: 99 },
    }).glass!;
    expect(clamped.enabled).toBe(false);
    expect(clamped.uiSolidity).toBeLessThanOrEqual(100);
    expect(clamped.popupSolidity).toBeGreaterThanOrEqual(0);
    expect(clamped.blur).toBeLessThanOrEqual(40);
    expect(clamped.saturation).toBeGreaterThanOrEqual(100);
  });
});
