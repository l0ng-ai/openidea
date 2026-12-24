/** The JSON Schema status widget's model: which mapping covers a file, and the mappings after a choice. */
import type { JsonSchemaMappingValid as JsonSchemaMapping } from "../model/schema";

/** `text` without its percent-encoding, or as it is when that is malformed. */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * One spelling for a mapping's schema (a URL or a path relative to `root`) and for the URL a
 * language server reports for it: the servers encode file URLs differently.
 */
export function schemaKey(schema: string, root: string): string {
  let path = schema.trim().replaceAll("\\", "/");
  if (/^file:\/\//i.test(path)) {
    path = decoded(path.slice("file://".length)).replace(/^\/(?=[a-z]:)/i, "");
    // `file://server/share` is `\\server\share`.
    if (!/^(?:\/|[a-z]:)/i.test(path)) path = `//${path}`;
  } else if (path.includes("://")) {
    const url = URL.canParse(path) ? new URL(path).href : path;
    return decoded(url)
      .replace(/#$/, "")
      .replace(/^http:(?=\/\/json-schema\.org\/)/, "https:");
  } else if (!/^(?:\/|[a-z]:)/i.test(path)) {
    path = `${root.replaceAll("\\", "/")}/${path.replace(/^(?:\.\/)+/, "")}`;
  }
  return path.replace(/^[a-z]:/i, (drive) => drive.toLowerCase());
}

/** Whether the JSON server made `schema`'s address up: the built-in schema has none (Unity's `.asmdef`). */
export const isUnnamedSchema = (schema: string) => schema.startsWith("vscode://schemas/custom/");

/** A schema's short name: `github-workflow` for `https://www.schemastore.org/github-workflow.json`. */
export function schemaLabel(schema: string): string {
  const [, host = "", path = ""] = /^[a-z]+:\/\/([^/]*)(.*)$/i.exec(schema) ?? ["", "", schema];
  const name = decoded(path.replace(/[?#].*$/, ""))
    .replaceAll("\\", "/")
    .split("/")
    .at(-1)!
    .replace(/(?:[.-]schema)?\.json$/i, "");
  // `https://turbo.build/schema.json` says nothing without its host.
  if (host && (!name || name === "schema")) return host;
  return name || schema;
}

/** The pattern that names just this file. The servers can't escape glob characters, but `?` matches each. */
export function filePattern(relative: string): string {
  return relative.replace(/[*?[\]{}()^|]|^!/g, "?");
}

/** A mapping's entry the way the backend reads it, without what doesn't change its meaning. */
const entryOf = (pattern: string) => {
  const [, not, path] = /^(!?)\s*(?:\.\/)*\/?(.*)$/s.exec(pattern.trim().replaceAll("\\", "/"))!;
  return not! + path!;
};
const names = (mapping: JsonSchemaMapping, entry: string) => mapping.files.some((f) => entryOf(f) === entry);
const without = (files: string[], ...entries: string[]) => files.filter((f) => !entries.includes(entryOf(f)));
const hasGlob = (mapping: JsonSchemaMapping) =>
  mapping.files.some((f) => !f.trim().startsWith("!") && /[*?[{(]/.test(f));

/** Whether a mapping's `glob` takes the project-relative `path`, by the rules both servers share. */
function globMatches(glob: string, path: string): boolean {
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

/** Whether a glob exclusion of the mapping covers the file: it wins over an entry for the file itself. */
export function excludesByGlob(mapping: JsonSchemaMapping, pattern: string): boolean {
  return mapping.files
    .map(entryOf)
    .some((e) => e.startsWith("!") && e !== `!${pattern}` && globMatches(e.slice(1), pattern));
}

/** The mappings behind the `reported` schemas of the file `pattern` names. */
export function mappingsInEffect(
  mappings: readonly JsonSchemaMapping[],
  reported: readonly string[],
  pattern: string,
  root: string,
): JsonSchemaMapping[] {
  const keys = new Set(reported.map((url) => schemaKey(url, root)));
  return mappings.filter(
    (m) =>
      !!m.schema.trim() &&
      keys.has(schemaKey(m.schema, root)) &&
      !names(m, `!${pattern}`) &&
      (names(m, pattern) || hasGlob(m)),
  );
}

/** Whether a mapping names the file itself, rather than taking it with a glob. */
export function isAssigned(mappings: readonly JsonSchemaMapping[], pattern: string): boolean {
  return mappings.some((m) => names(m, pattern) || names(m, `!${pattern}`));
}

/** `mappings` with no entry for the file itself: globs and the built-in schemas decide. */
export function unassigned(mappings: readonly JsonSchemaMapping[], pattern: string): JsonSchemaMapping[] {
  return mappings.map((m) => ({ ...m, files: without(m.files, pattern, `!${pattern}`) }));
}

/**
 * `mappings` with the file under `schema` alone; a schema without a mapping gets one. The servers
 * check a file against every mapping that matches it, so those taking it with a glob leave it out:
 * the ones `inEffect`, and by their patterns while the server has not loaded its schemas.
 */
export function assigned(
  mappings: readonly JsonSchemaMapping[],
  schema: string,
  pattern: string,
  inEffect: readonly JsonSchemaMapping[],
  root: string,
): JsonSchemaMapping[] {
  const key = schemaKey(schema, root);
  const target = mappings.findIndex((m) => !!m.schema.trim() && schemaKey(m.schema, root) === key);
  const next = mappings.map((m, i) => {
    if (i === target) return { ...m, files: [...without(m.files, pattern, `!${pattern}`), pattern] };
    // Mappings of one schema share their patterns in the YAML server: an exclusion would win.
    if (schemaKey(m.schema, root) === key) return { ...m, files: without(m.files, pattern, `!${pattern}`) };
    const files = without(m.files, pattern);
    const taken = inEffect.includes(m) || files.some((f) => globMatches(entryOf(f), pattern));
    if (taken && hasGlob({ ...m, files }) && !names(m, `!${pattern}`)) files.push(`!${pattern}`);
    return { ...m, files };
  });
  if (target >= 0) return next;
  const base = schemaLabel(schema);
  let name = base;
  for (let n = 2; mappings.some((m) => m.name === name); n++) name = `${base} ${n}`;
  return [...next, { name, schema, files: [pattern] }];
}

/** The schema the file names itself, or null; the servers then ignore the mappings. */
export function ownSchema(language: string, text: string): string | null {
  if (language === "yaml") {
    // A comment above the content, or a `$schema` key.
    const header = /^(?:[^\S\n]*(?:#.*)?\n|%.*\n|---.*\n)*(?:#.*)?/.exec(text)![0];
    const [, modeline] =
      /^#[^\S\n]+(?=yaml-language-server\s*:|\$schema:).*?\$schema(?:=|:[^\S\n]*)(\S+)/m.exec(header) ?? [];
    return modeline ?? /^(["']?)\$schema\1[^\S\n]*:[^\S\n]+(\S.*)$/m.exec(text)?.[2] ?? null;
  }
  let depth = 0;
  for (const m of text.matchAll(/"(?:[^"\\\n]|\\.)*"|\/\/.*|\/\*[^]*?\*\/|[{}[\]]/g)) {
    const token = m[0];
    if (token === "{" || token === "[") depth++;
    else if (token === "}" || token === "]") depth--;
    else if (depth === 1 && token === '"$schema"') {
      const value = /^\s*:\s*("(?:[^"\\\n]|\\.)*")/.exec(text.slice(m.index + token.length, m.index + 2000));
      if (value) return value[1]!;
    }
  }
  return null;
}
