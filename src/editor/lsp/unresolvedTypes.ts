import type { Diagnostic } from "@/bindings";

export const unresolvedTypeClass = "cm-lsp-unresolved-type";

/** Only a resolution diagnostic can grey a type. Semantic tokens may be absent while indexing. */
export function javaUnresolvedTypeClass(d: Diagnostic): string | null {
  const server = d.server ?? d.source;
  if (server === "java-analyzer") return d.code === "unresolved-type" ? unresolvedTypeClass : null;
  if (server && server !== "jdtls" && server !== "Java") return null;

  // JDT's IProblem.UnresolvedType is locale-independent. Only use its English wording
  // for diagnostics without a code and with a known Java producer.
  if (d.code === "16777218") return unresolvedTypeClass;
  return server && !d.code && /cannot be resolved to a type\b/i.test(d.message) ? unresolvedTypeClass : null;
}
