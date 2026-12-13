/**
 * Java type references a server reports as unresolved (a missing import) are
 * shown muted grey until they resolve, the way IDEA de-emphasises a reference
 * that points nowhere. The class rides the diagnostic's own lint mark: the
 * server's resolution result decides, so a missing semantic token, or a server
 * still starting or indexing (it publishes no diagnostics yet), greys nothing.
 */
import type { Diagnostic } from "@/bindings";

export const unresolvedTypeClass = "cm-lsp-unresolved-type";

/** jdtls's problem id for an unresolved type ("X cannot be resolved to a type"), locale-proof. */
const UNRESOLVED_TYPE_CODE = "16777218";
/** Its English wording ("… to a variable" is a name, not a type). */
const UNRESOLVED_TYPE_MESSAGE = /cannot be resolved to a type/i;
/** The Java server's own name in events, and the source jdtls stamps its diagnostics with. */
const JAVA_SERVER = new Set(["jdtls", "Java"]);

/**
 * The grey class for a Java diagnostic of an unresolved type, or null when it stays as it is.
 * jdtls's problem id decides when the diagnostic carries one (a translated or reworded
 * problem still greys); the English wording greys the rest only for the Java server
 * itself, so another server's same wording greys nothing.
 */
export function javaUnresolvedTypeClass(d: Diagnostic): string | null {
  if (d.code === UNRESOLVED_TYPE_CODE) return unresolvedTypeClass;
  return JAVA_SERVER.has(d.server ?? d.source ?? "") && UNRESOLVED_TYPE_MESSAGE.test(d.message)
    ? unresolvedTypeClass
    : null;
}
