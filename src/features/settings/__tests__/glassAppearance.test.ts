import { describe, expect, it } from "vitest";
import {
  DEFAULT_GLASS,
  effectiveBackgroundImage,
  effectiveGlass,
  validateAppearanceExtras,
} from "@/features/settings/model/behaviorSchema";
import {
  applyAppearanceOptions,
  applyGlassAppearance,
  applyThemeAppearance,
  STARTUP_APPEARANCE_KEY,
} from "../appearanceRuntime";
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
    applyThemeAppearance(validateSettings({}), { glass: theme }, root);
    expect(root.dataset.glass).toBeUndefined();
    const withImage = validateSettings({ appearance: { backgroundImage: { path: "/tmp/bg.png" } } });
    applyThemeAppearance(withImage, { glass: theme }, root);
    expect(root.dataset.glass).toBe("");
    expect(root.style.getPropertyValue("--glass-blur")).toBe("12px");
    applyThemeAppearance(withImage, undefined, root);
    expect(root.dataset.glass).toBeUndefined();
  });

  it("shows the theme's image until the user picks their own", () => {
    const own = validateAppearanceExtras({}).backgroundImage;
    const theme = { path: "/plugins/glassy/bg.jpg", opacity: 40, fill: null, anchor: "top" };
    expect(effectiveBackgroundImage(own, undefined)).toEqual(own);
    const fromTheme = effectiveBackgroundImage({ ...own, scope: "window" }, theme);
    expect(fromTheme).toEqual({ ...own, path: theme.path, opacity: 40, anchor: "top", scope: "window" });
    const mine = { ...own, path: "/Users/me/wall.png" };
    expect(effectiveBackgroundImage(mine, theme)).toEqual(mine);
  });

  it("turns a theme's glass on over the theme's own image", () => {
    const root = document.createElement("div");
    applyThemeAppearance(
      validateSettings({}),
      { glass: { enabled: true }, backgroundImage: { path: "/p/bg.jpg" } },
      root,
    );
    expect(root.dataset.glass).toBe("");
    expect(root.style.getPropertyValue("--background-image-opacity")).toBe("0.15");
    applyThemeAppearance(validateSettings({}), undefined, root);
    expect(root.dataset.glass).toBeUndefined();
    expect(root.style.getPropertyValue("--background-image-opacity")).toBe("");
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

  it("remembers the image and glass for the start-up splash", () => {
    localStorage.removeItem(STARTUP_APPEARANCE_KEY);
    const root = document.createElement("div");
    const settings = validateSettings({
      appearance: {
        backgroundImage: { path: "/pics/bg.jpg", opacity: 40, fill: "tile", anchor: "top-left" },
        glass: enabled,
      },
    });
    applyThemeAppearance(settings, undefined, root);
    expect(JSON.parse(localStorage.getItem(STARTUP_APPEARANCE_KEY)!)).toEqual({
      path: "/pics/bg.jpg",
      opacity: 40,
      fill: "tile",
      anchor: "top-left",
      glass: { enabled: true, uiSolidity: 25, popupSolidity: 75, blur: 20, saturation: 160 },
    });
    applyThemeAppearance(validateSettings({}), undefined, root);
    expect(localStorage.getItem(STARTUP_APPEARANCE_KEY)).toBeNull();
  });

  it("remembers compact mode for the start-up splash only with a background image", () => {
    localStorage.removeItem(STARTUP_APPEARANCE_KEY);
    const root = document.createElement("div");
    applyAppearanceOptions(validateSettings({ appearance: { compactMode: true } }), root);
    expect(localStorage.getItem(STARTUP_APPEARANCE_KEY)).toBeNull();
    applyThemeAppearance(
      validateSettings({
        appearance: { compactMode: true, backgroundImage: { path: "/pics/bg.jpg", opacity: 40 } },
      }),
      undefined,
      root,
    );
    expect(JSON.parse(localStorage.getItem(STARTUP_APPEARANCE_KEY)!)).toMatchObject({
      path: "/pics/bg.jpg",
      compact: true,
    });
    applyThemeAppearance(validateSettings({ appearance: { compactMode: true } }), undefined, root);
    expect(localStorage.getItem(STARTUP_APPEARANCE_KEY)).toBeNull();
  });
});
