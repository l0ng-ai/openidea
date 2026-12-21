/**
 * CSS custom properties of the project as gutter swatches: every `var(--name)` on a line whose
 * value resolves to a color (nested references followed, fallbacks used) shows the resolved color.
 * The variables come from the backend index (`web_css_variables`), the same source the `var(`
 * completion and hover use, so the resolution works across files with no backend changes.
 */
import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { whenSynced, type EditorDocContext } from "@/editor/api";
import { STYLESHEETS, swatchColor } from "@/editor/lsp/cssVariables";
import { call, commands, isTauri, type CssVariable, type Location } from "@/platform/ipc";

export const setVars = StateEffect.define<CssVariable[]>();

/** The project's variables, refreshed by `varVariables` below; empty until the first fetch lands. */
export const cssVars = StateField.define<CssVariable[]>({
  create: () => [],
  update: (vars, tr) => {
    for (const e of tr.effects) if (e.is(setVars)) return e.value;
    return vars;
  },
});

/** Fetches the project's variables once and again after document edits (debounced, stale answers dropped). */
export function varVariables(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0) return [];
  return ViewPlugin.define(
    (view) =>
      new (class {
        timer: ReturnType<typeof setTimeout> | undefined;
        generation = 0;
        constructor() {
          this.schedule();
        }
        schedule() {
          this.generation++;
          clearTimeout(this.timer);
          this.timer = setTimeout(() => void this.run(), 300);
        }
        update(u: ViewUpdate) {
          if (u.docChanged) this.schedule();
        }
        async run() {
          const gen = this.generation;
          if (!STYLESHEETS.has(ctx.language) || !isTauri()) return;
          const text = view.state.doc;
          try {
            await whenSynced(view);
            const vars = await call(commands.webCssVariables(ctx.doc));
            if (gen !== this.generation || view.state.doc !== text || !view.dom.isConnected) return;
            view.dispatch({ effects: setVars.of(vars) });
          } catch {
            // No variables this document (or it went away).
          }
        }
        destroy() {
          this.generation++;
          clearTimeout(this.timer);
        }
      })(),
  );
}

/** `--name` → declared value, the document's own declaration first (the backend lists it first). */
export function varsByName(vars: readonly CssVariable[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const v of vars) if (v.value && !map.has(v.name)) map.set(v.name, v.value);
  return map;
}

const byName = new WeakMap<readonly CssVariable[], Map<string, string>>();
/** The lookup map of the field's array, rebuilt once per fetch instead of once per line. */
export function varsOf(state: EditorState): Map<string, string> | undefined {
  const vars = state.field(cssVars, false);
  if (!vars?.length) return undefined;
  let map = byName.get(vars);
  if (!map) byName.set(vars, (map = varsByName(vars)));
  return map;
}

/** `--name` → the declaration `varsByName` takes its value from: where a swatch's click leads. */
export function varLocations(vars: readonly CssVariable[]): Map<string, Location> {
  const map = new Map<string, Location>();
  for (const v of vars) if (v.value && !map.has(v.name)) map.set(v.name, v.location);
  return map;
}

const locationsByName = new WeakMap<readonly CssVariable[], Map<string, Location>>();
/** The declarations of the field's array, rebuilt once per fetch like `varsOf`. */
export function varLocationsOf(state: EditorState): Map<string, Location> | undefined {
  const vars = state.field(cssVars, false);
  if (!vars?.length) return undefined;
  let map = locationsByName.get(vars);
  if (!map) locationsByName.set(vars, (map = varLocations(vars)));
  return map;
}

/** A chain longer than this is treated as unresolvable (a cycle reaches it quickly). */
const MAX_DEPTH = 8;

const VAR_CALL = /\bvar\(\s*(--[\w-]+)\s*(?:,\s*((?:[^()]|\([^()]*\))*))?\)/g;

/**
 * `--name`'s declared value with every nested `var()` reference followed (a missing name falls back
 * to the call's fallback), or null when it is missing, cyclic or nested too deeply.
 */
export function resolveVarColor(
  name: string,
  byName: ReadonlyMap<string, string>,
  seen: ReadonlySet<string> = new Set(),
  depth = 0,
): string | null {
  if (depth > MAX_DEPTH || seen.has(name)) return null;
  const value = byName.get(name);
  if (value === undefined) return null;
  return substituted(value, byName, new Set(seen).add(name), depth + 1);
}

function substituted(
  value: string,
  byName: ReadonlyMap<string, string>,
  seen: ReadonlySet<string>,
  depth: number,
): string | null {
  let failed = false;
  const out = value.replace(VAR_CALL, (whole, inner: string, fallback?: string) => {
    const resolved = resolveVarColor(inner, byName, seen, depth);
    if (resolved !== null) return resolved;
    if (fallback !== undefined) {
      const fb = substituted(fallback, byName, seen, depth);
      if (fb !== null) return fb;
    }
    failed = true;
    return whole;
  });
  return failed ? null : out;
}

/** `value` with its `var()` references replaced by the project's values, when that is a color. */
export function substitutedColor(value: string, byName: ReadonlyMap<string, string>): string | null {
  return swatchColor(substituted(value, byName, new Set(), 0));
}

export interface VarSwatch {
  /** UTF-16 offsets of the `var(--name)` call in the line. */
  from: number;
  to: number;
  title: string;
  fill: string;
  /** The declaration of the variable written at the usage, not the end of its chain. */
  target?: Location;
}

/** One swatch per `var(--name)` on `line` that resolves to a color, in source order. */
export function varSwatches(
  line: string,
  byName: ReadonlyMap<string, string>,
  locations?: ReadonlyMap<string, Location>,
): VarSwatch[] {
  const out: VarSwatch[] = [];
  for (const m of line.matchAll(/\bvar\(\s*(--[\w-]+)\)?/g)) {
    const fill = swatchColor(resolveVarColor(m[1]!, byName));
    if (!fill) continue;
    const target = locations?.get(m[1]!);
    const title = `var(${m[1]}) = ${fill}`;
    out.push({ from: m.index, to: m.index + m[0].length, title, fill, ...(target ? { target } : {}) });
  }
  return out;
}
