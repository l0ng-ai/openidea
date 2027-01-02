/**
 * Keymaps and keyboard dispatch.
 *
 * Binding syntax: modifiers `Meta Ctrl Alt Shift` joined with `+` to a key, e.g.
 * `Meta+Shift+O`, `Alt+F7`, `F8`. Space separates chord strokes
 * (`Meta+K Meta+C`). A modifier pressed twice is `Shift Shift` (IDEA's double
 * Shift, `Ctrl Ctrl`…); pressed twice and held, then a key, `Alt Alt+Up`.
 * Keys match by the typed character for letters and unshifted punctuation (so
 * AZERTY's ⌘, records `Meta+,`, not `Meta+M`), and by physical position
 * (`KeyboardEvent.code`) when Shift or Alt are held, so ⌥-letter combos work on
 * macOS where `event.key` would be a symbol. Mouse shortcuts
 * name the button 1-based (`Button1` = left, `Button4` = back side button, `Button5` = forward),
 * or the wheel direction (`WheelUp`, `WheelDown`), optionally with modifiers.
 */
import { create } from "zustand";
import {
  executeAction,
  executeActionFrom,
  getAction,
  isActionEnabled,
  isActionKeyEnabled,
  onActionExecuted,
  type Action,
} from "./actions";
import { evaluateWhen, getContext, type ContextKeys } from "./context";
import {
  dispatchOverrides,
  isShortcutGroup,
  shortcutFamilies,
  shortcutOverride,
  shortcutParent,
} from "./keymaps/shortcutInheritance";
import { intellijMacos } from "./keymaps/intellij-macos";
import { intellijClassicMacos } from "./keymaps/intellij-classic-macos";
import { intellijWindows } from "./keymaps/intellij-windows";
import { vscodeMacos } from "./keymaps/vscode-macos";
import { vscodeWindows } from "./keymaps/vscode-windows";
import { eclipseMacos } from "./keymaps/eclipse-macos";
import { eclipseWindows } from "./keymaps/eclipse-windows";
import { netbeansMacos } from "./keymaps/netbeans-macos";
import { netbeansWindows } from "./keymaps/netbeans-windows";
import { visualStudioMacos } from "./keymaps/visualstudio-macos";
import { visualStudioWindows } from "./keymaps/visualstudio-windows";
import { resharperMacos } from "./keymaps/resharper-macos";
import { resharperWindows } from "./keymaps/resharper-windows";
import { usePlatform } from "./platformInfo";
import { tx } from "./i18n";
import { isImeKey } from "./ime";
import { FIELD_EDIT_EVENT, fieldEditChange } from "./fieldEdit";
import { insertPastCmdGuard } from "./webkitCmdInput";
import { isPageSwipe, PAGE_SWIPE_EVENT } from "./pageSwipe";
import { featuresReady, featuresReadyNow } from "./startupReadiness";
import { restoreSimulatedAltGr } from "./simulatedAltGr";

export type Keymap = Record<string, string[]>;

/** macOS spells the primary modifier ⌘ (`Meta`); Windows and Linux use Ctrl. */
export const isMacHost = () => usePlatform.getState().os === "macos";

/** The preset used when settings name none (or an unknown one): IDEA's keymap for this OS. */
export function defaultPreset(): string {
  return isMacHost() ? "intellij-macos" : "intellij-windows";
}

export const PRESETS: Record<string, Keymap> = {
  "intellij-macos": intellijMacos,
  "intellij-classic-macos": intellijClassicMacos,
  "intellij-windows": intellijWindows,
  "vscode-macos": vscodeMacos,
  "vscode-windows": vscodeWindows,
  "eclipse-macos": eclipseMacos,
  "eclipse-windows": eclipseWindows,
  "netbeans-macos": netbeansMacos,
  "netbeans-windows": netbeansWindows,
  "visualstudio-macos": visualStudioMacos,
  "visualstudio-windows": visualStudioWindows,
  "resharper-macos": resharperMacos,
  "resharper-windows": resharperWindows,
};

/** Display names of the presets, in menu order. */
export const PRESET_TITLES: Record<string, string> = {
  "intellij-macos": "macOS",
  "intellij-classic-macos": "IntelliJ IDEA Classic",
  "intellij-windows": "Windows",
  "vscode-macos": "VS Code (macOS)",
  "vscode-windows": "VS Code (Windows)",
  "eclipse-macos": "Eclipse (macOS)",
  "eclipse-windows": "Eclipse",
  "netbeans-macos": "NetBeans (macOS)",
  "netbeans-windows": "NetBeans",
  "visualstudio-macos": "Visual Studio (macOS)",
  "visualstudio-windows": "Visual Studio",
  "resharper-macos": "ReSharper (macOS)",
  "resharper-windows": "ReSharper",
};

/** ⌘ held on macOS, Ctrl elsewhere: the modifier of ⌘/Ctrl-click and copy/paste. */
export function hasPrimaryModifier(e: Pick<KeyboardEvent, "metaKey" | "ctrlKey">): boolean {
  return isMacHost() ? e.metaKey : e.ctrlKey;
}

/** A binding written for macOS (`Meta+C`) as this OS spells it (`Ctrl+C` on Windows/Linux). */
export function hostBinding(binding: string): string {
  return isMacHost() ? binding : binding.replace(/Meta\+/g, "Ctrl+");
}

/** `strokeOf` output in macOS spelling, so tables keyed `Meta+C` also match Ctrl+C on Windows/Linux. */
export function macStroke(stroke: string): string {
  return isMacHost() ? stroke : normalizeBinding(stroke.replace(/Ctrl\+/g, "Meta+"));
}

interface KeymapState {
  preset: string;
  /** User overrides: action id → bindings (empty array removes defaults). */
  overrides: Keymap;
  /** Extensions' default bindings (plugins), below the preset. */
  extensions: Keymap;
}

export const useKeymap = create<KeymapState>(() => ({ preset: defaultPreset(), overrides: {}, extensions: {} }));

const MOUSE_KEY_RE = /^Button(\d+)$/i;
const WHEEL_KEY_RE = /^Wheel(Up|Down)$/i;
type ModifierKeys = Pick<MouseEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

export function isWheelBinding(binding: string): boolean {
  const b = binding.trim();
  return !/\s/.test(b) && WHEEL_KEY_RE.test(b.split("+").pop()!);
}

/** A mouse button or wheel shortcut. */
export function isMouseBinding(binding: string): boolean {
  const b = binding.trim();
  const key = b.split("+").pop()!;
  return !/\s/.test(b) && (MOUSE_KEY_RE.test(key) || WHEEL_KEY_RE.test(key));
}

/** Editor mouse-selection actions require a button and pointer position. */
export function supportsWheelShortcut(actionId: string): boolean {
  return actionId !== "editor.createRectangularSelectionOnMouseDrag" && actionId !== "editor.addOrRemoveCaret";
}

function modifiedStroke(e: ModifierKeys, key: string): string {
  const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Meta"].filter(Boolean);
  return [...mods, key].join("+");
}

/**
 * Middle/side buttons, or a left click with Ctrl/Alt/Meta. Plain and Shift-only
 * left clicks keep selection semantics; right clicks keep the context menu.
 */
export function mouseStrokeOf(e: Pick<MouseEvent, "button"> & ModifierKeys): string | null {
  if (!Number.isInteger(e.button) || e.button < 0) return null;
  if (e.button === 2 || (e.button === 0 && !(e.ctrlKey || e.altKey || e.metaKey))) return null;
  return modifiedStroke(e, `Button${e.button + 1}`);
}

/** Recognizes vertical wheel input for both capture and dispatch. */
export function wheelStrokeOf(e: Pick<WheelEvent, "deltaX" | "deltaY"> & ModifierKeys): string | null {
  if (!e.deltaY || Math.abs(e.deltaY) < Math.abs(e.deltaX)) return null;
  return modifiedStroke(e, e.deltaY < 0 ? "WheelUp" : "WheelDown");
}

const STROKE_RE = /^(?:(?:Ctrl|Alt|Shift|Meta)\+)*[^\s+]+$|^(?:(?:Ctrl|Alt|Shift|Meta)\+)*\+$/i;

const MODIFIERS = ["Ctrl", "Alt", "Shift", "Meta"] as const;
export type Modifier = (typeof MODIFIERS)[number];
const DOUBLE_RE = /^(Ctrl|Alt|Shift|Meta) (Ctrl|Alt|Shift|Meta)(?:\+([^\s+]+|\+))?$/i;
const modifierNamed = (name: string) => MODIFIERS.find((m) => m.toLowerCase() === name.toLowerCase())!;

