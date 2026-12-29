/**
 * Windows types a layout's AltGr characters with Ctrl+Alt too, and Chromium reports both alike:
 * `AltGraph` on, `ctrlKey` and `altKey` off. Left Ctrl+Alt+L on a Polish layout then reads as a
 * typed `ł` instead of Reformat Code. Only the modifier keys pressed before tell them apart, so
 * this gives a key pressed with real Ctrl and Alt keys its modifiers back, before any other key
 * handler sees it. A key no shortcut takes still types its character.
 */
const heldModifiers = new Map<string, string>();

function onKeyDown(e: KeyboardEvent) {
  if (e.key === "Control" || e.key === "Alt" || e.key === "AltGraph") {
    heldModifiers.set(e.code, e.key);
    return;
  }
  if (e.ctrlKey || e.altKey || !e.getModifierState("AltGraph")) return;
  const held = new Set(heldModifiers.values());
  // The AltGr key itself also presses a Control key, but no Alt.
  if (!held.has("Control") || !held.has("Alt") || held.has("AltGraph")) return;
  const getModifierState = e.getModifierState.bind(e);
  Object.defineProperties(e, {
    ctrlKey: { value: true },
    altKey: { value: true },
    getModifierState: {
      value: (key: string) => key === "Control" || key === "Alt" || (key !== "AltGraph" && getModifierState(key)),
    },
  });
}

const onKeyUp = (e: KeyboardEvent) => void heldModifiers.delete(e.code);
const onBlur = () => heldModifiers.clear();

/** Call before other key handlers are added to `target`; a second call changes nothing. */
export function restoreSimulatedAltGr(target: Window): void {
  target.addEventListener("keydown", onKeyDown, true);
  target.addEventListener("keyup", onKeyUp, true);
  target.addEventListener("blur", onBlur);
}

if (typeof window !== "undefined") restoreSimulatedAltGr(window);
