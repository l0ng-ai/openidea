/**
 * Replacement templates of regex searches, read as Replace in Files does
 * (`crates/ide-search/src/template.rs`): `$1`, `${1}`, `$name`, `${name}`, `$$` and the
 * escapes `\n`, `\t`, `\r`, `\$` and `\\`; any other `$` or backslash is text.
 */
import { tx } from "@/platform/i18n";

type Part = string | { group: number | string };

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

const TOKEN = /\\([ntr$\\])|\$(?:([$&])|\{(\w+)\}|(\d+)|([A-Za-z_]\w*))/g;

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
    if (escape) parts.push(ESCAPES[escape]!);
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

/** The text of a template for `match`; a group that took no part in it is empty. */
export function expandReplacement(parts: readonly Part[], match: RegExpExecArray): string {
  return parts
    .map((p) => {
      if (typeof p === "string") return p;
      return (typeof p.group === "number" ? match[p.group] : match.groups?.[p.group]) ?? "";
    })
    .join("");
}

/** The template inserting `text` as written. */
export const literalReplacement = (text: string) => text.replace(/[\\$]/g, "\\$&");
