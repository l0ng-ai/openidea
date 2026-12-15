import { describe, expect, it } from "vitest";
import { DEFAULT_GLASS, validateAppearanceExtras } from "@/features/settings/model/behaviorSchema";
import { applyGlassAppearance } from "../appearanceRuntime";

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

  it("defaults to off and clamps stored values into range", () => {
    expect(validateAppearanceExtras({}).glass).toEqual(DEFAULT_GLASS);
    expect(DEFAULT_GLASS.enabled).toBe(false);
    expect(validateAppearanceExtras({ glass: enabled }).glass).toEqual(enabled);
    const clamped = validateAppearanceExtras({
      glass: { enabled: "yes", uiSolidity: 101, popupSolidity: -1, blur: 41, saturation: 99 },
    }).glass;
    expect(clamped.enabled).toBe(false);
    expect(clamped.uiSolidity).toBeLessThanOrEqual(100);
    expect(clamped.popupSolidity).toBeGreaterThanOrEqual(0);
    expect(clamped.blur).toBeLessThanOrEqual(40);
    expect(clamped.saturation).toBeGreaterThanOrEqual(100);
  });
});
