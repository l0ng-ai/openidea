/**
 * Warns when another Windows app grabbed one of our Alt shortcuts (e.g.
 * NVIDIA's overlay swallowing `Alt+Shift+R`, so Rename never reaches the IDE).
 *
 * At startup the backend probes each single-stroke Alt binding with
 * `RegisterHotKey`: success means it is free (released immediately), refusal
 * means another app owns it. One aggregated notification opens Keymap, where
 * the conflicting shortcuts can be reassigned.
 */
import { executeAction } from "@/platform/actions";
import { windowLabel } from "@/platform/auxWindow";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import {
  effectiveBindings,
  formatBinding,
  isMouseBinding,
  normalizeBinding,
  parseDoubleModifier,
} from "@/platform/keymap";
import { isPageSwipe } from "@/platform/pageSwipe";
import { usePlatform } from "@/platform/platformInfo";
import { notifications } from "@/workbench/contributions";

export const SYSTEM_HOTKEY_KEY = "keymap.systemHotkeys";
export const SYSTEM_HOTKEY_DISMISSED_KEY = "openidea.keymap.systemHotkeys.dismissed";

/**
 * Windows system-reserved combinations that `RegisterHotKey` always rejects with
 * `ERROR_HOTKEY_ALREADY_REGISTERED` even though no third-party app stole them.
 */
const WINDOWS_RESERVED_HOTKEYS = new Set([
  "alt+tab",
  "alt+shift+tab",
  "ctrl+alt+tab",
  "ctrl+alt+shift+tab",
  "alt+f4",
  "ctrl+alt+delete",
  "ctrl+alt+del",
  "alt+printscreen",
]);

/**
 * The effective bindings worth probing: single-stroke Alt shortcuts (chords,
 * double-modifier gestures, mouse buttons, swipe gestures and Windows-reserved
 * combinations are excluded; Meta combos are not stolen this way).
 */
export function systemHotkeyCandidates(bindings: Array<[string, string]>): string[] {
  const out = new Set<string>();
  for (const [binding] of bindings) {
    if (binding.includes(" ")) continue;
    if (parseDoubleModifier(binding) || isMouseBinding(binding) || isPageSwipe(binding)) continue;
    const normalized = normalizeBinding(binding);
    const parts = normalized.split("+");
    const mods = parts.slice(0, -1);
    if (!mods.includes("Alt") || mods.includes("Meta")) continue;
    if (WINDOWS_RESERVED_HOTKEYS.has(normalized.toLowerCase())) continue;
    out.add(normalized);
  }
  return [...out];
}

function isSystemHotkeyWarningDismissed(): boolean {
  try {
    return localStorage.getItem(SYSTEM_HOTKEY_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function dismissSystemHotkeyWarning(): void {
  try {
    localStorage.setItem(SYSTEM_HOTKEY_DISMISSED_KEY, "1");
  } catch {
    /* storage unavailable */
  }
  notifications().remove?.(SYSTEM_HOTKEY_KEY);
}

let probed = false;

/** Probes once per app session from the primary window (Windows desktop only) and warns about grabs. */
export async function maybeWarnSystemHotkeys(): Promise<void> {
  if (probed) return;
  if (!isTauri() || usePlatform.getState().os !== "windows") return;
  const label = windowLabel();
  if (label && label !== "main") return;
  if (isSystemHotkeyWarningDismissed()) return;
  probed = true;
  try {
    const candidates = systemHotkeyCandidates(effectiveBindings());
    if (!candidates.length) return;
    const grabbed = await call(commands.systemProbeHotkeys(candidates));
    if (!grabbed.length || isSystemHotkeyWarningDismissed()) return;
    const shortcuts = grabbed.map((b) => formatBinding(b)).join(", ");
    notifications().notify({
      level: "warning",
      key: SYSTEM_HOTKEY_KEY,
      suppressGroupAction: false,
      title: "Some shortcuts are already used by another app",
      body: tx`These shortcuts never reach the IDE: ${shortcuts}. Open Keymap to reassign them.`,
      actions: [
        { label: "Open Keymap", run: () => void executeAction("file.settings", "keymap") },
        { label: "Don't Show Again", run: dismissSystemHotkeyWarning },
      ],
    });
  } catch (e) {
    console.warn("cannot probe system hotkeys", e);
  }
}

/** Tests only: resets the once-per-session guard. */
export function _resetSystemHotkeyProbeForTests(): void {
  probed = false;
}
