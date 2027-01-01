/**
 * IntelliJ's RegExpSuspiciousBackref inspection for regular expression literals: a back reference
 * to a group that can't have matched when it is reached, as in `/\1(abc)/` and `/a(b)c|(xy)\1z/`.
 * In JavaScript such a reference matches the empty string, so the expression matches more than it
 * says. As there, it has no quick fix: which group was meant is not known.
 */
import { tx } from "@/platform/i18n";
import {
  REGEXP_SUSPICIOUS_BACK_REFERENCE_INSPECTION,
  REGEXP_SUSPICIOUS_BACK_REFERENCE_PRODUCER,
} from "@/platform/inspections";
import { classEnd, regExpInspection, type RegExpProblem } from "./regExpInspection";

/** What follows the `(` of a group that isn't a plain capturing one: a lookaround, a name, or modifiers. */
const GROUP_START = /\?(?:(<?[=!])|<([^>]+)>|[ims]*(?:-[ims]*)?:)/y;
const BACK_REFERENCE = /\\(?:([1-9]\d*)|k<([^>]+)>)/y;

/** Why a group has no match for a back reference. */
type Reason = "after" | "afterInLookbehind" | "branch" | "nested" | "negative";

interface BackReferenceProblem extends RegExpProblem {
  reason: Reason;
  /** The number or name the reference uses. */
  group: string;
}

/** A group of any kind, or the whole expression. */
interface Scope {
  parent: Scope | null;
  /** The branch of `parent` it is in. */
  parentBranch: number;
  /** `=`, `!`, `<=` or `<!` for a lookaround. */
  look: string;
  from: number;
  to: number;
  /** The branch being read. */
  branch: number;
}

interface BackReference extends RegExpProblem {
  scope: Scope;
  branch: number;
  group: string;
}

/** Why `group` can't have matched when `reference` is reached, or null when it can. */
function reasonOf(reference: BackReference, group: Scope): Reason | null {
  /** The scopes around the reference, each with the branch the reference is in. */
  const around = new Map<Scope, number>();
  let { branch } = reference;
  for (let scope: Scope | null = reference.scope; scope; scope = scope.parent) {
    around.set(scope, branch);
    branch = scope.parentBranch;
  }
  if (around.has(group)) return "nested";
  let inner = group;
  let negative = false;
  while (!around.has(inner.parent!)) {
    inner = inner.parent!;
    negative ||= inner.look.endsWith("!");
  }
  let common: Scope | null = inner.parent;
  if (around.get(common!) !== inner.parentBranch) return "branch";
  while (common && !common.look) common = common.parent;
  // A lookbehind matches from right to left.
  if (common?.look.startsWith("<")) {
    if (group.to <= reference.from) return "afterInLookbehind";
  } else if (reference.to <= group.from) return "after";
  return negative ? "negative" : null;
}

/** The back references of `source` (a literal's text between its slashes) to groups that can't have matched yet. */
export function suspiciousBackReferences(source: string, flags = ""): BackReferenceProblem[] {
  if (!/\\[1-9k]/.test(source)) return [];
  const groups: Scope[] = [];
  /** By name; branches of an alternation can use the same one. */
  const named = new Map<string, Scope[]>();
  const references: BackReference[] = [];
  let current: Scope = { parent: null, parentBranch: 0, look: "", from: 0, to: source.length, branch: 0 };
  for (let i = 0; i < source.length;) {
    const char = source[i];
    if (char === "\\") {
      BACK_REFERENCE.lastIndex = i;
      const reference = BACK_REFERENCE.exec(source);
      const to = reference ? BACK_REFERENCE.lastIndex : i + 2;
      if (reference)
        references.push({ from: i, to, scope: current, branch: current.branch, group: reference[1] ?? reference[2]! });
      i = to;
    } else if (char === "[") {
      // Classes nest with the `v` flag only.
      i = classEnd(source, i, flags.includes("v"));
      if (i < 0) return [];
    } else if (char === "(") {
      const scope: Scope = { parent: current, parentBranch: current.branch, look: "", from: i, to: -1, branch: 0 };
      i++;
      if (source[i] === "?") {
        GROUP_START.lastIndex = i;
        const start = GROUP_START.exec(source);
        if (!start) return [];
        i = GROUP_START.lastIndex;
        scope.look = start[1] ?? "";
        const name = start[2];
        if (name) {
          groups.push(scope);
          named.set(name, [...(named.get(name) ?? []), scope]);
        }
      } else groups.push(scope);
      current = scope;
    } else if (char === ")") {
      if (!current.parent) return [];
      current.to = ++i;
      current = current.parent;
    } else {
      if (char === "|") current.branch++;
      i++;
    }
  }
  if (current.parent) return [];
  return references.flatMap((reference) => {
    const { from, to, group } = reference;
    // A number without a group is an octal escape.
    const numbered = source[from + 1] === "k" ? undefined : groups[Number(group) - 1];
    const targets = numbered ? [numbered] : (named.get(group) ?? []);
    const reasons = targets.map((target) => reasonOf(reference, target));
    const reason = reasons[0];
    return reason && reasons.every(Boolean) ? [{ from, to, reason, group }] : [];
  });
}

function message({ reason, group }: BackReferenceProblem): string {
  switch (reason) {
    case "after":
      return tx`Group ${group} is defined after this back reference`;
    case "afterInLookbehind":
      return tx`Group ${group} is matched after this back reference, because a lookbehind matches from right to left`;
    case "branch":
      return tx`Group ${group} and this back reference are in different branches`;
    case "nested":
      return tx`This back reference is inside group ${group}, which it refers to`;
    case "negative":
      return tx`Group ${group} is in a negative lookaround, so it has no match outside it`;
  }
}

export const suspiciousBackReferenceExtension = regExpInspection({
  inspection: REGEXP_SUSPICIOUS_BACK_REFERENCE_INSPECTION,
  producer: REGEXP_SUSPICIOUS_BACK_REFERENCE_PRODUCER,
  find: suspiciousBackReferences,
  message: (_, found) => message(found),
}).extension;
