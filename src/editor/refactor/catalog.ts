/**
 * IDEA's refactorings and how language-server code actions map onto them:
 * `refactor.extract.*` → Extract Method / Introduce Variable…, `refactor.inline*`
 * → Inline, `refactor.move*` → Move, signature rewrites → Change Signature.
 * Pull Members Up / Push Members Down come from the Java extension, Java's Extract Interface from
 * jdtls requests, not code actions; tsserver's "Extract to interface / type alias" are code actions.
 * Pure; used by Refactor This (⌃T) and the Refactor menu actions.
 */
import type { CodeAction } from "@/bindings";

export type RefactoringId =
  | "rename"
  | "changeSignature"
  | "move"
  | "safeDelete"
  | "invertBoolean"
  | "extractMethod"
  | "extractVariable"
  | "extractConstant"
  | "extractField"
  | "extractParameter"
  | "extractInterface"
  | "extractTypeAlias"
  | "inline"
  | "pullMembersUp"
  | "pushMembersDown";

export interface Refactoring {
  id: RefactoringId;
  /** Action id (keymaps, menu). */
  action: string;
  label: string;
  section?: { id: string; label?: string };
  /** LSP kind prefix that can produce it; null for client-side refactorings. */
  kind: string | null;
  /** IDEA's reason when nothing applies at the caret / selection. */
  reason: (selection: boolean) => string;
}

const AT_NAME = "Caret should be positioned at the name of the element to be refactored";
const EXTRACT = { id: "extract", label: "Extract/Introduce" };
const MOVE = { id: "move" };
const HIERARCHY = { id: "hierarchy" };

/** IDEA's Refactor This order. */
export const REFACTORINGS: readonly Refactoring[] = [
  {
    id: "rename",
    action: "refactor.rename",
    label: "Rename…",
    kind: null,
    reason: () => "Caret should be on a symbol",
  },
  {
    id: "changeSignature",
    action: "refactor.changeSignature",
    label: "Change Signature…",
    kind: "refactor.rewrite",
    reason: () => "Caret should be positioned at the name of the function or method to be refactored",
  },
  {
    id: "extractVariable",
    action: "refactor.extractVariable",
    label: "Introduce Variable…",
    section: EXTRACT,
    kind: "refactor.extract",
    reason: (sel) => (sel ? "Selected block should represent an expression" : "Caret should be inside an expression"),
  },
  {
    id: "extractConstant",
    action: "refactor.extractConstant",
    label: "Introduce Constant…",
    section: EXTRACT,
    kind: "refactor.extract",
    reason: (sel) => (sel ? "Selected block should represent an expression" : "Caret should be inside an expression"),
  },
  {
    id: "extractField",
    action: "refactor.extractField",
    label: "Introduce Field…",
    section: EXTRACT,
    kind: "refactor.extract",
    reason: (sel) =>
      sel ? "Selected block should represent an expression" : "Caret should be inside an expression in a class",
  },
  {
    id: "extractParameter",
    action: "refactor.extractParameter",
    label: "Introduce Parameter…",
    section: EXTRACT,
    kind: "refactor.extract",
    reason: (sel) =>
      sel ? "Selected block should represent an expression" : "Caret should be inside an expression in a function",
  },
  {
    id: "extractMethod",
    action: "refactor.extractMethod",
    label: "Extract Method…",
    section: EXTRACT,
    kind: "refactor.extract",
    reason: (sel) =>
      sel ? "Selected block should represent a set of statements or an expression" : "Select the code to extract",
  },
  {
    id: "extractInterface",
    action: "refactor.extractInterface",
    label: "Extract Interface…",
    section: EXTRACT,
    // Java runs it through the dialog; TypeScript through tsserver's "Extract to interface".
    kind: "refactor.extract",
    reason: () => "Selected block should represent an object type",
  },
  {
    id: "extractTypeAlias",
    action: "refactor.extractTypeAlias",
    label: "Extract Type Alias…",
    section: EXTRACT,
    kind: "refactor.extract",
    reason: () => "Selected block should represent a type",
  },
  {
    id: "inline",
    action: "refactor.inline",
    label: "Inline…",
    section: { id: "inline" },
    kind: "refactor.inline",
    reason: () => AT_NAME,
  },
  { id: "move", action: "refactor.move", label: "Move…", section: MOVE, kind: "refactor.move", reason: () => AT_NAME },
  {
    id: "safeDelete",
    action: "refactor.safeDelete",
    label: "Safe Delete…",
    section: MOVE,
    kind: null,
    reason: () => "Caret should be on a symbol",
  },
  {
    id: "invertBoolean",
    action: "refactor.invertBoolean",
    label: "Invert Boolean…",
    kind: null,
    reason: (selection) =>
      selection
        ? "Selected code should contain a boolean variable, parameter, attribute or method"
        : "Caret should be on a boolean variable, parameter, attribute or method",
  },
  {
    id: "pullMembersUp",
    action: "refactor.pullMembersUp",
    label: "Pull Members Up…",
    section: HIERARCHY,
    kind: null,
    reason: () => "Caret should be inside a class that has members to pull up",
  },
  {
    id: "pushMembersDown",
    action: "refactor.pushMembersDown",
    label: "Push Members Down…",
    section: HIERARCHY,
    kind: null,
    reason: () => "Caret should be inside a class that has members to push down",
  },
];

