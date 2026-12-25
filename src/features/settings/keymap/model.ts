/**
 * Keymap editing logic: effective bindings for a staged preset + overrides
 * (plugins' default shortcuts count as the preset's), add / remove / reset,
 * conflict detection with `when` overlap, and shortcut search.
 */
import {
  isShortcutGroup,
  shortcutFamilies,
  shortcutOverride,
  shortcutParent,
} from "@/platform/keymaps/shortcutInheritance";
import type { ActionAbbreviations } from "@/platform/actionAbbreviations";
import { allActions, type Action } from "@/platform/actions";
import { evaluateWhen, type ContextKeys } from "@/platform/context";
import {
  customKeymapId,
  defaultPreset,
  normalizeBinding,
  presetBindings,
  shortcutKeyWhen,
  PRESET_TITLES,
  PRESETS,
  useKeymap,
  withBindings,
  type Keymap,
  type KeymapDraft,
} from "@/platform/keymap";

export { presetBindings, withBindings, type KeymapDraft };

export function keymapSearchLabels(): string[] {
  const draft = useKeymap.getState();
  return allActions()
    .filter((a) => isKeymapAction(a, draft))
    .map((a) => a.title);
}

export function resolveBindings(draft: KeymapDraft, id: string): string[] {
  return shortcutOverride(id, draft.overrides)?.map(normalizeBinding) ?? presetBindings(draft.preset, id);
}

/** Hidden actions with shortcuts stay configurable even after their bindings are removed. */
export function isKeymapAction(action: Action, draft: KeymapDraft): boolean {
  return (
    !action.hidden ||
    !!action.keymap ||
    !!shortcutParent(action.id, draft.overrides) ||
    action.id in draft.overrides ||
    presetBindings(draft.preset, action.id).length > 0
  );
}

export function isModified(draft: KeymapDraft, id: string): boolean {
  return id in draft.overrides;
}

export function addBinding(draft: KeymapDraft, id: string, binding: string): Keymap {
  return withBindings(draft, id, [...resolveBindings(draft, id), binding]);
}

export function removeBinding(draft: KeymapDraft, id: string, binding: string): Keymap {
  const b = normalizeBinding(binding);
  return withBindings(
    draft,
    id,
    resolveBindings(draft, id).filter((x) => x !== b),
  );
}

export function resetBindings(draft: KeymapDraft, id: string): Keymap {
  const overrides = { ...draft.overrides };
  delete overrides[id];
  return overrides;
}

/** Re-bases overrides on another preset: drops overrides that now equal the new defaults. */
export function switchPreset(draft: KeymapDraft, preset: string): KeymapDraft {
  const next: KeymapDraft = { preset, overrides: {} };
  for (const [id, keys] of Object.entries(draft.overrides)) next.overrides = withBindings(next, id, keys);
  return next;
}

/** Whether `actionId` already has `abbreviation` (trimmed, case-sensitive). */
export function actionHasAbbreviation(
  abbreviations: ActionAbbreviations,
  actionId: string,
  abbreviation: string,
): boolean {
  const code = abbreviation.trim();
  return !!code && (abbreviations[actionId] ?? []).includes(code);
}

/** Adds `abbreviation` to `actionId`; trimmed, ignoring duplicates. */
export function addAbbreviation(
  abbreviations: ActionAbbreviations,
  actionId: string,
  abbreviation: string,
): ActionAbbreviations {
  const code = abbreviation.trim();
  if (!code || actionHasAbbreviation(abbreviations, actionId, code)) return abbreviations;
  return { ...abbreviations, [actionId]: [...(abbreviations[actionId] ?? []), code] };
}

/** Removes `abbreviation` from `actionId`; drops the action when it has none left. */
export function removeAbbreviation(
  abbreviations: ActionAbbreviations,
  actionId: string,
  abbreviation: string,
): ActionAbbreviations {
  const current = abbreviations[actionId];
  if (!current) return abbreviations;
  const code = abbreviation.trim();
  const next = current.filter((existing) => existing !== code);
  if (next.length === current.length) return abbreviations;
  const out = { ...abbreviations };
  if (next.length) out[actionId] = next;
  else delete out[actionId];
  return out;
}

// ---------------------------------------------------------------------------
// `when` overlap

const COMPARISON = /([\w.\-:/]+)\s*(==|!=)\s*('[^']*'|"[^"]*"|[\w.\-:/]+)/g;
const IDENT = /[A-Za-z_][\w.\-:/]*/g;
const MAX_COMBINATIONS = 4096;