/** A double-modifier gesture: `Shift Shift` (key null) or `Alt Alt+Up`. */
export function parseDoubleModifier(binding: string): { modifier: Modifier; key: string | null } | null {
  const m = DOUBLE_RE.exec(binding.trim());
  if (!m || m[1]!.toLowerCase() !== m[2]!.toLowerCase()) return null;
  const key = m[3] ?? null;
  return { modifier: modifierNamed(m[1]!), key: key && key.length === 1 ? key.toUpperCase() : key };
}

/** Syntactic check: one or two strokes of `Mod+…+Key`, or a double-modifier gesture. */
export function isValidBinding(binding: unknown): binding is string {
  if (typeof binding !== "string") return false;
  const b = binding.trim();
  const strokes = b.split(/\s+/);
  if (strokes.some(isWheelBinding)) return strokes.length === 1 && STROKE_RE.test(b);
  if (parseDoubleModifier(b)) return true;
  if (strokes.some((s) => /swipe(left|right)$/i.test(s))) {
    return strokes.length === 1 && /^swipe(left|right)$/i.test(b);
  }
  return strokes.length >= 1 && strokes.length <= 2 && strokes.every((s) => STROKE_RE.test(s));
}

/**
 * Applies keymap settings (preset id + per-action overrides) to `useKeymap`.
 * Input comes from settings files, so it is validated: an unknown preset falls
 * back to the default, malformed bindings are dropped.
 */
export function applyKeymapSettings(preset: unknown, overrides: unknown, customKeymaps?: unknown): void {
  // A user keymap (`customKeymaps[id]`) is its parent preset plus its own overrides.
  const custom =
    typeof preset === "string" && customKeymaps && typeof customKeymaps === "object"
      ? ((customKeymaps as Record<string, unknown>)[preset] as { parent?: unknown; overrides?: unknown } | undefined)
      : undefined;
  if (custom && typeof custom === "object" && !PRESETS[preset as string]) {
    preset = custom.parent;
    overrides = custom.overrides;
  }
  const id = typeof preset === "string" && PRESETS[preset] ? preset : defaultPreset();
  const clean: Keymap = {};
  if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
    for (const [action, keys] of Object.entries(overrides as Record<string, unknown>)) {
      if (!Array.isArray(keys)) continue;
      clean[action] = [...new Set(keys.filter(isValidBinding).map(normalizeBinding))];
    }
  }
  const prev = useKeymap.getState();
  if (prev.preset === id && JSON.stringify(prev.overrides) === JSON.stringify(clean)) return;
  useKeymap.setState({ preset: id, overrides: clean });
}

let suspended = 0;

/**
 * Decides whether a keystroke belongs to the focused component rather than to
 * the IDE keymap (e.g. Vim mode's shortcut conflicts set to "Vim"). `stroke`
 * is the canonical first stroke (`Ctrl+R`).
 */
export type KeyClaim = (e: KeyboardEvent, stroke: string) => boolean;

const keyClaims = new Set<KeyClaim>();

/** Registers a key claim; the dispatcher leaves claimed keystrokes to their target. */
export function registerKeyClaim(claim: KeyClaim): () => void {
  keyClaims.add(claim);
  return () => void keyClaims.delete(claim);
}

function isClaimed(e: KeyboardEvent, stroke: string): boolean {
  for (const claim of keyClaims)
    try {
      if (claim(e, stroke)) return true;
    } catch (err) {
      console.error("key claim failed", err);
    }
  return false;
}

/** Whether the target of `e` keeps the keystroke (Vim's Ctrl+W): shortcuts handled outside the dispatcher leave it alone too. */
export function keyClaimed(e: KeyboardEvent): boolean {
  const stroke = strokeOf(e);
  return !!stroke && isClaimed(e, stroke);
}

type MenuShortcutMatch = (() => void) | "disabled" | "prefix";

interface MenuShortcutScope {
  ownsEvent(event: Event): boolean;
  reservesKey(event: KeyboardEvent): boolean;
  match(exact: readonly string[], prefixes: readonly string[]): MenuShortcutMatch | undefined;
  dismiss(): void;
}

const menuShortcutScopes = new Set<MenuShortcutScope>();

/** Lets the focused popup menu activate its own rows before dispatch falls back to IDE actions. */
export function registerMenuShortcuts(scope: MenuShortcutScope): () => void {
  menuShortcutScopes.add(scope);
  return () => void menuShortcutScopes.delete(scope);
}

function focusedMenu(e: KeyboardEvent): MenuShortcutScope | undefined {
  if (e.defaultPrevented) return;
  for (const scope of menuShortcutScopes) if (scope.ownsEvent(e)) return scope;
}

function executeKeyboardAction(id: string, arg?: unknown, menu?: MenuShortcutScope): void {
  let ran = false;
  const stop =
    menu &&
    onActionExecuted((action, _, source) => {
      if (action === id && source === "keyboard") ran = true;
    });
  try {
    void executeActionFrom("keyboard", id, arg);
  } finally {
    stop?.();
  }
  // Actions can read the source menu synchronously or wait on the popup they open.
  if (ran && menu && menuShortcutScopes.has(menu)) menu.dismiss();
}

/**
 * Pauses the global keyboard dispatcher (e.g. while recording a shortcut).
 * Returns a function that resumes it; calls nest.
 */
export function suspendKeyboardDispatch(): () => void {
  suspended++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    suspended--;
  };
}

/** Whether dispatch is suspended (e.g. a shortcut recorder holds the keymap). */
export function keyboardDispatchSuspended(): boolean {
  return suspended > 0;
}

/** Linux reserves middle paste by default; explicit overrides bypass this filter. */
function platformPreset(preset: string): Keymap {
  const own = PRESETS[preset] ?? {};
  const id = "editor.createRectangularSelectionOnMouseDrag";
  if (usePlatform.getState().os !== "linux" || !own[id]) return own;
  return { ...own, [id]: own[id].filter((binding) => binding !== "Button2") };
}

/**
 * Whether `stroke` opens Find on a surface that has Find but no Replace (read-only previews, data
 * views). Keymaps that fold Find into one Find/Replace dialog bind only `find.replaceInFile`
 * (Eclipse: Ctrl+F) and leave `find.inFile` unbound; those strokes open Find too.
 */
export function isFindStroke(stroke: string): boolean {
  const matches = (id: string) => bindingsFor(id).some((b) => normalizeBinding(b) === stroke);
  if (matches("find.inFile")) return true;
  return bindingsFor("find.inFile").length === 0 && matches("find.replaceInFile");
}

export function bindingsFor(actionId: string): string[] {
  const { preset, overrides, extensions } = useKeymap.getState();
  return (
    shortcutOverride(actionId, overrides) ??
    platformPreset(preset)[actionId] ??
    usableExtensionBindings(extensions)[actionId] ??
    []
  );
}

let bindingsCache: {
  preset: string;
  overrides: Keymap;
  extensions: Keymap;
  os: string;
  pairs: Array<[string, string]>;
  hasWheel: boolean;
  /** Exact stroke → action ids in pair order. */
  byBinding: Map<string, string[]>;
  /** Every chord prefix (`Ctrl+K` of `Ctrl+K Ctrl+C`) → its action ids in pair order. */
  byPrefix: Map<string, string[]>;
} | null = null;

function cachedBindings() {
  const { preset, overrides, extensions } = useKeymap.getState();
  const { os } = usePlatform.getState();
  // The dispatcher asks for these on every keystroke; merging and normalizing
  // the whole keymap each time costs more than handling the key. The store
  // replaces `overrides` / `extensions` wholesale, so identity tracks changes.
  if (
    bindingsCache?.preset === preset &&
    bindingsCache.os === os &&
    bindingsCache.overrides === overrides &&
    bindingsCache.extensions === extensions
  )
    return bindingsCache;
  const base: Keymap = { ...usableExtensionBindings(extensions), ...platformPreset(preset) };
  // Keep overridden actions after preset/extension entries even when the action id already exists in the preset,
  // so user overrides win over preset bindings on the same keystroke.
  const dispatch = dispatchOverrides(overrides);
  const entries: Array<[string, string[]]> = [
    ...Object.entries(base).filter(([id]) => !isShortcutGroup(id) && !Object.hasOwn(dispatch, id)),
    ...Object.entries(dispatch),
  ];
  const pairs = entries.flatMap(([id, keys]) => keys.map((k) => [normalizeBinding(k), id] as [string, string]));
  const byBinding = new Map<string, string[]>();
  const byPrefix = new Map<string, string[]>();
  for (const [binding, id] of pairs) {
    const ids = byBinding.get(binding);
    if (ids) ids.push(id);
    else byBinding.set(binding, [id]);
    for (let at = binding.indexOf(" "); at > 0; at = binding.indexOf(" ", at + 1)) {
      const prefix = binding.slice(0, at);
      const prefixIds = byPrefix.get(prefix);
      if (prefixIds) prefixIds.push(id);
      else byPrefix.set(prefix, [id]);
    }
  }
  const hasWheel = pairs.some(([binding, id]) => isWheelBinding(binding) && supportsWheelShortcut(id));
  bindingsCache = { preset, overrides, extensions, os, pairs, hasWheel, byBinding, byPrefix };
  return bindingsCache;
}

