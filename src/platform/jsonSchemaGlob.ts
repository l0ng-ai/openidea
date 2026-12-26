/** Project-relative glob matching for JSON Schema mappings, shared by the settings and YAML analysis. */

export interface JsonSchemaGlobMapping {
  schema?: string;
  files?: readonly string[];
}

/** The pattern that names just this file. The servers can't escape glob characters, but `?` matches each. */
export function filePattern(relative: string): string {
  return relative.replace(/[*?[\]{}()^|]|^!/g, "?");
}

/** A mapping's entry the way the backend reads it, without what doesn't change its meaning. */
export function jsonSchemaMappingEntry(pattern: string): string {
  const [, not, path] = /^(!?)\s*(?:\.\/)*\/?(.*)$/s.exec(pattern.trim().replaceAll("\\", "/"))!;
  return not! + path!;
}

/** Whether a mapping's `glob` takes the project-relative `path`, by the rules both servers share. */
export function jsonSchemaGlobMatches(glob: string, path: string): boolean {
  let braces = 0;
  const source = glob.replace(/\*\*\/|\*\*|\[!|[^\w/]/g, (token) => {
    switch (token) {
      case "**/":
        return "(?:.*/)?";
      case "**":
        return ".*";
      case "*":
        return "[^/]*";
      case "?":
        return "[^/]";
      case "[!":
        return "[^";
      case "{":
        braces++;
        return "(?:";
      case "}":
        return braces-- > 0 ? ")" : "\\}";
      case ",":
        return braces > 0 ? "|" : ",";
      default:
        return /[.+^$()|\\]/.test(token) ? `\\${token}` : token;
    }
  });
  try {
    return new RegExp(`^${source}$`).test(path);
  } catch {
    return false;
  }
}

/** The schema file's project-relative path when it lies inside `root`, or null. */
function schemaRelative(schema: string, root: string | undefined): string | null {
  const path = schema.trim().replaceAll("\\", "/");
  if (/^(?:\/|[a-z]:)/i.test(path)) {
    if (!root) return null;
    const base = root.replaceAll("\\", "/").replace(/\/+$/, "");
    return path.startsWith(`${base}/`) ? path.slice(base.length + 1) : null;
  }
  return path.replace(/^(?:\.\/)+/, "");
}

/** Whether a mapping covers the project-relative file `relative`. A schema file is not checked against itself. */
function mappingCovers(mapping: JsonSchemaGlobMapping, relative: string, root: string | undefined): boolean {
  const schema = mapping.schema?.trim() ?? "";
  if (!schema) return false;
  const entries = (mapping.files ?? []).map(jsonSchemaMappingEntry);
  if (!entries.some((entry) => !entry.startsWith("!") && jsonSchemaGlobMatches(entry, relative))) return false;
  if (entries.some((entry) => entry.startsWith("!") && jsonSchemaGlobMatches(entry.slice(1), relative))) return false;
  if (!schema.includes("://") && schemaRelative(schema, root) === relative) return false;
  return true;
}

/** Whether any mapping of the project's JSON Schema settings covers `relative`. */
export function jsonSchemaMappingsCover(
  mappings: readonly JsonSchemaGlobMapping[],
  relative: string,
  root?: string,
): boolean {
  return mappings.some((mapping) => mappingCovers(mapping, relative, root));
}
