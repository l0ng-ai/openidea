/**
 * Replacement templates of regex searches, read as Replace in Files does
 * (`crates/ide-search/src/template.rs`): `$1`, `${1}`, `$name`, `${name}`, `$$` and the
 * escapes `\n`, `\t`, `\r`, `\$` and `\\`. `\u` and `\l` change the case of the next character,
 * `\U` and `\L` of everything up to `\E`; any other `$` or backslash is text.
 */
import { tx } from "@/platform/i18n";

type CaseEscape = "u" | "l" | "U" | "L" | "E";

type Part = string | { group: number | string } | { case: CaseEscape };

export type Replacement = { parts: Part[]; error?: undefined } | { error: string };

interface Groups {
  count: number;
  names: ReadonlySet<string>;
}

function groupsOf(pattern: string): Groups {
  // The added empty alternative always matches, and a match lists every group of the pattern.
  const match = new RegExp(`${pattern}|`, "u").exec("")!;
  return { count: match.length, names: new Set(Object.keys(match.groups ?? {})) };
}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", $: "$", "\\": "\\" };

const TOKEN = /\\([ntr$\\ulULE])|\$(?:([$&])|\{(\w+)\}|(\d+)|([A-Za-z_]\w*))/g;

/** The longest prefix of `digits` that numbers a group: `$10` is group 1 and a `0` without a group 10. */
function numbered(digits: string, count: number): number {
  let len = 1;
  while (len < digits.length && +digits.slice(0, len + 1) < count) len++;
  return len;
}

/** Reads `template` for a valid `pattern`. */
export function parseReplacement(template: string, pattern: string): Replacement {
  const groups = groupsOf(pattern);
  const parts: Part[] = [];
  const missing = (group: string) => ({ error: tx`Invalid replacement: the pattern has no group ${group}` });
  let at = 0;
  for (const m of template.matchAll(TOKEN)) {
    const [token, escape, sign, braced, digits, name] = m;
    parts.push(template.slice(at, m.index));
    at = m.index + token.length;
    if (escape) parts.push(ESCAPES[escape] ?? { case: escape as CaseEscape });
    else if (sign === "$") parts.push("$");
    else if (sign) return { error: tx("Invalid replacement: use $0 for the whole match instead of $&") };
    else if (digits) {
      const len = numbered(digits, groups.count);
      const group = digits.slice(0, len);
      if (+group >= groups.count) return missing(group);
      parts.push({ group: +group }, digits.slice(len));
    } else {
      const ref = (braced ?? name)!;
      const group = /^\d+$/.test(ref) ? +ref : ref;
      if (typeof group === "number" ? group >= groups.count : !groups.names.has(group)) return missing(ref);
      parts.push({ group });
    }
  }
  parts.push(template.slice(at));
  return { parts };
}

const changeCase = (text: string, upper: boolean) => (upper ? text.toUpperCase() : text.toLowerCase());

/** The text of a template for `match`; a group that took no part in it is empty. */
export function expandReplacement(parts: readonly Part[], match: RegExpExecArray): string {
  let out = "";
  // Whether the next character, and the text up to `\E`, become upper case; null leaves them as they are.
  let next: boolean | null = null;
  let run: boolean | null = null;
  for (const p of parts) {
    if (typeof p === "object" && "case" in p) {
      if (p.case === "u" || p.case === "l") next = p.case === "u";
      else if (p.case === "E") next = run = null;
      else run = p.case === "U";
      continue;
    }
    let text =
      typeof p === "string" ? p : ((typeof p.group === "number" ? match[p.group] : match.groups?.[p.group]) ?? "");
    if (next !== null && text) {
      const first = String.fromCodePoint(text.codePointAt(0)!);
      out += changeCase(first, next);
      text = text.slice(first.length);
      next = null;
    }
    out += run === null ? text : changeCase(text, run);
  }
  return out;
}

/** Whether a template sets the case itself, so that Preserve Case leaves its text alone. */
export const changesCase = (parts: readonly Part[]) => parts.some((p) => typeof p === "object" && "case" in p);

/** The template inserting `text` as written. */
export const literalReplacement = (text: string) => text.replace(/[\\$]/g, "\\$&");
