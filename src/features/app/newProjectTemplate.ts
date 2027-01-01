/**
 * Field defaults of File › New Project generators: `{{field}}` / `{{field|filter|…}}`
 * over the fields before them, rendered as `crates/ide-scaffold/src/template.rs` does.
 */
import type { Field } from "@/platform/ipc";

export type Values = Record<string, string>;

function words(s: string): string[] {
  const out: string[] = [];
  let word = "";
  let prevLower = false;
  for (const c of s) {
    if (!/[\p{L}\p{N}]/u.test(c)) {
      if (word) out.push(word);
      word = "";
      prevLower = false;
      continue;
    }
    const upper = c !== c.toLowerCase();
    if (upper && prevLower && word) {
      out.push(word);
      word = "";
    }
    prevLower = c !== c.toUpperCase() || /\d/.test(c);
    word += c;
  }
  if (word) out.push(word);
  return out;
}

const JAVA_KEYWORDS =
  "_ abstract assert boolean break byte case catch char class const continue default do double else enum extends false final finally float for goto if implements import instanceof int interface long native new null package private protected public return short static strictfp super switch synchronized this throw throws transient true try void volatile while";

/** Kotlin's hard keywords: the others are fine in a package name. */
const KOTLIN_KEYWORDS =
  "as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while";

/** With the GNU ones: CMake builds as `gnu++` by default, where `linux` and `unix` are macros. */
const CPP_KEYWORDS =
  "alignas alignof and and_eq asm auto bitand bitor bool break case catch char char16_t char32_t char8_t class co_await co_return co_yield compl concept const const_cast consteval constexpr constinit continue decltype default delete do double dynamic_cast else enum explicit export extern false float for friend goto if inline int linux long mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public register reinterpret_cast requires return short signed sizeof static static_assert static_cast struct switch template this thread_local throw true try typedef typeid typename typeof union unix unsigned using virtual void volatile wchar_t while xor xor_eq";

const isOneOf = (word: string, list: string) => list.split(" ").includes(word);

/** `value` with an underscore after each segment that is one of `keywords` (JLS 6.1). */
const packageName = (value: string, keywords: string) =>
  value
    .split(".")
    .map((s) => (isOneOf(s, keywords) ? `${s}_` : s))
    .join(".");

function apply(filter: string, value: string): string {
  switch (filter) {
    case "path":
      return value.replaceAll(".", "/");
    case "ident": {
      const s = value.toLowerCase().replace(/[^a-z0-9_]/g, "");
      return /^\d/.test(s) ? `_${s}` : s;
    }
    case "java-package":
      return packageName(value, JAVA_KEYWORDS);
    case "kotlin-package":
      return packageName(value, KOTLIN_KEYWORDS);
    case "kebab":
      return words(value)
        .map((w) => w.toLowerCase())
        .join("-");
    case "snake":
      return words(value)
        .map((w) => w.toLowerCase())
        .join("_");
    case "pascal":
      return words(value)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join("");
    case "lower":
      return value.toLowerCase();
    case "c99": {
      const s = value.replace(/[^\p{L}\p{N}_]/gu, "_");
      return /^\d/.test(s) ? `_${s}` : s;
    }
    case "cname":
      return /^\p{N}/u.test(value) || isOneOf(value, CPP_KEYWORDS) ? `lib${value}` : value;
    case "bundle":
      return value.replace(/[^A-Za-z0-9.-]/g, "-");
    case "json":
      return JSON.stringify(value).slice(1, -1);
    default: {
      // `part:N` — the Nth `:`-separated segment, 0-based: `g:a:v` with `part:1` → `a`.
      const part = /^part:(\d+)$/.exec(filter);
      return part ? (value.split(":")[Number(part[1])] ?? "") : value;
    }
  }
}

export function render(template: string, values: Values): string {
  return template.replace(/\{\{([^}]*)\}\}/g, (_, expr: string) => {
    const [name = "", ...filters] = expr.split("|").map((p) => p.trim());
    return filters.reduce((v, f) => apply(f, v), values[name] ?? "");
  });
}

/** `edited` plus every field's rendered default it lacks, `name` included. */
export function effectiveValues(fields: readonly Field[], name: string, edited: Values): Values {
  const out: Values = { name: name.trim(), ...edited };
  for (const f of fields) if (!(f.id in out)) out[f.id] = render(f.default, out);
  return out;
}

export function isVisible(field: Field, values: Values): boolean {
  return Object.entries(field.visible).every(([id, allowed]) => allowed.includes(values[id] ?? ""));
}

/**
 * The project folder's name: the generator's `directory` template (a .NET solution's name) over
 * the values the form sends — a hidden field falls back to its default, as `ide-scaffold` does —
 * or the project name.
 */
export function projectFolder(
  directory: string | null | undefined,
  fields: readonly Field[],
  name: string,
  edited: Values,
): string {
  if (!directory) return name.trim();
  const shown = effectiveValues(fields, name, edited);
  const sent = Object.fromEntries(
    Object.entries(edited).filter(([id]) => {
      const field = fields.find((f) => f.id === id);
      return !field || isVisible(field, shown);
    }),
  );
  return render(directory, effectiveValues(fields, name, sent)).trim() || name.trim();
}

/** `a` ≥ `b`, comparing the numeric parts of dotted versions (`ide-scaffold`'s `version_at_least`). */
export function versionAtLeast(a: string, b: string): boolean {
  const parts = (s: string) => {
    const out: number[] = [];
    for (const p of s.split(/[.+-]/)) {
      const digits = /^\d+/.exec(p);
      if (!digits) break;
      out.push(Number(digits[0]));
    }
    return out;
  };
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0;
  }
  return true;
}

/** Why `value` is not acceptable for `field`, or null. */
export function fieldError(field: Field, value: string): string | null {
  if (field.kind.type !== "text" || !field.kind.pattern) return null;
  try {
    return new RegExp(field.kind.pattern, "u").test(value) ? null : "Invalid value";
  } catch {
    return null;
  }
}
