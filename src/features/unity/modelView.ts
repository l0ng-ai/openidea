import { tx } from "@/platform/i18n";
import type { UnityAssemblyReference, UnityDiagnostic, UnityPackageSource } from "@/platform/ipc";

/** Human-readable label for a diagnostic from the read-only Unity project model. */
export function diagnosticText(diagnostic: UnityDiagnostic): string {
  switch (diagnostic.kind) {
    case "missingMeta":
      return tx`Missing .meta file: ${diagnostic.path}`;
    case "invalidMeta":
      return tx`Invalid .meta file ${diagnostic.path}: ${tx(diagnostic.message)}`;
    case "invalidDefinition":
      return tx`Invalid assembly definition ${diagnostic.path}: ${tx(diagnostic.message)}`;
    case "unresolvedReference":
      return tx`Unresolved reference "${diagnostic.reference}" in ${diagnostic.path}`;
    case "duplicateAssemblyName":
      return tx`Duplicate assembly name "${diagnostic.name}": ${diagnostic.paths.join(", ")}`;
  }
}

/** What a reference points at, including the resolved GUID when its `.meta` has one. */
export function referenceTarget(reference: UnityAssemblyReference): string {
  if (!reference.resolved) return tx("Unresolved");
  const parts: string[] = [];
  if (reference.assembly) parts.push(reference.assembly);
  if (reference.path) parts.push(reference.path);
  if (reference.guid) parts.push(`GUID:${reference.guid}`);
  return parts.join(" · ") || tx("Resolved");
}

/** Platform constraints written in an `.asmdef`. */
export function platformsText(include: readonly string[], exclude: readonly string[]): string {
  if (!include.length && !exclude.length) return tx("All platforms");
  const parts: string[] = [];
  if (include.length) parts.push(tx`Include: ${include.join(", ")}`);
  if (exclude.length) parts.push(tx`Exclude: ${exclude.join(", ")}`);
  return parts.join("; ");
}

export function packageSourceLabel(source: UnityPackageSource | null): string {
  if (source === "lockfile") return "Packages/packages-lock.json";
  if (source === "manifest") return "Packages/manifest.json";
  return tx("None");
}