function literal(raw: string): string | number | boolean {
  if (/^['"]/.test(raw)) return raw.slice(1, -1);
  if (raw === "true") return true;
  if (raw === "false") return false;
  return Number.isFinite(+raw) ? +raw : raw;
}

type Value = string | number | boolean | undefined;

/**
 * Whether two `when` clauses can be true at the same time. Enumerates the
 * context keys they mention (true / unset / each compared literal / other) and
 * evaluates both. Focus keys are modelled as one focus location: `editor…Focus`
 * keys only hold in the editor, a view key (`projectViewFocus`, `terminalFocus`…)
 * only in that view, `toolWindowFocus` in any view. Too many keys, or an
 * unparsable clause, counts as overlapping.
 */
export function whensOverlap(a: string | undefined, b: string | undefined): boolean {
  if (!a?.trim() || !b?.trim() || a.trim() === b.trim()) return true;
  const domain = new Map<string, Set<Value>>();
  const add = (key: string, v?: Value) => {
    let set = domain.get(key);
    if (!set) domain.set(key, (set = new Set<Value>([true, undefined, "\u0000other"])));
    if (v !== undefined) set.add(v);
  };
  for (const src of [a, b]) {
    const rest = src.replace(COMPARISON, (_m, key: string, _op, raw: string) => {
      add(key, literal(raw));
      return " ";
    });
    for (const m of rest.match(IDENT) ?? []) add(m);
  }
  const focus = [...domain.keys()].filter((k) => /Focus$/.test(k));
  const editorKeys = focus.filter((k) => k.startsWith("editor"));
  const viewKeys = focus.filter((k) => !k.startsWith("editor") && k !== "toolWindowFocus");
  const locations = ["none", "editor", "toolWindow", ...viewKeys];
  // Free variables: everything except the derived view / tool-window focus keys.
  const free = [...domain.keys()].filter((k) => !viewKeys.includes(k) && k !== "toolWindowFocus");
  const values = free.map((k) => (editorKeys.includes(k) ? [true, false] : [...domain.get(k)!]));
  const total = values.reduce((n, v) => n * v.length, 1) * locations.length;
  if (total > MAX_COMBINATIONS) return true;
  try {
    for (const loc of locations) {
      for (let i = 0; i < total / locations.length; i++) {
        const ctx: ContextKeys = {};
        let rem = i;
        free.forEach((k, ki) => {
          const vs = values[ki]!;
          ctx[k] = vs[rem % vs.length];
          rem = Math.floor(rem / vs.length);
        });
        for (const k of editorKeys) if (loc !== "editor") ctx[k] = false;
        for (const k of viewKeys) ctx[k] = loc === k;
        ctx.toolWindowFocus = loc === "toolWindow" || viewKeys.includes(loc);
        if (evaluateWhen(a, ctx) && evaluateWhen(b, ctx)) return true;
      }
    }
  } catch {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Conflicts

export interface Conflict {
  actionId: string;
  title: string;
  verbatim?: boolean;
  category?: string;
  binding: string;
  /** `same`: identical binding; `prefix`: one is the first stroke of the other's chord. */
  kind: "same" | "prefix";
}

/** Combines an action's `when` and shortcut-only `keyWhen` into the context where its binding can fire. */
function effectiveKeyWhen(
  action: Pick<Action, "id" | "when" | "keyWhen" | "sharedKeyWhen"> | undefined,
  draft: KeymapDraft,
  binding?: string,
): string | undefined {
  if (!action) return undefined;
  const when = action.when?.trim();
  const keyWhen = shortcutKeyWhen(action, draft, binding)?.trim();
  if (when && keyWhen) return `(${when}) && (${keyWhen})`;
  return when || keyWhen || undefined;
}

/** Other actions whose bindings clash with `binding` in an overlapping `when` / `keyWhen` context. */
export function findConflicts(
  draft: KeymapDraft,
  binding: string,
  actionId: string,
  actions: readonly Pick<Action, "id" | "title" | "verbatim" | "category" | "when" | "keyWhen" | "sharedKeyWhen">[],
): Conflict[] {
  const b = normalizeBinding(binding);
  // A parent also dispatches in the contexts of children that still follow it, a group only there.
  const scopes = actions
    .filter((a) => shortcutFamilies.has(actionId) && shortcutParent(a.id, draft.overrides) === actionId)
    .map((a) => effectiveKeyWhen(a, draft));
  if (!isShortcutGroup(actionId))
    scopes.push(
      effectiveKeyWhen(
        actions.find((a) => a.id === actionId),
        draft,
        b,
      ),
    );
  const out: Conflict[] = [];
  for (const other of actions) {
    const parent = shortcutParent(other.id, draft.overrides);
    if (other.id === actionId || isShortcutGroup(other.id)) continue;
    if (parent && (parent === actionId || parent === shortcutParent(actionId))) continue;
    for (const ob of resolveBindings(draft, other.id)) {
      const kind = ob === b ? "same" : ob.startsWith(b + " ") || b.startsWith(ob + " ") ? "prefix" : null;
      if (!kind || !scopes.some((when) => whensOverlap(when, effectiveKeyWhen(other, draft, ob)))) continue;
      // Remove a shared assignment once, without pinning overrides on its children.
      const shared = parent && resolveBindings(draft, parent).includes(ob) && actions.find((a) => a.id === parent);
      const { id, title, verbatim, category } = shared || other;
      if (!out.some((c) => c.actionId === id && c.binding === ob))
        out.push({ actionId: id, title, verbatim, category, binding: ob, kind });
    }
  }
  return out.sort((x, y) => (x.kind === y.kind ? x.title.localeCompare(y.title) : x.kind === "same" ? -1 : 1));
}

/** Overrides with every conflicting assignment removed (IDEA's "Remove other assignments"). */
export function removeConflicts(draft: KeymapDraft, conflicts: readonly Conflict[]): Keymap {
  let overrides = draft.overrides;
  for (const c of conflicts) overrides = removeBinding({ preset: draft.preset, overrides }, c.actionId, c.binding);
  return overrides;
}

/** Shortcut filter: an action matches when one of its bindings equals or starts with `strokes`. */
export function bindingMatches(bindings: readonly string[], strokes: string): boolean {
  if (!strokes) return true;
  const q = normalizeBinding(strokes);
  return bindings.some((b) => b === q || b.startsWith(q + " "));
}

const MODIFIER_ALIASES: Record<string, string> = {
  ctrl: "Ctrl",
  control: "Ctrl",
  ctl: "Ctrl",
  "⌃": "Ctrl",
  alt: "Alt",
  option: "Alt",
  opt: "Alt",
  "⌥": "Alt",
  shift: "Shift",
  "⇧": "Shift",
  meta: "Meta",
  cmd: "Meta",
  command: "Meta",
  super: "Meta",
  win: "Meta",
  "⌘": "Meta",
};

const KEY_ALIASES: Record<string, string> = {
  esc: "escape",
  return: "enter",
  "↵": "enter",
  del: "delete",
  ins: "insert",
  pgup: "pageup",
  pgdn: "pagedown",
  "↑": "up",
  "↓": "down",
  "←": "left",
  "→": "right",
};

export interface QueryStroke {
  mods: Set<string>;
  key: string | null;
}

const MOD_SYMBOLS_RE = /[⌃⌥⇧⌘]/g;

/**
 * A search-field query read as typed shortcut text (`ctrl+shift+n`, `Ctrl+K, Ctrl+I`, `⇧⌘O`,
 * `ctrl shift`), or null when it does not look like one. Needs a modifier, or a lone F-key.
 */
export function parseShortcutQuery(query: string): QueryStroke[] | null {
  const text = query
    .trim()
    .replace(MOD_SYMBOLS_RE, (s) => ` ${s}+`)
    .replace(/\s*\+\s*/g, "+")
    .replace(/^\++|\++$/g, "");
  if (!text) return null;
  const strokes: QueryStroke[] = [];
  let pending: QueryStroke | null = null;
  for (const raw of text.split(/[\s,]+/).filter(Boolean)) {
    const stroke: QueryStroke = pending ?? { mods: new Set(), key: null };
    for (const token of raw.split("+").filter(Boolean)) {
      const lower = token.toLowerCase();
      const mod = MODIFIER_ALIASES[lower];
      if (mod) stroke.mods.add(mod);
      else if (stroke.key !== null) return null;
      else stroke.key = KEY_ALIASES[lower] ?? lower;
    }
    // `ctrl shift n` spells one stroke: modifiers alone carry over to the next word.
    if (stroke.key === null) pending = stroke;
    else {
      strokes.push(stroke);
      pending = null;
    }
  }
  if (pending) strokes.push(pending);
  const hasModifier = strokes.some((s) => s.mods.size > 0);
  const fKey = strokes.length === 1 && /^f\d{1,2}$/.test(strokes[0]!.key ?? "");
  return hasModifier || fKey ? strokes : null;
}

const MODIFIER_NAMES: readonly string[] = ["Ctrl", "Alt", "Shift", "Meta"];

function bindingStroke(stroke: string): QueryStroke {
  const parts = stroke.split("+");
  const last = parts.pop()!;
  const mods = new Set(parts);
  // Double-modifier gestures (`Shift Shift`, `Alt Alt+Up`) have strokes made of a bare modifier.
  if (MODIFIER_NAMES.includes(last)) {
    mods.add(last);
    return { mods, key: null };
  }
  return { mods, key: last.toLowerCase() };
}

/**
 * Text-search match on shortcuts: earlier query strokes must equal the binding's; the last one
 * matches on its key with the same modifiers, or — while only modifiers are typed — on any
 * stroke holding them all (`ctrl+shift` lists every Ctrl+Shift shortcut).
 */
export function shortcutQueryMatches(bindings: readonly string[], query: readonly QueryStroke[]): boolean {
  return bindings.some((binding) => {
    const strokes = normalizeBinding(binding).split(" ").map(bindingStroke);
    if (query.length > strokes.length) return false;
    return query.every((q, i) => {
      const b = strokes[i]!;
      const last = i === query.length - 1;
      if (q.key === null && last) return [...q.mods].every((m) => b.mods.has(m));
      return q.key === b.key && q.mods.size === b.mods.size && [...q.mods].every((m) => b.mods.has(m));
    });
  });
}

// ---------------------------------------------------------------------------
// User keymaps (gear menu: Duplicate… / Rename… / Restore Defaults / Delete)

export interface CustomKeymap {
  name: string;
  parent: string;
  overrides: Keymap;
}

export type CustomKeymaps = Record<string, CustomKeymap>;

/** Base preset + overrides of the selected keymap (a bundled preset or a user keymap). */
export function activeDraft(selected: string, bundledOverrides: Keymap, customs: CustomKeymaps): KeymapDraft {
  const custom = PRESETS[selected] ? undefined : customs[selected];
  if (custom) return { preset: PRESETS[custom.parent] ? custom.parent : defaultPreset(), overrides: custom.overrides };
  return { preset: PRESETS[selected] ? selected : defaultPreset(), overrides: bundledOverrides };
}

/** Display name of a keymap id. */
export function keymapName(id: string, customs: CustomKeymaps): string {
  return customs[id]?.name ?? PRESET_TITLES[id] ?? id;
}

/** `"<name> copy"`, `"<name> copy 2"`, … not used by any keymap yet. */
export function copyName(name: string, customs: CustomKeymaps): string {
  const taken = new Set([...Object.values(customs).map((k) => k.name), ...Object.values(PRESET_TITLES)]);
  const base = `${name} copy`;
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base} ${i}`)) return `${base} ${i}`;
}

/** Error text for a proposed keymap name, or null when valid. */
export function validateKeymapName(name: string, customs: CustomKeymaps, ownId?: string): string | null {
  const n = name.trim();
  if (!n) return "Keymap name cannot be empty";
  const clash =
    Object.values(PRESET_TITLES).includes(n) || Object.entries(customs).some(([id, k]) => id !== ownId && k.name === n);
  return clash ? `Keymap '${n}' already exists` : null;
}

/** Copies the selected keymap (its effective overrides) under `name`; returns the new id. */
export function duplicateKeymap(
  draft: KeymapDraft,
  customs: CustomKeymaps,
  name: string,
): { id: string; customs: CustomKeymaps } {
  const id = customKeymapId(name, customs);
  return {
    id,
    customs: { ...customs, [id]: { name: name.trim(), parent: draft.preset, overrides: { ...draft.overrides } } },
  };
}

export function renameKeymap(customs: CustomKeymaps, id: string, name: string): CustomKeymaps {
  const k = customs[id];
  return k ? { ...customs, [id]: { ...k, name: name.trim() } } : customs;
}

/** Removes a user keymap; the selection falls back to its parent preset. */
export function deleteKeymap(customs: CustomKeymaps, id: string): { customs: CustomKeymaps; selected: string } {
  const { [id]: removed, ...rest } = customs;
  return { customs: rest, selected: removed && PRESETS[removed.parent] ? removed.parent : defaultPreset() };
}

/** Stores edited overrides on the user keymap `id`. */
export function withCustomOverrides(customs: CustomKeymaps, id: string, overrides: Keymap): CustomKeymaps {
  const k = customs[id];
  return k ? { ...customs, [id]: { ...k, overrides } } : customs;
}
