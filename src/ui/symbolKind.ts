const KOTLIN_FILE = /\.kts?$/i;
const KOTLIN_TYPES: ReadonlySet<string> = new Set(["class", "interface", "enum"]);
const KOTLIN_FLAVORS = { object: "kotlin-object", annotation: "kotlin-annotation", abstract: "kotlin-class-abstract" };

/**
 * Backend (LSP) symbol kinds → `SymbolBadge` kinds, so every kind gets an IDEA node icon.
 * With the declaring file's `path`, types of a Kotlin file get the Kotlin icons, and with the
 * outline's `flavor` its objects, annotation classes and abstract classes their own.
 */
export function badgeKind(kind: string, path?: string | null, flavor?: keyof typeof KOTLIN_FLAVORS | null): string {
  const badge = baseBadgeKind(kind);
  if (!path || !KOTLIN_FILE.test(path)) return badge;
  if (badge === "class" && flavor) return KOTLIN_FLAVORS[flavor];
  return KOTLIN_TYPES.has(badge) ? `kotlin-${badge}` : badge;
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
