/**
 * Version completion for Python requirements: the caret replaces only the version token inside
 * a PEP 508 requirement, a Pipfile specifier or a Poetry constraint, keeping typed operators,
 * extras, spacing and environment markers.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import type { DependencyVersions } from "@/platform/ipc";

const NAME_CHAR = /^[A-Za-z0-9._-]$/;
const SPACE = /^\s$/;
const OPERATORS = ["===", "~=", "~", "^", "==", "!=", "<=", ">=", "<", ">"];
// A Poetry bare version or wildcard in a specifier-only span (`1.2.3`, `1.2.*`).
const BARE_VERSION = /^[0-9]+(?:\.[0-9]+)*(?:\.\*)?(?=$|[\s,;)])/;

export interface VersionToken {
  /** The version token's range inside the requirement text. */
  from: number;
  to: number;
  /** The part typed before the caret, used to filter versions. */
  typed: string;
}

/**
 * The version token at `caret` in requirement `raw`, a bare specifier or a Poetry constraint,
 * or `null` outside a specifier version.
 */
export function pythonVersionToken(raw: string, caret: number): VersionToken | null {
  if (caret < 0 || caret > raw.length) return null;
  const skipSpace = (at: number): number => {
    while (at < raw.length && SPACE.test(raw.charAt(at))) at++;
    return at;
  };
  let at = skipSpace(0);
  const nameStart = at;
  // A Poetry bare version or wildcard has no package name in front of it.
  if (!BARE_VERSION.test(raw.slice(at))) {
    while (at < raw.length && NAME_CHAR.test(raw.charAt(at))) at++;
    // A Pipfile entry's span is only its specifier, with no package name in front of it.
    if (at > nameStart) {
      at = skipSpace(at);
      if (raw.charAt(at) === "[") {
        const close = raw.indexOf("]", at + 1);
        if (close < 0) return null;
        at = skipSpace(close + 1);
      }
    }
  }
  // Bare package names, direct references and markers have no version to complete.
  if (at >= raw.length || raw.charAt(at) === ";" || raw.charAt(at) === "@") return null;

  let start = at;
  let end: number;
  if (raw.charAt(at) === "(") {
    start = skipSpace(at + 1);
    const close = raw.indexOf(")", start);
    if (close < 0) return null;
    end = close;
  } else {
    const semicolon = raw.indexOf(";", start);
    end = semicolon < 0 ? raw.length : semicolon;
  }
  if (start >= end) return null;

  let clauseStart = start;
  while (clauseStart <= end) {
    let comma = raw.indexOf(",", clauseStart);
    if (comma < 0 || comma >= end) comma = end;
    let lead = clauseStart;
    while (lead < comma && SPACE.test(raw.charAt(lead))) lead++;
    const clause = raw.slice(lead, comma);
    const operator = OPERATORS.find((candidate) => clause.startsWith(candidate));
    if (operator) {
      let tokenStart = lead + operator.length;
      while (tokenStart < comma && SPACE.test(raw.charAt(tokenStart))) tokenStart++;
      let tokenEnd = tokenStart;
      while (tokenEnd < comma && !SPACE.test(raw.charAt(tokenEnd))) tokenEnd++;
      if (caret >= tokenStart && caret <= tokenEnd) {
        return { from: tokenStart, to: tokenEnd, typed: raw.slice(tokenStart, caret) };
      }
    } else if (/^[0-9]/.test(clause)) {
      // A Poetry bare version or wildcard inside a comma-separated specifier (`1.2.3`, `1.2.*`).
      const tokenEnd = lead + clause.trimEnd().length;
      if (caret >= lead && caret <= tokenEnd) {
        return { from: lead, to: tokenEnd, typed: raw.slice(lead, caret) };
      }
    }
    if (comma >= end) return null;
    clauseStart = comma + 1;
  }
  return null;
}

export function pythonVersionCompletions(item: DependencyVersions, ctx: CompletionContext): CompletionResult | null {
  const { dependency, versions } = item;
  const raw = ctx.state.sliceDoc(dependency.from, dependency.to);
  const token = pythonVersionToken(raw, ctx.pos - dependency.from);
  if (!token) return null;
  return {
    from: dependency.from + token.from,
    to: dependency.from + token.to,
    filter: false,
    options: versions
      .filter((version) => ctx.explicit || version.startsWith(token.typed))
      .map((version) => ({
        label: version,
        type: "constant",
        detail: dependency.package,
        apply: version,
      })),
  };
}