/** Action ids bound to an exact stroke, later presets/overrides last (a fresh array). */
function idsForBinding(stroke: string): string[] {
  const ids = cachedBindings().byBinding.get(stroke);
  return ids ? [...ids] : [];
}

function hasBindingOrPrefix(stroke: string): boolean {
  const cache = cachedBindings();
  return cache.byBinding.has(stroke) || cache.byPrefix.has(stroke);
}

/** Every (binding, actionId) pair of the effective keymap. */
export function effectiveBindings(): Array<[string, string]> {
  return cachedBindings().pairs;
}

/** Whether any effective keymap binding listens for mouse/trackpad wheel input. */
function hasWheelBindings(): boolean {
  return cachedBindings().hasWheel;
}

let extensionCache: { source: Keymap; preset: string; overrides: Keymap; os: string; usable: Keymap } | null = null;

/**
 * Plugin default bindings that stay: those of actions the preset and the
 * user leave unbound, on keystrokes nothing else uses (the IDE's own
 * shortcuts always win).
 */
function usableExtensionBindings(extensions: Keymap | undefined = {}): Keymap {
  const { preset, overrides } = useKeymap.getState();
  const { os } = usePlatform.getState();
  if (
    extensionCache?.source === extensions &&
    extensionCache.preset === preset &&
    extensionCache.os === os &&
    extensionCache.overrides === overrides
  )
    return extensionCache.usable;
  const builtIn: Keymap = { ...platformPreset(preset), ...dispatchOverrides(overrides) };
  for (const id of Object.keys(builtIn).filter(isShortcutGroup)) delete builtIn[id];
  const taken = new Set(Object.values(builtIn).flatMap((keys) => keys.map(normalizeBinding)));
  const usable: Keymap = {};
  for (const [id, keys] of Object.entries(extensions)) {
    if (id in builtIn) continue;
    const free = keys.filter((k) => !taken.has(normalizeBinding(k)));
    for (const k of free) taken.add(normalizeBinding(k));
    if (free.length) usable[id] = free;
  }
  extensionCache = { source: extensions, preset, overrides, os, usable };
  return usable;
}

/**
 * Default bindings contributed by an extension (a plugin's `keymaps`), below
 * the preset and the user's: dropped when the keystroke is already taken.
 * Returns a disposer.
 */
export function registerExtensionBindings(actionId: string, bindings: string[]): () => void {
  // A declaration spells keys by their event code (`Backslash`); a keystroke resolves to the
  // character it types (`\`). Without this, `Ctrl+Backslash` from a plugin never matched the key
  // pressed and the binding looked like it was being dropped.
  const valid = bindings.filter(isValidBinding).map(spellAsKeystroke);
  useKeymap.setState((s) => ({ extensions: { ...(s.extensions ?? {}), [actionId]: valid } }));
  return () =>
    useKeymap.setState((s) => {
      if (s.extensions?.[actionId] !== valid) return s;
      const { [actionId]: _, ...rest } = s.extensions ?? {};
      return { extensions: rest };
    });
}

/**
 * `Ctrl+Backslash` → `Ctrl+\`: the spelling `keyFromEvent` produces for the same key. A plugin
 * names keys by their event code because that is what is stable across layouts; the keymap
 * compares keystrokes by the character they type. Without this translation the two never meet.
 */
function spellAsKeystroke(binding: string): string {
  return binding
    .split(/(\s+)/)
    .map((part) => {
      if (!part || /^\s+$/.test(part) || part.includes("+") === false) return part;
      const plus = part.lastIndexOf("+");
      const head = part.slice(0, plus + 1);
      const key = part.slice(plus + 1);
      const typed = CODE_NAMES[key as keyof typeof CODE_NAMES];
      return typed ? head + typed : part;
    })
    .join("");
}

const MOD_ORDER = MODIFIERS;

/** Canonical form: modifiers in fixed order, so `Shift+Meta+o` == `Meta+Shift+O`. */
export function normalizeBinding(binding: string): string {
  const double = parseDoubleModifier(binding);
  if (double) return `${double.modifier} ${double.modifier}${double.key ? `+${double.key}` : ""}`;
  return binding
    .trim()
    .split(/\s+/)
    .map((stroke) => {
      const parts = stroke.split("+");
      const key = parts.pop()!;
      const mods = MOD_ORDER.filter((m) => parts.some((p) => p.toLowerCase() === m.toLowerCase()));
      const mouse = MOUSE_KEY_RE.exec(key);
      const wheel = WHEEL_KEY_RE.exec(key);
      const swipe = /^swipe(left|right)$/i.exec(key);
      if (swipe) return `Swipe${swipe[1]!.toLowerCase() === "left" ? "Left" : "Right"}`;
      if (wheel) return [...mods, wheel[1]!.toLowerCase() === "up" ? "WheelUp" : "WheelDown"].join("+");
      return [...mods, mouse ? `Button${mouse[1]}` : key.length === 1 ? key.toUpperCase() : key].join("+");
    })
    .join(" ");
}

const CODE_NAMES: Record<string, string> = {
  Space: "Space",
  Enter: "Enter",
  NumpadEnter: "Enter",
  Escape: "Escape",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  NumpadAdd: "NumpadAdd",
  NumpadSubtract: "NumpadSubtract",
  NumpadMultiply: "NumpadMultiply",
  NumpadDivide: "NumpadDivide",
};

/**
 * The uppercase ASCII letter of a key event: the character it types when Alt
 * is not held (on AZERTY the Z key sits on the physical KeyW, so Ctrl+Z must
 * not read as Ctrl+W), or the physical `KeyX` when Alt is held (⌥ on macOS and
 * AltGr may type a symbol) or `e.key` is not an ASCII letter.
 */
export function letterOf(e: Pick<KeyboardEvent, "code" | "key"> & { altKey?: boolean }): string | null {
  if (/^[a-zA-Z]$/.test(e.key) && !e.altKey) return e.key.toUpperCase();
  if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3);
  return null;
}