/** Refactorings of the class hierarchy, run by the app-owned Java extension (`hierarchy.ts`). */
export const HIERARCHY_REFACTORINGS: ReadonlySet<RefactoringId> = new Set(["pullMembersUp", "pushMembersDown"]);

export function refactoring(id: RefactoringId): Refactoring {
  return REFACTORINGS.find((r) => r.id === id)!;
}

/** IDEA's hint text for a refactoring that cannot run. */
export function cannotPerform(reason: string): string {
  return `Cannot perform refactoring. ${reason.replace(/\.$/, "")}`;
}

const kindIs = (kind: string, prefix: string) => kind === prefix || kind.startsWith(`${prefix}.`);

// java-analyzer can return all five with the same kind and localized titles.
// Its lazy actions carry a stable id for codeAction/resolve.
const JAVA_EXTRACT_IDS = new Map<string, RefactoringId>([
  ["extract_variable", "extractVariable"],
  ["extract_constant", "extractConstant"],
  ["extract_field", "extractField"],
  ["extract_method", "extractMethod"],
  ["introduce_parameter", "extractParameter"],
]);

/**
 * The IDEA refactoring a server code action implements, or null (e.g. "Convert
 * to arrow function"). Some servers (typescript-language-server) report every
 * refactoring as plain `refactor`, so titles decide when the kind is generic.
 */
export function classifyAction(action: Pick<CodeAction, "kind" | "title"> & { data?: unknown }): RefactoringId | null {
  const kind = action.kind ?? "";
  const { title, data } = action;
  if (!kindIs(kind, "refactor")) return null;
  if (kind === "refactor.extract" && typeof data === "object" && data && "id" in data && typeof data.id === "string") {
    const id = JAVA_EXTRACT_IDS.get(data.id);
    if (id) return id;
  }
  const generic = kind === "refactor" || kindIs(kind, "refactor.rewrite");
  // pylsp-rope's "Convert local variable to field" (kind refactor.rewrite) is IDEA's Introduce Field.
  if (/\blocal variable to field\b/i.test(title)) return "extractField";
  if (kindIs(kind, "refactor.extract") || (generic && /^(extract|introduce)\b/i.test(title))) {
    const sub = kind.slice("refactor.extract".length);
    const is = (re: RegExp) => re.test(sub) || re.test(title);
    // tsserver ("Extract to typedef" is its JSDoc form in JavaScript).
    if (/^extract to (type alias|typedef)$/i.test(title)) return "extractTypeAlias";
    if (/^extract to interface$/i.test(title)) return "extractInterface";
    if (
      /^(extract|introduce)( (in)?to)?( an?)? (type\b|typedef|interface|struct|enum|trait|superclass|module)/i.test(
        title,
      )
    )
      return null;
    // rope: a module-level method has no IDEA counterpart; a module-level variable is a constant.
    if (/\bglobal method\b/i.test(title)) return null;
    if (/\bglobal variable\b/i.test(title)) return "extractConstant";
    if (is(/function|method/i)) return "extractMethod";
    if (is(/field|member|property/i)) return "extractField";
    if (is(/parameter|argument/i)) return "extractParameter";
    // TypeScript: "Extract to constant in enclosing scope" is a local (IDEA's Introduce Variable).
    if (/enclosing scope/i.test(title)) return "extractVariable";
    if (is(/constant|static/i)) return "extractConstant";
    if (is(/variable|local|\blet\b/i)) return "extractVariable";
    return null;
  }
  if (kindIs(kind, "refactor.inline") || (generic && /^inline\b/i.test(title))) return "inline";
  if (kindIs(kind, "refactor.move") || (generic && /^move\b/i.test(title))) return "move";
  if (/signature/i.test(kind) || /\bchange signature\b|\breorder (parameters|arguments)\b/i.test(title))
    return "changeSignature";
  return null;
}

/**
 * Whether servers advertising `advertised` (`codeActionProvider.codeActionKinds`)
 * could offer `kind`: a listed kind equal to it, a parent of it (`refactor`
 * covers `refactor.move`) or a child of it. Unknown (`null`) means maybe.
 */
export function kindAdvertised(advertised: readonly string[] | null, kind: string): boolean {
  if (!advertised) return true;
  return advertised.some((k) => k !== "" && (kindIs(kind, k) || kindIs(k, kind)));
}

/** "rust" → "Rust" when the language list is not at hand. */
export function fallbackLanguageName(id: string): string {
  const known: Record<string, string> = {
    typescript: "TypeScript",
    javascript: "JavaScript",
    typescriptreact: "TypeScript JSX",
    javascriptreact: "JavaScript JSX",
    cpp: "C++",
    csharp: "C#",
    php: "PHP",
    css: "CSS",
    html: "HTML",
    json: "JSON",
    yaml: "YAML",
    toml: "TOML",
    sql: "SQL",
  };
  return known[id] ?? (id ? id[0]!.toUpperCase() + id.slice(1) : id);
}
