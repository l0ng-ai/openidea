import { describe, expect, it } from "vitest";
import { normalizeBinding, PRESETS } from "../keymap";

const SHORTCUTS = {
  "agents.review.nextChange": "Alt+Shift+PageDown",
  "agents.review.previousChange": "Alt+Shift+PageUp",
  "agents.review.undoChange": "Alt+Shift+Backspace",
  "agents.review.keepChange": "Alt+Shift+K",
  "agents.review.keepFile": "Alt+Shift+S",
};

describe("agent review shortcuts", () => {
  it.each(Object.keys(PRESETS))("%s binds them to strokes nothing else takes", (preset) => {
    const keymap = PRESETS[preset]!;
    for (const [action, key] of Object.entries(SHORTCUTS)) {
      // Option+Shift with a letter types a character on many layouts, and Keep cannot be undone.
      if (action.startsWith("agents.review.keep") && preset.endsWith("macos")) {
        expect(keymap[action] ?? [], action).toEqual([]);
        continue;
      }
      expect(keymap[action], action).toEqual([key]);
      const stroke = normalizeBinding(key);
      const taken = Object.entries(keymap)
        .filter(([id]) => id !== action)
        // Two-stroke bindings must not start with it either.
        .filter(([, keys]) => keys.some((other) => normalizeBinding(other.split(" ")[0]!) === stroke))
        .map(([id]) => id);
      expect(taken, key).toEqual([]);
    }
  });

  it("covers all the presets", () => {
    expect(Object.keys(PRESETS)).toHaveLength(13);
  });
});
