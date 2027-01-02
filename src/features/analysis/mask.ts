/** File name masks (`*.sh, *.{js,ts}`; `!` excludes) shared by Reformat Code and Run Inspection by Name. */

export function maskRegExp(glob: string): RegExp {
  const re = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${re}$`, "i");
}

interface MaskGlobs {
  include: string[];
  exclude: string[];
}

/** Index of the `}` that closes the `{` at `open`; -1 when it has none. */
function closingBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return i;
  }
  return -1;
}

/** Splits `text` at the `separators` that are not in a pair of braces, and trims the parts. */
function splitOutsideBraces(text: string, separators: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{") i = Math.max(i, closingBrace(text, i));
    else if (separators.includes(text[i]!)) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

/** `*.{ts,tsx}` as `*.ts` and `*.tsx`; a brace without its pair stays as it is. */
function expandBraces(glob: string): string[] {
  for (let open = glob.indexOf("{"); open >= 0; open = glob.indexOf("{", open + 1)) {
    const close = closingBrace(glob, open);
    if (close < 0) continue;
    const before = glob.slice(0, open);
    const after = expandBraces(glob.slice(close + 1));
    return splitOutsideBraces(glob.slice(open + 1, close), ",")
      .flatMap(expandBraces)
      .flatMap((alternative) => after.map((rest) => before + alternative + rest));
  }
  return [glob];
}

function maskGlobs(mask: string): MaskGlobs {
  const globs = splitOutsideBraces(mask, ",;").filter(Boolean);
  return {
    include: globs.filter((g) => !g.startsWith("!")).flatMap(expandBraces),
    exclude: globs.filter((g) => g.startsWith("!")).flatMap((g) => expandBraces(g.slice(1).trim())),
  };
}

/** Whether a file name matches the comma-separated `mask` (`*.sh, *.{js,ts}`, `!*.min.js`); empty matches every name. */
export function maskMatcher(mask: string): (name: string) => boolean {
  const { include, exclude } = maskGlobs(mask);
  const includeRes = include.map(maskRegExp);
  const excludeRes = exclude.map(maskRegExp);
  return (name) =>
    (!includeRes.length || includeRes.some((re) => re.test(name))) && !excludeRes.some((re) => re.test(name));
}

/** Characters a scope-pattern file glob treats specially (or that separate its terms). */
const SCOPE_GLOB_SPECIAL = new Set(["\\", "[", "]", "{", "}", "(", ")", "&", "|", "!", "*", "?"]);

/** Escapes literal text for a scope-pattern file glob (`file:…`), including the operators around it. */
export function escapeScopeGlob(text: string): string {
  let out = "";
  for (const c of text) out += SCOPE_GLOB_SPECIAL.has(c) ? `\\${c}` : c;
  return out;
}

/** One file-name glob as a scope-pattern term (`file:…`), matching names case-insensitively. */
function scopeTerm(glob: string): string {
  let out = "file:";
  for (const c of glob) {
    if (c === "*" || c === "?") out += c;
    else if (SCOPE_GLOB_SPECIAL.has(c)) out += `\\${c}`;
    else {
      const lower = c.toLowerCase();
      const upper = c.toUpperCase();
      // The backend matches scope globs case-sensitively on Linux; spell out both cases.
      if (lower !== upper && lower.length === 1 && upper.length === 1) out += `[${lower}${upper}]`;
      else out += c;
    }
  }
  return out;
}

/**
 * The file-name mask as an IDEA scope pattern (`file:*.ts&&!file:b.ts`), so
 * the backend lists and counts only matching files. Empty masks match every
 * file; globs containing `/` can never match a file name, as in `maskMatcher`.
 */
export function maskScopePattern(mask: string): string {
  const { include, exclude } = maskGlobs(mask);
  const includeTerms: string[] = [];
  for (const glob of include) if (!glob.includes("/")) includeTerms.push(scopeTerm(glob));
  const excludeTerms: string[] = [];
  for (const glob of exclude) if (glob && !glob.includes("/")) excludeTerms.push(scopeTerm(glob));
  const includePart =
    include.length === 0
      ? "file:*"
      : includeTerms.length === 0
        ? "(file:*&&!file:*)"
        : includeTerms.length === 1
          ? includeTerms[0]!
          : `(${includeTerms.join(" || ")})`;
  if (!excludeTerms.length) return includePart;
  const excluded = excludeTerms.length === 1 ? excludeTerms[0]! : excludeTerms.join(" || ");
  return `${includePart} && !(${excluded})`;
}
