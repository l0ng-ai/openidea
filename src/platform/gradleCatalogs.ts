/** Settings parsing and version catalog file discovery shared by Gradle tooling. */
import { call, commands } from "@/platform/ipc";
import { ipcPath, isAbsolutePath, isSameOrInside, onOtherShare } from "@/platform/paths";
import { basename, dirname } from "@/platform/project";

export type DeclaredCatalog = { name: string; file: string } | { name: string; artifact: string };

// Keep strings out of the block and declaration scanners. A quoted index refers to
// the literal's contents, even when the contents include braces or comment markers.
function scanSettings(settings: string) {
  const literals: string[] = [];
  const tokens =
    /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?/g;
  const code = settings.replace(tokens, (token) => {
    if (token[0] === "/") return " ";
    const width = token.startsWith('"""') || token.startsWith("'''") ? 3 : 1;
    if (token.length < 2 * width || !token.endsWith(token.slice(0, width))) return " ";
    const value = token.slice(width, -width);
    literals.push(width === 3 ? value : value.replace(/\\(["'\\])/g, "$1"));
    return '"' + (literals.length - 1) + '"';
  });
  return { code, literals };
}

export type Settings = ReturnType<typeof scanSettings>;

/** The text between the brace at `open` and the one closing it (or the end). */
function block(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

/** Ways to say "a file below the settings folder" around a literal path. */
const SETTINGS_PATH: ReadonlySet<string> = new Set([
  "file",
  "files",
  "File",
  "new",
  "layout",
  "rootDirectory",
  "settingsDirectory",
  "rootDir",
  "settingsDir",
  "rootProject",
  "projectDir",
  "resolve",
]);

function literalPath(head: string, literal: string): string | null {
  if (!(head.match(/\w+/g) ?? []).every((w) => SETTINGS_PATH.has(w))) return null;
  const file = literal.replace(
    /^\$(?:\{(rootDir|settingsDir|rootProject\.projectDir)\}|rootDir|settingsDir|rootProject\.projectDir)\//,
    "",
  );
  return file && !file.includes("$") ? file : null;
}

/** `create("tools") {`, `create("tools", {`, Groovy's `create "tools", {` and `create("tools").from(`. */
const CATALOG_CALL = String.raw`(?:create|register|maybeCreate|named|getByName)\s*(?:\(\s*"(\d+)"\s*(?:\)\s*(?:\{|\.\s*from\s*\()|,\s*\{)|"(\d+)"\s*,\s*\{)`;
/** Kotlin's `val tools by creating {`, up to the container the delegate may be called on. */
const CATALOG_PROPERTY = String.raw`\bval\s+(\w+)\s*(?::\s*[\w.]+(?:<[\w.]+>)?\s*)?\bby\s+`;
const CATALOG_DELEGATE = String.raw`(?:creating|registering|getting|existing)\s*\{`;

/** Keep computed imports separate so only an explicit declaration can use the filename convention. */
export function catalogDeclarations({ code, literals }: Settings) {
  const declared: DeclaredCatalog[] = [];
  const computed = new Set<string>();
  const add = (name: string | undefined, body: string) => {
    if (!name || !/^\w+$/.test(name) || !/\bfrom\b/.test(body)) return;
    const source = /\bfrom\b([^"{};]*)"(\d+)"(?!\s*[+,])/.exec(body);
    if (source) {
      const head = source[1]!.trim().replace(/^\(\s*/, "");
      const literal = literals[Number(source[2])]!;
      if (!head && /^[^:$]+:[^:$]+:[^:$]+$/.test(literal)) {
        declared.push({ name, artifact: literal });
        return;
      }
      const file = head && literalPath(head, literal);
      if (file) {
        declared.push({ name, file });
        return;
      }
    }
    computed.add(name);
  };

  /** Adds the catalog whose block, or `from(` argument, opens where `match` ends; returns where to read on. */
  const addMatch = (text: string, match: RegExpExecArray): number => {
    const end = match.index + match[0].length;
    const [, property, literal, commandLiteral, groovyName] = match;
    const name = property ?? groovyName ?? literals[Number(literal ?? commandLiteral)];
    if (text[end - 1] === "(") {
      add(name, "from(" + text.slice(end).match(/^[^{};]*/)![0]);
      return end;
    }
    const body = block(text, end - 1);
    add(name, body);
    return end + body.length;
  };

  const direct = new RegExp(
    String.raw`${CATALOG_PROPERTY}versionCatalogs\s*\.\s*${CATALOG_DELEGATE}|\bversionCatalogs\s*(?:\.\s*${CATALOG_CALL}|\{)`,
    "g",
  );
  for (const outer of code.matchAll(direct)) {
    if (!/^versionCatalogs\s*\{$/.test(outer[0])) {
      addMatch(code, outer);
      continue;
    }
    const catalogs = block(code, outer.index + outer[0].length - 1);
    // The last alternative is Groovy's `tools {`.
    const child = new RegExp(
      String.raw`${CATALOG_PROPERTY}(?:versionCatalogs\s*\.\s*)?${CATALOG_DELEGATE}|\b${CATALOG_CALL}|\b(\w+)\s*\{`,
      "g",
    );
    for (let m = child.exec(catalogs); m; m = child.exec(catalogs)) child.lastIndex = addMatch(catalogs, m);
  }
  const rename = /\bdefaultLibrariesExtensionName\s*(?:=|\.set\s*\()\s*"(\d+)"/.exec(code);
  const defaultName = rename && literals[Number(rename[1])];
  return { declared, computed, defaultName: defaultName && /^\w+$/.test(defaultName) ? defaultName : "libs" };
}

export function declaredCatalogs(settings: string): DeclaredCatalog[] {
  return catalogDeclarations(scanSettings(settings)).declared;
}

export function defaultCatalogName(settings: string): string {
  return catalogDeclarations(scanSettings(settings)).defaultName;
}

export const CATALOG_SUFFIX = ".versions.toml";
export const readText = (path: string) => call(commands.fsReadText(path)).catch(() => null);

/** `rel` from `dir`, without `.` and `..` segments: the path an open document is known by. */
export function join(dir: string, rel: string): string {
  if (isAbsolutePath(rel)) return ipcPath(rel);
  let at = dir;
  for (const part of rel.split("/")) {
    if (part === "..") at = dirname(at);
    else if (part && part !== ".") at = at.endsWith("/") ? `${at}${part}` : `${at}/${part}`;
  }
  return at;
}

const readSettings = async (dir: string) =>
  (await readText(join(dir, "settings.gradle.kts"))) ?? readText(join(dir, "settings.gradle"));

/** Static external project directories belong to this build, unlike included builds. */
function mapsSubproject({ code, literals }: Settings, root: string, script: string): boolean {
  for (const flat of code.matchAll(/\bincludeFlat\b\s*(?:\(\s*)?("\d+"(?:\s*,\s*"\d+")*)/g)) {
    for (const arg of flat[1]!.matchAll(/"(\d+)"/g)) {
      const name = literals[Number(arg[1])]!;
      if (/^[\w.-]+$/.test(name) && isSameOrInside(script, join(dirname(root), name))) return true;
    }
  }
  for (const m of code.matchAll(/\bproject\s*\(\s*"\d+"\s*\)\s*\.\s*projectDir\s*=\s*([^"{};]+)"(\d+)"(?!\s*\+)/g)) {
    const dir = literalPath(m[1]!, literals[Number(m[2])]!);
    if (dir && isSameOrInside(script, join(root, dir))) return true;
  }
  return false;
}

export interface GradleBuild {
  dir: string;
  settings: Settings;
}

/** Whether the build in `dir` is part of `outer`: its `buildSrc`, or one its settings include by a literal path. */
export function includesBuild(outer: GradleBuild, dir: string): boolean {
  if (join(outer.dir, "buildSrc") === dir) return true;
  const { code, literals } = outer.settings;
  return [...code.matchAll(/\bincludeBuild\b((?:(?!\bincludeBuild\b)[^"{};])*)"(\d+)"(?!\s*\+)/g)].some((m) => {
    const path = literalPath(m[1]!, literals[Number(m[2])]!);
    return path !== null && join(outer.dir, path) === dir;
  });
}

export async function enclosingBuild(script: string, root: string): Promise<GradleBuild> {
  let dir = dirname(script);
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- search nearest settings first
    const settings = await readSettings(dir);
    if (settings !== null) return { dir, settings: scanSettings(settings) };
    if (dir === root || basename(dir) === "buildSrc") return { dir, settings: scanSettings("") };
    const parent = dirname(dir);
    if (parent.length >= dir.length) break;
    dir = parent;
  }
  const settings = scanSettings((await readSettings(root)) ?? "");
  const declaresCatalog = catalogFiles(settings, root).some((file) => ipcPath(file) === ipcPath(script));
  return mapsSubproject(settings, root, script) || declaresCatalog
    ? { dir: root, settings }
    : { dir: dirname(script), settings: scanSettings("") };
}

/** Settings catalog declarations plus the default and computed files Gradle reads by convention. */
export function catalogDeclarationsForBuild(settings: Settings): DeclaredCatalog[] {
  const { declared, computed, defaultName } = catalogDeclarations(settings);
  const add = (name: string, file: string) => {
    if (!declared.some((entry) => entry.name === name)) declared.push({ name, file });
  };
  add(defaultName, "gradle/libs.versions.toml");
  for (const name of computed) add(name, "gradle/" + name + CATALOG_SUFFIX);
  return declared;
}

/** Local catalog files declared by this build's settings (default, computed and explicit paths). */
export function catalogFiles(settings: Settings, dir: string): string[] {
  return catalogDeclarationsForBuild(settings).flatMap((entry) => {
    if (!("file" in entry)) return [];
    const file = join(dir, entry.file);
    return onOtherShare(file, dir) ? [] : [file];
  });
}

/** Whether path is a local catalog file this project's settings declare, whatever its file name. */
export async function isDeclaredCatalogFile(path: string, root: string): Promise<boolean> {
  const target = ipcPath(path);
  const { dir, settings } = await enclosingBuild(path, root);
  if (catalogFiles(settings, dir).some((file) => ipcPath(file) === target)) return true;
  const rootSettings = await readSettings(root);
  return (
    rootSettings !== null && catalogFiles(scanSettings(rootSettings), root).some((file) => ipcPath(file) === target)
  );
}

/** Also true when a build further out imports the file, say from its `buildSrc` or a build it includes. */
export async function isImportedCatalogFile(path: string, root: string): Promise<boolean> {
  if (await isDeclaredCatalogFile(path, root)) return true;
  const target = ipcPath(path);
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    // oxlint-disable-next-line no-await-in-loop -- the nearest build first
    const text = await readSettings(dir);
    if (text !== null && catalogFiles(scanSettings(text), dir).some((file) => ipcPath(file) === target)) return true;
    if (dir === root || dirname(dir).length >= dir.length) return false;
  }
}
