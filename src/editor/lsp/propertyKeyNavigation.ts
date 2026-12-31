/**
 * Go to Declaration on a property key in a Java / Kotlin string literal, which the language
 * server leaves unresolved: IntelliJ IDEA resolves a literal that names a key of the project's
 * `.properties` files (`getProperty("app.mail.host")`), and a Spring `${key}` placeholder
 * (`@Value`, `@Scheduled(fixedDelayString = …)`) to its key in `application.properties` or
 * `.yml`.
 */
import { call, commands, nextRequestId, type FileMatches, type SearchQuery } from "@/platform/ipc";
import { streamSearch } from "@/platform/textSearch";
import type { DeclarationTarget } from "./syntaxFallback";

export interface PropertyKeyRef {
  key: string;
  /** Inside `${…}`: a Spring placeholder, also defined in YAML. */
  placeholder: boolean;
}

const KEY = /^[\w-]+(?:\[\d+\])?(?:\.[\w-]+(?:\[\d+\])?)*$/;

/** The property key the string literal at `col` of `line` names, or null. */
export function propertyKeyAt(line: string, col: number): PropertyKeyRef | null {
  let start = -1;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && start >= 0) {
      i++;
      continue;
    }
    if (c !== '"') continue;
    if (start < 0) {
      start = i;
      continue;
    }
    if (col > start && col <= i) return keyInLiteral(line.slice(start + 1, i), col - start - 1);
    start = -1;
  }
  return null;
}

function keyInLiteral(text: string, col: number): PropertyKeyRef | null {
  // Braces nest (`${a:${b:1}}`), so the first pair to close around `col` is the innermost placeholder.
  const open: { from: number; colon: number; placeholder: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const top = open.at(-1);
    if (text[i] === "{") open.push({ from: i + 1, colon: -1, placeholder: text[i - 1] === "$" });
    else if (text[i] === ":" && top && top.colon < 0) top.colon = i;
    else if (text[i] === "}" && open.pop()?.placeholder && col >= top!.from - 2 && col <= i) {
      const end = top!.colon < 0 ? i : top!.colon;
      const key = text.slice(top!.from, end).trim();
      return col <= end && KEY.test(key) ? { key, placeholder: true } : null;
    }
  }
  return KEY.test(text) ? { key: text, placeholder: false } : null;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The dotted key path of the YAML mapping key on `line`, from the keys above it with less indent. */
export function yamlKeyPath(lines: readonly string[], line: number): string | null {
  const own = /^(\s*)([^\s#:][^:#]*?)\s*:(?:\s|$)/.exec(lines[line] ?? "");
  if (!own) return null;
  const path = [unquote(own[2]!)];
  let indent = own[1]!.length;
  for (let i = line - 1; i >= 0 && indent > 0; i--) {
    const m = /^(\s*)([^\s#:-][^:#]*?)\s*:(?:\s|$)/.exec(lines[i]!);
    if (!m || m[1]!.length >= indent) continue;
    path.unshift(unquote(m[2]!));
    indent = m[1]!.length;
  }
  return path.join(".");
}

const unquote = (s: string) => s.replace(/^(['"])(.*)\1$/, "$2");

function search(query: SearchQuery): Promise<FileMatches[]> {
  const files: FileMatches[] = [];
  return streamSearch(nextRequestId(), query, (f) => files.push(f)).then(
    () => files,
    () => files,
  );
}

const query = (pattern: string, include: string[]): SearchQuery => ({
  pattern,
  isRegex: true,
  caseSensitive: true,
  wholeWord: false,
  include,
  exclude: [],
  scope: { kind: "project" },
  maxMatches: 200,
  skipLargeFiles: true,
});

const target = (path: string, line: number, from: number, to: number, key: string): DeclarationTarget => ({
  path,
  range: { start: { line, col: from }, end: { line, col: to } },
  name: key,
});

/** Where `ref`'s key is defined: `.properties` files, and for a placeholder YAML too. */
export async function propertyKeyTargets(ref: PropertyKeyRef): Promise<DeclarationTarget[]> {
  const out: DeclarationTarget[] = [];
  for (const file of await search(query(`^\\s*${escape(ref.key)}\\s*[=:\\s]`, ["*.properties"]))) {
    for (const m of file.matches) {
      const at = m.textOffset + m.text.indexOf(ref.key);
      out.push(target(file.path, m.line, at, at + ref.key.length, ref.key));
    }
  }
  if (!ref.placeholder) return out;
  const last = ref.key.split(".").at(-1)!;
  // Nested (`delay:` under `init:`) or flat (`rc.group.init.delay:`) keys.
  const yaml = await search(query(`^\\s*['"]?(?:[\\w.-]+\\.)?${escape(last)}['"]?\\s*:(\\s|$)`, ["*.yml", "*.yaml"]));
  for (const file of yaml) {
    // oxlint-disable-next-line no-await-in-loop -- a handful of config files
    const text = await call(commands.fsReadText(file.path)).catch(() => null);
    if (text === null) continue;
    const lines = text.split(/\r?\n/);
    for (const m of file.matches) {
      if (yamlKeyPath(lines, m.line) !== ref.key) continue;
      const at = (lines[m.line] ?? "").search(/\S/);
      const end = (lines[m.line] ?? "").indexOf(":", at);
      out.push(target(file.path, m.line, at, end, ref.key));
    }
  }
  return out;
}
