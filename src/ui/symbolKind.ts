const KOTLIN_FILE = /\.kts?$/i;
const KOTLIN_TYPES: ReadonlySet<string> = new Set(["class", "interface", "enum"]);

/**
 * Backend (LSP) symbol kinds → `SymbolBadge` kinds, so every kind gets an IDEA node icon.
 * With the declaring file's `path`, types of a Kotlin file get the Kotlin icons.
 */
export function badgeKind(kind: string, path?: string | null): string {
  const badge = baseBadgeKind(kind);
  return path && KOTLIN_TYPES.has(badge) && KOTLIN_FILE.test(path) ? `kotlin-${badge}` : badge;
}

function baseBadgeKind(kind: string): string {
  switch (kind) {
    case "typeAlias":
    case "typeParameter":
      return "type";
    case "enumMember":
      return "constant";
    case "macro":
    case "operator":
      return "function";
    case "event":
    case "key":
      return "property";
    case "unknown":
      return "text";
    default:
      return kind;
  }
}
