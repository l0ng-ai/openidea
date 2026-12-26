/**
 * Learns which Latin letter each typed character shares a physical key with from
 * `KeyboardEvent.code`, so a search typed in the wrong keyboard layout can also match
 * Latin names without any layout tables (IDEA's FixingLayoutMatcher).
 */
const KEY_CODE = /^Key([A-Z])$/;
const HAS_LETTER = /\p{L}/u;
const HAS_LATIN = /[a-z]/i;

const learned = new Map<string, string>();
let installed = false;

function learn(event: KeyboardEvent) {
  if (event.isComposing || event.key.length !== 1) return;
  const code = KEY_CODE.exec(event.code);
  if (!code) return;
  const typed = event.key.toLowerCase();
  const latin = code[1]!.toLowerCase();
  if (typed !== latin) learned.set(typed, latin);
}

export function installKeyboardLayout(): void {
  if (typeof window === "undefined" || installed) return;
  window.addEventListener("keydown", learn, true);
  installed = true;
}

/** The Latin letters on the same physical keys, or null when the query has Latin letters or no mapping. */
export function layoutAlternative(query: string): string | null {
  if (!query || !HAS_LETTER.test(query) || HAS_LATIN.test(query)) return null;
  let out = "";
  let changed = false;
  for (const char of query) {
    const lower = char.toLowerCase();
    const latin = learned.get(lower);
    if (latin && latin !== lower) {
      out += latin;
      changed = true;
    } else {
      out += char;
    }
  }
  return changed && HAS_LATIN.test(out) ? out : null;
}

/** Clears what the listener learned; tests use it to drop another test's characters. */
export function resetKeyboardLayout(): void {
  learned.clear();
}

installKeyboardLayout();