/** A printable ASCII character other than a letter, digit or space. */
const ASCII_PUNCTUATION = /^[!-/:-@[-`{-~]$/;

/** Converts a keydown event into a canonical stroke, or null for bare modifiers. */
export function strokeOf(
  e: Pick<KeyboardEvent, "code" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
): string | null {
  let key: string | undefined;
  if (/^[a-zA-Z]$/.test(e.key) && !e.altKey) key = e.key.toUpperCase();
  else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
  else if (/^Numpad\d$/.test(e.code)) key = e.code.slice(6);
  else if (/^F\d{1,2}$/.test(e.code)) key = e.code;
  else if (/^Numpad/.test(e.code)) key = CODE_NAMES[e.code];
  // Unshifted ASCII punctuation follows the layout, not the QWERTY position
  // (AZERTY's comma sits on KeyM, so ⌘, must record `Meta+,` not `Meta+M`).
  // Shift-held events keep the physical key — presets are written
  // `Meta+Shift+]` — and so do Alt-held ones, since ⌥ on macOS and AltGr type
  // symbols. Other characters (Cyrillic, Greek, accented letters) keep the
  // physical key too, so Ctrl+C stays Ctrl+C on those layouts.
  else if (!e.altKey && !e.shiftKey && ASCII_PUNCTUATION.test(e.key)) key = e.key;
  else key = letterOf(e) ?? CODE_NAMES[e.code];
  if (!key) {
    if (["Shift", "Meta", "Control", "Alt"].includes(e.key)) return null;
    key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  }
  return modifiedStroke(e, key);
}

const SYMBOLS: Record<string, string> = {
  Meta: "⌘",
  Ctrl: "⌃",
  Alt: "⌥",
  Shift: "⇧",
  Enter: "↵",
  Escape: "⎋",
  Tab: "⇥",
  Backspace: "⌫",
  Delete: "⌦",
  Up: "↑",
  Down: "↓",
  Left: "←",
  Right: "→",
  Space: "Space",
  PageUp: "⇞",
  PageDown: "⇟",
};

const KEY_LABELS: Record<string, string> = {
  NumpadAdd: "NumPad +",
  NumpadSubtract: "NumPad -",
  NumpadMultiply: "NumPad *",
  NumpadDivide: "NumPad /",
};

/**
 * Human display. macOS: `Meta+Shift+O` → `⇧⌘O`, `Shift Shift` → `⇧⇧`, `Alt Alt+Up` → `⌥⌥↑`.
 * Windows/Linux: `Ctrl+Shift+N`, chords as `Ctrl+K, Ctrl+I`, `Shift, Shift`, `Ctrl, Ctrl+Up`.
 */
export function formatBinding(binding: string, mac = isMacHost()): string {
  if (isMouseBinding(binding)) {
    const parts = normalizeBinding(binding).split("+");
    const key = parts.pop();
    let label: string;
    if (key === "WheelUp") label = tx("Wheel Up");
    else if (key === "WheelDown") label = tx("Wheel Down");
    else if (key === "Button1") label = tx("Left Click");
    else if (key === "Button2") label = tx("Middle Click");
    else if (key === "Button3") label = tx("Button3 Click");
    else if (key === "Button4") label = tx("Button4 Click");
    else if (key === "Button5") label = tx("Button5 Click");
    else label = `${key} Click`;
    return mac ? parts.map((p) => SYMBOLS[p] ?? p).join("") + label : [...parts, label].join("+");
  }
  if (!mac)
    return normalizeBinding(binding)
      .split(" ")
      .map((stroke) => stroke.replace(/[^+]+$/, (key) => KEY_LABELS[key] ?? key))
      .join(", ");
  const double = parseDoubleModifier(binding);
  if (double) return SYMBOLS[double.modifier]!.repeat(2) + (double.key ? (SYMBOLS[double.key] ?? double.key) : "");
  return normalizeBinding(binding)
    .split(" ")
    .map((stroke) => {
      const parts = stroke.split("+");
      const key = parts.pop()!;
      // macOS menu order: ⌃⌥⇧⌘
      return parts.map((p) => SYMBOLS[p] ?? p).join("") + (SYMBOLS[key] ?? KEY_LABELS[key] ?? key);
    })
    .join(" ");
}

/** The first keyboard binding of an action: what menus and tooltips show. */
export function primaryKeyBinding(actionId: string): string | undefined {
  return bindingsFor(actionId).find((b) => !isMouseBinding(b) && !isPageSwipe(b));
}

export function hasShortcutOverride(actionId: string): boolean {
  return shortcutOverride(actionId, useKeymap.getState().overrides) !== undefined;
}

/** Jump to Source pressed in a view that runs it itself: the user's shortcuts for it, else F4 and ⌘↓. */
export function isJumpToSourceKey(
  e: Pick<KeyboardEvent, "code" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  action = "view.jumpToSource",
): boolean {
  if (hasShortcutOverride(action)) {
    const stroke = strokeOf(e);
    return bindingsFor(action).some((b) => normalizeBinding(b) === stroke);
  }
  if (e.ctrlKey || e.altKey || e.shiftKey) return false;
  return e.metaKey ? e.key === "ArrowDown" : e.key === "F4";
}

export function shortcutLabel(actionId: string, fallback?: string): string | undefined {
  const b = primaryKeyBinding(actionId) ?? (fallback && !hasShortcutOverride(actionId) ? fallback : undefined);
  return b ? formatBinding(b) : undefined;
}

// ---------------------------------------------------------------------------
// Dispatcher

/** How long IDEA waits for the second stroke of a chord. */
const CHORD_TIMEOUT = 2000;

const keypadAliases: Record<string, string> = {
  NumpadAdd: "+",
  NumpadSubtract: "-",
  NumpadMultiply: "*",
  NumpadDivide: "/",
};

const withKeypadAliases = (seq: string) =>
  seq.replace(/Numpad(Add|Subtract|Multiply|Divide)/g, (key) => keypadAliases[key]!);

const STROKE_PARTS_RE = /^((?:(?:Ctrl|Alt|Shift|Meta)\+)*)(.+)$/;

/** `stroke` without the modifiers `previous` also holds: `Ctrl+Shift+U` after `Ctrl+Shift+G` is `U`. */
function withoutModifiersOf(stroke: string, previous: string): string {
  const [, mods = "", key = stroke] = STROKE_PARTS_RE.exec(stroke) ?? [];
  const held = new Set((STROKE_PARTS_RE.exec(previous)?.[1] ?? "").split("+").filter(Boolean));
  return [...mods.split("+").filter((m) => m && !held.has(m)), key].join("+");
}

/** IDEA's double-modifier timing: each press/release step. */
const DOUBLE_TAP_STEP_MS = 300;
/** A modifier tap this soon after typing another key is part of typing, not a gesture. */
const DOUBLE_TAP_TYPING_GUARD_MS = 100;
const WHEEL_GESTURE_GAP_MS = 150;

export function isDiscreteWheelEvent(e: WheelEvent): boolean {
  // WebViews also send mouse notches in pixel mode, with legacy ticks in units of 120.
  const ticks = (e as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
  return e.deltaMode !== WheelEvent.DOM_DELTA_PIXEL || (!!ticks && ticks % 120 === 0);
}

const KEY_MODIFIER: Record<string, Modifier> = { Shift: "Shift", Control: "Ctrl", Alt: "Alt", Meta: "Meta" };

function modifierHeld(e: Pick<KeyboardEvent, "ctrlKey" | "altKey" | "shiftKey" | "metaKey">, m: Modifier): boolean {
  return m === "Ctrl" ? e.ctrlKey : m === "Alt" ? e.altKey : m === "Shift" ? e.shiftKey : e.metaKey;
}

const otherModifiers = (e: Pick<KeyboardEvent, "ctrlKey" | "altKey" | "shiftKey" | "metaKey">, m: Modifier) =>
  MODIFIERS.some((x) => x !== m && modifierHeld(e, x));

/** Recognizes the same modifier sequences for dispatch and shortcut capture. */
export function createDoubleModifierRecognizer(now: () => number = () => performance.now()) {
  // Step 1 pressed, 2 released, 3 pressed again. A bare gesture completes on the second release.
  let tap: { modifier: Modifier; step: 1 | 2 | 3; at: number; typed: boolean; keyUsed: boolean } | null = null;
  let otherKeyAt = -Infinity;
  const reset = () => {
    tap = null;
  };

  const pressModifier = (e: KeyboardEvent, modifier: Modifier) => {
    const t = now();
    if (e.repeat && tap?.step === 3 && tap.modifier === modifier) return;
    if (e.repeat || otherModifiers(e, modifier)) return reset();
    const typed = t - otherKeyAt < DOUBLE_TAP_TYPING_GUARD_MS;
    if (tap && (tap.modifier !== modifier || t - tap.at > DOUBLE_TAP_STEP_MS)) reset();
    if (!tap) tap = { modifier, step: 1, at: t, typed, keyUsed: false };
    else if (tap.step === 2) tap = { ...tap, step: 3, at: t, typed: tap.typed || typed };
    else reset();
  };

  return {
    keyDown(e: KeyboardEvent, heldAction?: (event: KeyboardEvent, binding: string) => (() => void) | undefined) {
      const modifier = KEY_MODIFIER[e.key];
      if (modifier) {
        pressModifier(e, modifier);
        return true;
      }
      if (heldAction && tap?.step === 3 && modifierHeld(e, tap.modifier) && !otherModifiers(e, tap.modifier)) {
        const key = strokeOf(e)?.split("+").pop();
        const action = key ? heldAction(e, normalizeBinding(`${tap.modifier} ${tap.modifier}+${key}`)) : undefined;
        if (action) {
          tap.keyUsed = true;
          action();
          return true;
        }
      }
      reset();
      otherKeyAt = e.key === "Escape" || e.key === "Tab" ? -Infinity : now();
      return false;
    },
    keyUp(e: KeyboardEvent) {
      const modifier = KEY_MODIFIER[e.key];
      if (!modifier || !tap || tap.modifier !== modifier) return null;
      const t = now();
      if (otherModifiers(e, modifier) || t - tap.at > DOUBLE_TAP_STEP_MS) {
        reset();
        return null;
      }
      if (tap.step === 1) {
        tap = { ...tap, step: 2, at: t };
        return null;
      }
      const completed = tap.step === 3 && !tap.keyUsed && !tap.typed;
      reset();
      return completed ? `${modifier} ${modifier}` : null;
    },
    reset,
  };
}

/**
 * Caret actions whose keys also move through lists, trees and popups and the caret of text
 * fields, as IDEA's list, table and tree actions use the shortcuts of EditorUp, EditorDown and
 * the rest: a user who moves the caret with ⌘J / ⌘K gets the same keys everywhere.
 */
const NAVIGATION_KEYS: Readonly<Record<string, { key: string; shift: boolean }>> = {
  "editor.up": { key: "ArrowUp", shift: false },
  "editor.down": { key: "ArrowDown", shift: false },
  "editor.left": { key: "ArrowLeft", shift: false },
  "editor.right": { key: "ArrowRight", shift: false },
  "editor.lineStart": { key: "Home", shift: false },
  "editor.lineEnd": { key: "End", shift: false },
  "editor.pageUp": { key: "PageUp", shift: false },
  "editor.pageDown": { key: "PageDown", shift: false },
  "editor.upWithSelection": { key: "ArrowUp", shift: true },
  "editor.downWithSelection": { key: "ArrowDown", shift: true },
  "editor.leftWithSelection": { key: "ArrowLeft", shift: true },
  "editor.rightWithSelection": { key: "ArrowRight", shift: true },
  "editor.lineStartWithSelection": { key: "Home", shift: true },
  "editor.lineEndWithSelection": { key: "End", shift: true },
  "editor.pageUpWithSelection": { key: "PageUp", shift: true },
  "editor.pageDownWithSelection": { key: "PageDown", shift: true },
};
/** The navigation keys the dispatcher sends in place of a caret action's own key. */
const translatedKeys = new WeakSet<Event>();

/**
 * Presses `key` on `target` for a caret action that has nothing to move there: a list, tree
 * or popup handles it as its own arrow / Home / End key; a text field it leaves alone moves
 * its caret. False when the key would do nothing.
 */
function pressNavigationKey(target: HTMLElement, { key, shift }: { key: string; shift: boolean }): boolean {
  const ev = new KeyboardEvent("keydown", {
    key,
    code: key,
    shiftKey: shift,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  translatedKeys.add(ev);
  target.dispatchEvent(ev);
  if (ev.defaultPrevented) return true;
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return false;
  return moveFieldCaret(target, key, shift);
}

/** A text field's caret moved as its own key would: by a character, or to the start / end of its text. */
function moveFieldCaret(field: HTMLInputElement | HTMLTextAreaElement, key: string, shift: boolean): boolean {
  if (key === "PageUp" || key === "PageDown") return false;
  let start: number | null, end: number | null;
  try {
    ({ selectionStart: start, selectionEnd: end } = field);
  } catch {
    return false;
  }
  if (start === null || end === null) return false;
  const backward = field.selectionDirection === "backward";
  const anchor = backward ? end : start;
  const head = backward ? start : end;
  const length = field.value.length;
  const multiline = field instanceof HTMLTextAreaElement;
  const lineStart = multiline ? field.value.lastIndexOf("\n", head - 1) + 1 : 0;
  const lineEnd = multiline ? (field.value.indexOf("\n", head) + 1 || length + 1) - 1 : length;
  let to: number;
  if (key === "ArrowLeft") to = !shift && start !== end ? start : Math.max(0, head - 1);
  else if (key === "ArrowRight") to = !shift && start !== end ? end : Math.min(length, head + 1);
  else if (key === "Home") to = lineStart;
  else if (key === "End") to = lineEnd;
  else if (multiline) return false;
  else to = key === "ArrowUp" ? 0 : length;
  if (shift) field.setSelectionRange(Math.min(anchor, to), Math.max(anchor, to), to < anchor ? "backward" : "forward");
  else field.setSelectionRange(to, to);
  return true;
}

/**
 * Runs an editor action's `fieldEdit` on a writable text field: on its selection, or on the
 * word at its caret. The new text is typed in, so the field's undo and change events see it.
 * An editor-based field (`TextField`) gets it as an event and makes the change itself.
 * False when there is nothing to change.
 */
function editField(target: EventTarget | null, fieldEdit: NonNullable<Action["fieldEdit"]>): boolean {
  const editorField = target instanceof Element ? target.closest<HTMLElement>("[data-editor-text-field]") : null;
  if (editorField) {
    const event = new CustomEvent(FIELD_EDIT_EVENT, { detail: fieldEdit, cancelable: true });
    const content = editorField.querySelector(".cm-content");
    return !!content && !content.dispatchEvent(event);
  }
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return false;
  if (target.readOnly || target.disabled) return false;
  if (target instanceof HTMLInputElement && !TEXT_INPUT_TYPES.has(target.type)) return false;
  const change = fieldEditChange(
    target.value,
    target.selectionStart ?? 0,
    target.selectionEnd ?? target.selectionStart ?? 0,
    fieldEdit,
  );
  if (!change) return false;
  const { from, to, text } = change;
  target.setSelectionRange(from, to);
  const typed =
    typeof document.execCommand === "function" &&
    insertPastCmdGuard(() => document.execCommand("insertText", false, text));
  if (!typed) {
    target.setRangeText(text, from, to);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  }
  target.setSelectionRange(from, from + text.length);
  return true;
}

const TEXT_INPUT_TYPES: ReadonlySet<string> = new Set(["text", "search", "url", "tel", ""]);

function isPlainTextField(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  if (el.closest?.(".cm-editor")) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable;
}

/**
 * A popup keeps text actions enabled so Find Action can run them. A key pressed outside the
 * editor belongs to the control that has focus: Ctrl/Cmd+Enter commits or pushes instead of
 * splitting a line in the editor behind the dialog. `keyWhen` still sees the real context.
 */
function whenContextForKey(e: KeyboardEvent, ctx: ContextKeys): ContextKeys {
  const node = e.composedPath()[0] ?? e.target;
  const el = node instanceof Element ? node : null;
  // In a popup or a diff (a review comment), TextField is a control. Diff editors and code previews
  // keep their shortcuts.
  const editor = el?.closest(".cm-editor");
  if (editor && !editor.hasAttribute("data-editor-text-field")) return ctx;
  // A dialog beside the workbench (`Dialog`'s `modeless="window"`) opens no popup layer.
  const ownWindow = el?.closest("[data-modeless-window]");
  if (!isPlainTextField(node) && !ctx.popupOpen && !ownWindow && !(editor && ctx.diffEditorFocus)) return ctx;
  return { ...ctx, ...NO_EDITOR_FOCUS };
}

const NO_EDITOR_FOCUS: ContextKeys = {
  editorTextFocus: false,
  diffEditorFocus: false,
  embeddedEditorFocus: false,
  suspendEditorKeys: true,
};

/** A previously assigned standalone key keeps its original scope. A copy of a shared key stays local. */
export function shortcutKeyWhen(
  action: Pick<Action, "id" | "keyWhen" | "sharedKeyWhen">,
  draft: KeymapDraft,
  binding?: string,
): string | undefined {
  if (!action.sharedKeyWhen) return action.keyWhen;
  const parent = shortcutParent(action.id);
  if (!binding || !(parent || shortcutFamilies.has(action.id))) return action.sharedKeyWhen;
  const preset = PRESETS[draft.preset];
  const shared = [preset?.[action.id], ...(parent ? [preset?.[parent], draft.overrides[parent]] : [])];
  return shared.some((keys) => keys?.some((b) => normalizeBinding(b) === binding))
    ? action.sharedKeyWhen
    : action.keyWhen;
}

export function actionForShortcut(id: string, binding?: string): Action | undefined {
  const action = getAction(id);
  if (!action?.sharedKeyWhen) return action;
  const keyWhen =
    binding && runsInFocusedEditor(binding)
      ? action.sharedKeyWhen
      : shortcutKeyWhen(action, useKeymap.getState(), binding);
  return { ...action, keyWhen };
}

/** Whether `binding` now runs an action that needs the focused text editor, such as Delete Line. */
function runsInFocusedEditor(binding: string): boolean {
  const ctx = getContext();
  const elsewhere: ContextKeys = { ...ctx, ...NO_EDITOR_FOCUS, editorFocus: false, textEditorActive: false };
  return idsForBinding(binding).some((id) => {
    const action = getAction(id);
    return !!action && isActionKeyEnabled(action, ctx) && !isActionKeyEnabled(action, elsewhere);
  });
}

function actionEnabledForKey(action: NonNullable<ReturnType<typeof getAction>>, e: KeyboardEvent): boolean {
  const ctx = getContext();
  return isActionEnabled(action, whenContextForKey(e, ctx)) && evaluateWhen(action.keyWhen, ctx);
}

/**
 * Whether the keymap gives `e`'s keystroke to an action that runs while a file editor has focus,
 * whatever has focus now. An editor outside the editor tabs never edits its text with CodeMirror's
 * own command for such a key (`embeddedEditorKeys`).
 */
export function isEditorActionKey(e: KeyboardEvent): boolean {
  if (isImeKey(e) || isAltGrTyping(e)) return false;
  const stroke = strokeOf(e);
  if (!stroke) return false;
  const editor: ContextKeys = {
    ...getContext(),
    editorTextFocus: true,
    editorFocus: true,
    textEditorActive: true,
    toolWindowFocus: false,
    popupOpen: false,
    diffEditorFocus: false,
    embeddedEditorFocus: false,
    suspendEditorKeys: false,
  };
  return idsForBinding(stroke).some((id) => {
    const action = actionForShortcut(id, stroke);
    return !!action && evaluateWhen(action.when, editor) && evaluateWhen(action.keyWhen, editor);
  });
}

/** A character this key would have typed if the shortcut had not consumed it (⌥ on macOS, AltGr). */
function typedCharacterOf(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey">): string | undefined {
  return e.key.length === 1 && !e.metaKey && !e.ctrlKey ? e.key : undefined;
}

function isTextTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return !!el.closest?.(".cm-editor") || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable;
}

/**
 * Whether the key reports a character other than the one its stroke names: Ctrl+Alt+L on a
 * layout with no AltGr character there still reports `l`, so that is a shortcut.
 */
function typesCharacter(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
): boolean {
  return event.key.length === 1 && event.key.toUpperCase() !== strokeOf(event)?.split("+").pop();
}

/**
 * AltGr (not Ctrl+Alt, see `simulatedAltGr`) typing a character into a text field
 * or editor, e.g. `}` on a German or `ł` on a Polish layout: the character wins
 * over a Ctrl+Alt shortcut on the same key, as in IDEA.
 */
export function isAltGrTyping(
  e: Pick<KeyboardEvent, "key" | "code" | "target" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> & {
    composedPath?: KeyboardEvent["composedPath"];
    getModifierState?: (key: string) => boolean;
  },
): boolean {
  if (isMacHost() || !e.getModifierState?.("AltGraph")) return false;
  if (e.key !== "Dead" && e.key.length !== 1) return false;
  if (!isTextTarget(e.composedPath?.()[0] ?? e.target)) return false;
  return e.key === "Dead" || typesCharacter(e);
}

/**
 * A character typed with ⌥ on macOS or AltGr elsewhere, e.g. `ą` on a Polish layout, wherever
 * focus is (a speed search on a list row). Not a shortcut on that key, which types nothing.
 */
export function isModifiedCharacter(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> & {
    getModifierState?: (key: string) => boolean;
  },
): boolean {
  if (event.metaKey) {
    return false;
  }
  const modifier = isMacHost() ? event.altKey && !event.ctrlKey : !!event.getModifierState?.("AltGraph");
  return modifier && typesCharacter(event);
}

function runIfEnabled(id: string, binding: string, menu?: MenuShortcutScope): boolean {
  const action = actionForShortcut(id, binding);
  if (!action || !isActionKeyEnabled(action)) return false;
  executeKeyboardAction(id, undefined, menu);
  return true;
}

/** Run a configured mouse binding; editors prepare the clicked caret and focus first. */
export function dispatchMouseShortcut(e: MouseEvent, prepare?: (id: string) => boolean, arg?: unknown): boolean {
  if (suspended > 0) return false;
  const stroke = mouseStrokeOf(e);
  if (!stroke) return false;
  const ids = idsForBinding(stroke);
  for (const id of ids.reverse()) {
    const action = actionForShortcut(id, stroke);
    if (!action || !isActionKeyEnabled(action)) continue;
    // A rectangular selection needs the drag; do not consume it as an ordinary click.
    if (id === "editor.createRectangularSelectionOnMouseDrag") return false;
    if (prepare && !prepare(id)) return false;
    void executeAction(id, arg);
    return true;
  }
  return false;
}

/**
 * Actions a shortcut passed on by a plugin's frame may run (`dispatchForwardedKey`) when the plugin
 * does not hold `ide.commands`: saving, closing the editor tab, settings, and those that only move
 * the caret or focus, or show a popup or tool window. The frame's page may send any key at any time,
 * so nothing that runs, changes or sends something is listed: not themes, schemes, zoom or
 * bookmarks, nor opening, merging or closing windows and tabs, nor the terminal (showing it starts
 * a shell). Exact ids, never prefixes; a test checks that each one is still registered.
 */
export const FORWARDABLE_ACTIONS: ReadonlySet<string> = new Set([
  "file.save",
  "file.settings",
  "editor.closeTab",
  "editor.maximizeInSplit",
  "navigate.back",
  "navigate.forward",
  "navigate.lastEditLocation",
  "navigate.nextEditLocation",
  "navigate.gotoLine",
  "navigate.gotoClass",
  "navigate.gotoFile",
  "navigate.gotoSymbol",
  "navigate.searchEverywhere",
  "navigate.findAction",
  "navigate.searchText",
  "navigate.recentFiles",
  "navigate.recentLocations",
  "navigate.switcher",
  "navigate.switcherBack",
  "navigate.fileStructure",
  "navigate.navigationBar",
  "navigate.selectIn",
  "navigate.selectInProjectView",
  "navigate.showFilePath",
  "navigate.showBookmarks",
  ...Array.from({ length: 10 }, (_, d) => `navigate.gotoBookmark${d}`),
  "navigate.declaration",
  "navigate.typeDeclaration",
  "navigate.implementation",
  "navigate.superMethod",
  "navigate.callHierarchy",
  "navigate.typeHierarchy",
  "navigate.methodHierarchy",
  "navigate.nextError",
  "navigate.prevError",
  "emmet.nextEditPoint",
  "emmet.previousEditPoint",
  "navigate.nextMethod",
  "navigate.previousMethod",
  "navigate.nextOccurrence",
  "navigate.prevOccurrence",
  "navigate.nextHighlightedUsage",
  "navigate.prevHighlightedUsage",
  "toolwindow.project",
  "toolwindow.structure",
  "toolwindow.problems",
  "toolwindow.find",
  "toolwindow.bookmarks",
  "toolwindow.git",
  "toolwindow.commit",
  "toolwindow.run",
  "toolwindow.debug",
  "toolwindow.hideActive",
  "toolwindow.hideAll",
  "toolwindow.hideSide",
  "toolwindow.jumpToLast",
  "toolwindow.focusEditor",
  "toolwindow.maximize",
  "toolwindow.resizeUp",
  "toolwindow.resizeDown",
  "toolwindow.resizeLeft",
  "toolwindow.resizeRight",
  "window.maximizeActiveView",
  "window.next",
  "window.previous",
  "window.nextTab",
  "window.previousTab",
]);

const restrictedKeys = new WeakSet<Event>();
/** Keydowns whose target hands the keymap only some actions (a terminal: IDEA's allowed actions). */
const keyActionLimits = new WeakMap<Event, (id: string) => boolean>();
/**
 * Keydowns held for an action a still-loading feature has not registered yet. They belong to no
 * dispatcher instance: the dispatcher is installed again once the features are in, and the keys
 * are replayed after that. The pressed event is what gets re-dispatched, not a copy, so its key
 * code and modifiers are the user's own; like anything dispatched from script, it is not trusted.
 */
const held: KeyboardEvent[] = [];
let dispatchers = 0;

/** Re-dispatches the held keydowns. None are kept without a dispatcher to take them. */
function replayHeldKeys(): void {
  if (dispatchers === 0) {
    held.length = 0;
    return;
  }
  for (const event of held.splice(0)) {
    const origin = event.target;
    (origin instanceof Node && origin.isConnected ? origin : window).dispatchEvent(event);
  }
}

/**
 * Lets only the actions `allowed` accepts run for keydown `e`. A component that passes a
 * keystroke on for one of its allowed actions (the terminal's New Tab) uses it so that
 * another action sharing the key, such as a user's binding without a context, doesn't run there.
 */
export function limitKeyActions(e: Event, allowed: (id: string) => boolean): void {
  keyActionLimits.set(e, allowed);
}

function isForwardableAction(id: string, target: EventTarget | null): boolean {
  if (FORWARDABLE_ACTIONS.has(id)) return true;
  const el = target instanceof Element ? target : null;
  // A frame rendered inside an already-open tool window may always toggle that enclosing pane,
  // and a plugin frame may toggle its own contributed `toolwindow.plugin.<pluginId>.*` windows.
  const hostToolWindow = el?.closest("[data-toolwindow]")?.getAttribute("data-toolwindow");
  if (hostToolWindow && hostToolWindow !== "terminal" && id === `toolwindow.${hostToolWindow}`) {
    return true;
  }
  const hostPlugin = el?.getAttribute("data-plugin-webview");
  return !!hostPlugin && id.startsWith(`toolwindow.plugin.${hostPlugin}.`);
}

/**
 * Dispatches on `target` a shortcut that a plugin's sandboxed frame says was pressed in it and left
 * alone, for the keymap. The page can post one at any time, so unless the plugin may run any IDE
 * action (`anyAction`: it holds `ide.commands`), the keymap runs only `FORWARDABLE_ACTIONS` from it,
 * and it neither starts nor finishes a chord and takes no part in a double-modifier gesture.
 */
export function dispatchForwardedKey(target: EventTarget, init: KeyboardEventInit, anyAction = false): void {
  const e = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
  if (!anyAction) restrictedKeys.add(e);
  target.dispatchEvent(e);
}

/**
 * Runs the actions bound to a mouse `stroke`: later presets / overrides win,
 * the first enabled match runs. Shared by the workbench dispatcher and the
 * standalone Settings-window mouse shortcuts.
 */
function runMouseBinding(stroke: string): boolean {
  const ids = idsForBinding(stroke);
  for (const id of ids.reverse()) if (runIfEnabled(id, stroke)) return true;
  return false;
}

/**
 * Mouse side-button shortcuts alone, for windows without the workbench
 * dispatcher (the native Settings window): a press of buttons 4+ runs its
 * binding (e.g. the default Button4 = navigate.back), and both press and
 * release are swallowed so the webview does not navigate its own history.
 */
export function installMouseShortcuts(target: Window = window): () => void {
  const onDown = (e: MouseEvent) => {
    if (e.button < 3 || suspended > 0) return;
    e.preventDefault();
    e.stopPropagation();
    const stroke = mouseStrokeOf(e);
    if (stroke) runMouseBinding(stroke);
  };
  /** The release of a side button: swallowed so the webview doesn't navigate its own history. */
  const onUp = (e: MouseEvent) => {
    if (e.button < 3) return;
    e.preventDefault();
    e.stopPropagation();
  };
  target.addEventListener("mousedown", onDown, true);
  target.addEventListener("mouseup", onUp, true);
  target.addEventListener("auxclick", onUp, true);
  return () => {
    target.removeEventListener("mousedown", onDown, true);
    target.removeEventListener("mouseup", onUp, true);
    target.removeEventListener("auxclick", onUp, true);
  };
}

/**
 * Installs the global keydown dispatcher (capture phase, so IDE shortcuts win
 * over CodeMirror defaults). Returns an uninstall function. `now` is the clock
 * for the double-modifier gestures.
 */
export function installKeyboardDispatcher(
  target: Window = window,
  now: () => number = () => performance.now(),
): () => void {
  restoreSimulatedAltGr(target);
  dispatchers++;
  let pending: string[] = [];
  let pendingMenu: MenuShortcutScope | undefined;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  const heldMenuKeys = new Set<string>();
  let wheelGesture: { direction: number; at: number; binding: string | null } | null = null;
  const doubleModifier = createDoubleModifierRecognizer(now);

  const reset = () => {
    pending = [];
    pendingMenu = undefined;
    clearTimeout(pendingTimer);
  };

  const startChord = (strokes: string[], menu?: MenuShortcutScope) => {
    pending = strokes;
    pendingMenu = menu;
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(reset, CHORD_TIMEOUT);
  };

  const consumeMenuKey = (e: KeyboardEvent) => {
    heldMenuKeys.add(e.code || e.key);
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  let heldReplay = false;
  const holdUntilReady = (e: KeyboardEvent) => {
    held.push(e);
    if (heldReplay) return;
    heldReplay = true;
    // A task later than the one the features became ready in: the dispatcher is installed again
    // there, behind the key handlers those features registered.
    void featuresReady()
      .then(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
      .then(() => {
        heldReplay = false;
        replayHeldKeys();
      });
  };

  /** A key pressed while the second press of a modifier is held: its `Alt Alt+Up` gesture. */
  const heldAction = (e: KeyboardEvent, binding: string) => {
    const ids = idsForBinding(binding);
    for (const id of ids.reverse()) {
      const action = actionForShortcut(id, binding);
      if (!action || !actionEnabledForKey(action, e)) continue;
      return () => {
        const menu = focusedMenu(e);
        e.preventDefault();
        e.stopPropagation();
        executeKeyboardAction(id, undefined, menu?.reservesKey(e) ? undefined : menu);
        reset();
      };
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (translatedKeys.has(e)) return;
    if (suspended > 0) {
      reset();
      doubleModifier.reset();
      return;
    }
    const restricted = restrictedKeys.has(e);
    const limit = keyActionLimits.get(e);
    if (!restricted && e.repeat && heldMenuKeys.has(e.code || e.key)) {
      consumeMenuKey(e);
      return;
    }
    if (restricted) {
      reset();
      if (KEY_MODIFIER[e.key]) return;
    }
    // While the phone app's on-screen keyboard is up, Shift only changes the letter case.
    if (KEY_MODIFIER[e.key] && document.documentElement.hasAttribute("data-keyboard")) return;
    if (doubleModifier.keyDown(e, restricted ? undefined : heldAction)) return;
    if (isImeKey(e)) return;
    const stroke = strokeOf(e);
    if (!stroke) return;
    const menu = restricted ? undefined : focusedMenu(e);
    const reserved = menu?.reservesKey(e);
    if (pendingMenu && (menu !== pendingMenu || reserved)) reset();
    const chord = pending.length > 0;
    if (!chord) {
      if (isAltGrTyping(e)) return;
      const hasCommandMod = e.metaKey || e.ctrlKey || e.altKey;
      const target = e.composedPath()[0] ?? e.target;
      if (isPlainTextField(target)) {
        // Native deletion stays in the field; Shift bindings and terminal keys keep their own routing.
        if ((e.key === "Backspace" || e.key === "Delete") && !e.shiftKey && !(target as Element).closest?.(".xterm"))
          return;
        if (!hasCommandMod && !/^(Shift\+)?(F\d{1,2}|Escape)$/.test(stroke)) return;
      }
      if (isClaimed(e, stroke)) return;
    }

    const physicalSeq = [...pending, stroke].join(" ");
    // A chord's next stroke typed while still holding the previous stroke's modifiers
    // (Ctrl+Shift+G, then U with Ctrl+Shift down) finishes `Ctrl+Shift+G U`. A binding that
    // names those modifiers itself (`Ctrl+K Ctrl+C`) is matched first.
    const relaxedSeq = chord ? [...pending, withoutModifiersOf(stroke, pending.at(-1)!)].join(" ") : physicalSeq;
    if (menu && !reserved && (pendingMenu || !chord)) {
      const { byBinding, byPrefix } = cachedBindings();
      for (const seq of new Set([
        physicalSeq,
        relaxedSeq,
        withKeypadAliases(physicalSeq),
        withKeypadAliases(relaxedSeq),
      ])) {
        const exact = byBinding.get(seq) ?? [];
        const prefixes = byPrefix.get(seq) ?? [];
        if (!exact.length && !prefixes.length) continue;
        const match = menu.match(limit ? exact.filter(limit) : exact, limit ? prefixes.filter(limit) : prefixes);
        if (match === undefined) continue;
        consumeMenuKey(e);
        if (match === "prefix") startChord(seq.split(" "), menu);
        else {
          reset();
          if (typeof match === "function") match();
        }
        return;
      }
      // A menu chord belongs to that menu even when its second stroke has a global binding.
      if (pendingMenu) {
        consumeMenuKey(e);
        reset();
        return;
      }
    }
    // Preserve older presets' numeric-keypad aliases unless a preset distinguishes the physical key.
    const seq = [physicalSeq, relaxedSeq].find(hasBindingOrPrefix) ?? withKeypadAliases(physicalSeq);
    const ctx = getContext();
    const exact = idsForBinding(seq);
    // Later presets/overrides win; the first enabled match runs. When several
    // actions share the sequence, a binding whose `keyWhen` matches the current
    // context runs before one without it: the context-specific claim beats the
    // context-free one at equal specificity, so Eclipse's Alt+Shift+R renames
    // in the project view instead of reaching the Git log's Edit Commit
    // Message. An unmatching `keyWhen` fails the enablement check below, and
    // when no `keyWhen` matches, the preset/override order decides as before.
    const keyWhenMatches = (id: string) => {
      const action = actionForShortcut(id, seq);
      return !!action?.keyWhen && evaluateWhen(action.keyWhen, ctx);
    };
    const ordered = exact.reverse();
    const overridePreferred: string[] = [];
    const overrideFallback: string[] = [];
    const presetPreferred: string[] = [];
    const presetFallback: string[] = [];
    for (const id of ordered) {
      const specific = keyWhenMatches(id);
      if (hasShortcutOverride(id)) (specific ? overridePreferred : overrideFallback).push(id);
      else (specific ? presetPreferred : presetFallback).push(id);
    }
    for (const id of [...overridePreferred, ...overrideFallback, ...presetPreferred, ...presetFallback]) {
      const action = actionForShortcut(id, seq);
      // A caret action pressed where there is no text editor to move in: the key moves the
      // focused list, tree, popup or text field instead, ahead of other actions on the key.
      const navigation = NAVIGATION_KEYS[id];
      if (
        navigation &&
        !restricted &&
        (!limit || limit(id)) &&
        !(action && actionEnabledForKey(action, e)) &&
        seq !== (navigation.shift ? `Shift+${navigation.key}` : navigation.key)
      ) {
        const target = e.composedPath()[0] ?? e.target;
        if (target instanceof HTMLElement && pressNavigationKey(target, navigation)) {
          e.preventDefault();
          e.stopPropagation();
          reset();
          return;
        }
      }
      // An editor edit pressed in a text field changes the field's selected text the same way.
      if (
        action?.fieldEdit &&
        !restricted &&
        (!limit || limit(id)) &&
        !actionEnabledForKey(action, e) &&
        editField(e.composedPath()[0] ?? e.target, action.fieldEdit)
      ) {
        e.preventDefault();
        e.stopPropagation();
        reset();
        return;
      }
      if (
        action &&
        (!limit || limit(id)) &&
        actionEnabledForKey(action, e) &&
        (!restricted || isForwardableAction(id, e.target))
      ) {
        e.preventDefault();
        e.stopPropagation();
        reset();
        // Call Inline Completion is Alt+\: on some layouts (macOS Option) that
        // same key types a character such as `}`. The action re-inserts it when
        // no provider supports the feature, so typing is not blocked.
        const typedKey = id === "editor.inlineCompletion.trigger" ? typedCharacterOf(e) : undefined;
        executeKeyboardAction(
          id,
          typedKey !== undefined ? { typedKey } : undefined,
          !reserved || chord ? menu : undefined,
        );
        return;
      }
    }
    if (
      !restricted &&
      cachedBindings()
        .byPrefix.get(seq)
        ?.some((id) => !!getAction(id))
    ) {
      e.preventDefault();
      e.stopPropagation();
      startChord([...pending, stroke]);
      return;
    }
    // A second stroke that completes no chord is swallowed, as in IDEA, not typed.
    if (chord) {
      e.preventDefault();
      e.stopPropagation();
    } else if (
      !restricted &&
      (e.ctrlKey || e.metaKey || /^F\d{1,2}$/.test(e.code)) &&
      !featuresReadyNow() &&
      idsForBinding(seq).some((id) => (!limit || limit(id)) && !getAction(id))
    ) {
      // The keymap binds this key to an action a still-loading feature has not registered yet.
      // Hold it until the features are in, so a shortcut pressed right after launch is not lost.
      e.preventDefault();
      e.stopPropagation();
      holdUntilReady(e);
    }
    reset();
  };

  const onKeyUp = (e: KeyboardEvent) => {
    heldMenuKeys.delete(e.code || e.key);
    if (suspended > 0) return;
    const binding = doubleModifier.keyUp(e);
    if (!binding) return;
    const menu = focusedMenu(e);
    const ids = idsForBinding(binding);
    for (const id of ids.reverse()) if (runIfEnabled(id, binding, menu)) return;
  };

  const onMouseDown = (e: MouseEvent) => {
    if (pendingMenu) reset();
    // Shift+click (extend a selection) is not half of a double Shift.
    doubleModifier.reset();
    if (suspended > 0) {
      reset();
      return;
    }
    // Editors arbitrate middle click/drag; other components may use middle paste.
    if (e.button === 1) return;
    const stroke = mouseStrokeOf(e);
    if (!stroke) return;
    if (e.button === 0) {
      // The editor sets the caret under the pointer before dispatching the action; rich text opens its own links.
      if (e.target instanceof Element && e.target.closest(".cm-content, [contenteditable='true'] a[href]")) return;
      if (!dispatchMouseShortcut(e)) return;
      e.preventDefault();
      e.stopPropagation();
      reset();
      return;
    }
    // Side buttons never reach the target (no editor selection, no focus change).
    e.preventDefault();
    e.stopPropagation();
    reset();
    runMouseBinding(stroke);
  };

  const onWheel = (e: WheelEvent) => {
    doubleModifier.reset();
    if (suspended > 0 || e.defaultPrevented) {
      wheelGesture = null;
      return;
    }
    const stroke = wheelStrokeOf(e);
    if (!stroke) return;
    const consume = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    const direction = Math.sign(e.deltaY);
    // Treat a continuous burst as one gesture, including momentum. Modifiers pressed
    // during the burst must not turn an ordinary scroll into a shortcut.
    if (wheelGesture?.direction === direction && e.timeStamp - wheelGesture.at <= WHEEL_GESTURE_GAP_MS) {
      wheelGesture.at = e.timeStamp;
      if (wheelGesture.binding === stroke) consume();
      return;
    }
    wheelGesture = isDiscreteWheelEvent(e) ? null : { direction, at: e.timeStamp, binding: null };
    const match = effectiveBindings().findLast(([binding, id]) => {
      if (binding !== stroke || !supportsWheelShortcut(id)) return false;
      const action = actionForShortcut(id, stroke);
      return !!action && isActionKeyEnabled(action);
    });
    if (!match) return;
    if (wheelGesture) wheelGesture.binding = stroke;
    consume();
    reset();
    void executeActionFrom("keyboard", match[1]);
  };

  /** The release of a side button: swallowed so the webview doesn't navigate its own history. */
  const onMouseRelease = (e: MouseEvent) => {
    if (e.button < 3) return;
    e.preventDefault();
    e.stopPropagation();
  };

  /** macOS force click: no system Look Up popover over IDE text; the editor navigates instead. */
  const onForceWillBegin = (e: Event) => e.preventDefault();

  const onBlur = () => {
    reset();
    heldMenuKeys.clear();
    doubleModifier.reset();
    wheelGesture = null;
  };

  const onFocusIn = (e: FocusEvent) => {
    if (pendingMenu && !pendingMenu.ownsEvent(e)) reset();
  };

  const onWheelPassive = () => {
    doubleModifier.reset();
    wheelGesture = null;
  };

  let activeWheelListener: ((e: WheelEvent) => void) | null = null;
  const syncWheelListener = () => {
    const next = hasWheelBindings() ? onWheel : onWheelPassive;
    if (activeWheelListener === next) return;
    if (activeWheelListener) target.removeEventListener("wheel", activeWheelListener, true);
    activeWheelListener = next;
    // Keep the window-level wheel listener passive whenever no wheel shortcuts are bound so
    // WebKit's ScrollingTree does not block scroll gestures on a synchronous main-thread round-trip.
    target.addEventListener("wheel", next, { capture: true, passive: next === onWheelPassive });
  };

  const onSwipe = (event: Event) => {
    const stroke = (event as CustomEvent).detail;
    if (suspended > 0 || !isPageSwipe(stroke)) return;
    reset();
    doubleModifier.reset();
    const ids = idsForBinding(stroke);
    for (const id of ids.reverse()) if (runIfEnabled(id, stroke)) return;
  };
  target.addEventListener(PAGE_SWIPE_EVENT, onSwipe);
  target.addEventListener("keydown", onKeyDown, true);
  target.addEventListener("keyup", onKeyUp, true);
  target.addEventListener("focusin", onFocusIn);
  target.addEventListener("mousedown", onMouseDown, true);
  syncWheelListener();
  const unsubKeymap = useKeymap.subscribe(syncWheelListener);
  const unsubPlatform = usePlatform.subscribe(syncWheelListener);
  target.addEventListener("mouseup", onMouseRelease, true);
  target.addEventListener("auxclick", onMouseRelease, true);
  target.addEventListener("webkitmouseforcewillbegin", onForceWillBegin, true);
  target.addEventListener("blur", onBlur);
  return () => {
    dispatchers--;
    reset();
    unsubKeymap();
    unsubPlatform();
    target.removeEventListener(PAGE_SWIPE_EVENT, onSwipe);
    target.removeEventListener("keydown", onKeyDown, true);
    target.removeEventListener("keyup", onKeyUp, true);
    target.removeEventListener("focusin", onFocusIn);
    target.removeEventListener("mousedown", onMouseDown, true);
    if (activeWheelListener) target.removeEventListener("wheel", activeWheelListener, true);
    target.removeEventListener("mouseup", onMouseRelease, true);
    target.removeEventListener("auxclick", onMouseRelease, true);
    target.removeEventListener("webkitmouseforcewillbegin", onForceWillBegin, true);
    target.removeEventListener("blur", onBlur);
  };
}

/** A keymap being edited: a bundled preset and the overrides on top of it. */
export interface KeymapDraft {
  preset: string;
  overrides: Keymap;
}

/**
 * The defaults of `id`: the preset's, or for an action the preset leaves out,
 * the shortcut its plugin declares (`keymaps`). Removing or changing one is an
 * override like any other.
 */
export function presetBindings(preset: string, id: string): string[] {
  const own = platformPreset(preset);
  const keys = own && id in own ? own[id] : useKeymap.getState().extensions?.[id];
  return (keys ?? []).map(normalizeBinding);
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** For linked actions the presence of an override matters even when its keys match the preset. */
export function withBindings(draft: KeymapDraft, id: string, bindings: readonly string[]): Keymap {
  const list = [...new Set(bindings.map(normalizeBinding))];
  const overrides = { ...draft.overrides };
  if (!shortcutParent(id) && !shortcutFamilies.has(id) && sameList(list, presetBindings(draft.preset, id)))
    delete overrides[id];
  else overrides[id] = list;
  return overrides;
}

/** A free id for a user keymap called `name`. */
export function customKeymapId(name: string, customs: Record<string, unknown>): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "keymap";
  let id = `custom.${slug}`;
  for (let i = 2; customs[id] || PRESETS[id]; i++) id = `custom.${slug}-${i}`;
  return id;
}
