/**
 * Shared Android Layout Preview presets (devices, densities, locales, themes)
 * used by both the layout editor preview toolbar and Settings › Android.
 */

export interface AndroidDevicePreset {
  id: string;
  name: string;
  /** True when `name` is a human-translatable label rather than a hardware product name. */
  translatable?: boolean;
  /** Portrait width in physical pixels. */
  widthPx: number;
  /** Portrait height in physical pixels. */
  heightPx: number;
  /** Default screen density in dpi. */
  density: number;
  /** Default orientation when selected. */
  defaultLandscape?: boolean;
}

export const DEFAULT_PREVIEW_DEVICE_ID = "pixel_8";
export const COMPOSE_AUTO_DEVICE_ID = "auto";
export const DEFAULT_PREVIEW_THEME = "auto";
export const DEFAULT_PREVIEW_API_LEVEL = 35;

export const ANDROID_FONT_SCALE_PRESETS: readonly { value: string; scale: number; name: string }[] = [
  { value: "0.85", scale: 0.85, name: "0.85×" },
  { value: "1", scale: 1.0, name: "1.0×" },
  { value: "1.15", scale: 1.15, name: "1.15×" },
  { value: "1.3", scale: 1.3, name: "1.3×" },
  { value: "1.5", scale: 1.5, name: "1.5×" },
  { value: "2", scale: 2.0, name: "2.0×" },
];

export const ANDROID_DEVICE_PRESETS: readonly AndroidDevicePreset[] = [
  { id: "pixel_8", name: "Pixel 8", widthPx: 1080, heightPx: 2400, density: 420 },
  { id: "pixel_9_pro_xl", name: "Pixel 9 Pro XL", widthPx: 1344, heightPx: 2992, density: 480 },
  { id: "compact_phone", name: "Compact Phone", translatable: true, widthPx: 720, heightPx: 1520, density: 320 },
  { id: "pixel_fold", name: "Foldable", translatable: true, widthPx: 1840, heightPx: 2208, density: 420 },
  { id: "pixel_tablet", name: "Pixel Tablet", widthPx: 1600, heightPx: 2560, density: 320, defaultLandscape: true },
];

export const ANDROID_DENSITY_PRESETS: readonly { value: string; dpi: number; name: string }[] = [
  { value: "160", dpi: 160, name: "mdpi (160 dpi)" },
  { value: "240", dpi: 240, name: "hdpi (240 dpi)" },
  { value: "320", dpi: 320, name: "xhdpi (320 dpi)" },
  { value: "420", dpi: 420, name: "420 dpi" },
  { value: "480", dpi: 480, name: "xxhdpi (480 dpi)" },
  { value: "640", dpi: 640, name: "xxxhdpi (640 dpi)" },
];

export const ANDROID_LOCALE_PRESETS: readonly string[] = [
  "en-US",
  "zh-CN",
  "zh-TW",
  "ja-JP",
  "ko-KR",
  "de-DE",
  "fr-FR",
  "es-ES",
];

export const ANDROID_THEME_PRESETS: readonly { value: string; name: string }[] = [
  { value: "@android:style/Theme.Material.Light", name: "Theme.Material.Light" },
  { value: "@android:style/Theme.Material", name: "Theme.Material" },
  { value: "@android:style/Theme.Material.Light.NoActionBar", name: "Theme.Material.Light.NoActionBar" },
  { value: "@android:style/Theme.Material.NoActionBar", name: "Theme.Material.NoActionBar" },
  { value: "@android:style/Theme.DeviceDefault.Light", name: "Theme.DeviceDefault.Light" },
  { value: "@android:style/Theme.DeviceDefault", name: "Theme.DeviceDefault" },
];

export function findDevicePreset(id: string | null | undefined): AndroidDevicePreset {
  return ANDROID_DEVICE_PRESETS.find((d) => d.id === id) ?? ANDROID_DEVICE_PRESETS[0]!;
}

export function formatByteSize(bytes: number): string {
  if (bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}
