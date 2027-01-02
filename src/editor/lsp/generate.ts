import type { CodeAction } from "@/bindings";

const GENERATE_TITLE =
  /^(generate|implement|override|declare missing methods\b|declare implicit (copy|move)\b|add (test for\b|methods to .+ implement\b|missing (?:(?:default|abstract|struct|match|switch|enum) )?(?:members?|methods?|fields?|propert(?:y|ies)|trait items?|constructors?|overrides?|cases?|arms?|branch(?:es)?)\b|derive|impl|getter|setter|constructor)|create (constructor|getter|setter))/i;

/** Kinds say it whatever the language of the title; the title covers servers that use neither. */
const GENERATE_KIND = /^source\.(addTest$|generate(\.|$))/;

/** Non-generate `source.*` actions (imports, fix-all) must not match via title fallback. */
const NON_GENERATE_SOURCE_KIND = /^source\.(addMissingImports|organizeImports|removeUnusedImports|fixAll)(\.|$)/;

/** java-analyzer localizes the title and uses both quickfix and source.generate for this assist. */
export function hasImplementMethodsId(action: CodeAction): boolean {
  const data: unknown = action.data;
  return typeof data === "object" && data !== null && "id" in data && data.id === "implement_methods";
}

/** Query all actions: gopls offers source.addTest without advertising that kind. */
export function isGenerateAction(action: CodeAction): boolean {
  const kind = action.kind ?? "";
  if (GENERATE_KIND.test(kind) || hasImplementMethodsId(action)) return true;
  if (NON_GENERATE_SOURCE_KIND.test(kind)) return false;
  return GENERATE_TITLE.test(action.title);
}

export function generateActionIcon(action: CodeAction): string {
  const { kind, title } = action;
  if (hasImplementMethodsId(action)) return "gutter-implemented";
  if (kind === "source.addTest" || /\btests?\b/i.test(title)) return "jvm-test";
  if (/\bconstructors?\b/i.test(title)) return "symbol-constructor";
  if (/\b(getters?|setters?|accessors?)\b/i.test(title)) return "field";
  if (/^override\b/i.test(title)) return "gutter-overridden";
  if (/^implement\b/i.test(title)) return "gutter-implemented";
  return "method";
}
