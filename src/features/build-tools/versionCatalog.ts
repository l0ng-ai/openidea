/**
 * Gradle version catalogs (`gradle/libs.versions.toml`, catalogs declared in settings): in a build
 * script, Go to Declaration on `libs.spring.boot.starter` opens that alias in the TOML file and hover
 * shows its coordinates, version and declaration; in a catalog, `version.ref = "x"` and bundle members
 * go to their entries. Lookups by name in convention plugins (`libs.findLibrary("x")`) work like
 * accessors. Read from the files themselves (no Gradle run) once a build script is open, and re-read
 * when a catalog or settings file changes on disk or in an editor.
 */
import { EditorState, type Extension, type Text } from "@codemirror/state";
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import {
  CONTRIBUTED_DEFINITION,
  CONTRIBUTED_HOVER,
  onEditorEvent,
  type ContributedDefinition,
  type ContributedHover,
  type EditorDocContext,
} from "@/editor/api";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import {
  catalogDeclarationsForBuild,
  enclosingBuild,
  includesBuild,
  join,
  readText,
  type GradleBuild,
} from "@/platform/gradleCatalogs";
import { isGradleVersionCatalog } from "@/platform/buildFiles";
import { isSameOrInside, onOtherShare } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { editorService } from "@/workbench/contributions";
import { catalogLookupAt, hasCatalogLookups, type CatalogLookup } from "./catalogLookup";

export { declaredCatalogs, defaultCatalogName } from "@/platform/gradleCatalogs";

type Section = "versions" | "libraries" | "bundles" | "plugins";

type Value =
  | { kind: "scalar"; text: string; from: number; to: number }
  | { kind: "array"; items: Value[] }
  | { kind: "table"; fields: Map<string, Value> };

export interface CatalogEntry {
  section: Section;
  alias: string;
  /** 0-based line and UTF-16 column of the alias. */
  line: number;
  col: number;
  endCol: number;
  /** The declaration as written. */
  source: string;
  /** Null when the value can't be read (a syntax error). */
  value: Value | null;
}

/** A name in the catalog that stands for another entry; offsets include the quotes. */
export interface CatalogReference {
  section: Section;
  name: string;
  from: number;
  to: number;
}

export interface Catalog {
  /** Accessor name in build scripts (`libs`). */
  name: string;
  path: string;
  entries: CatalogEntry[];
  references: CatalogReference[];
  byAlias: Map<string, CatalogEntry>;
  /** False when a statement could not be read as an entry, so an alias may be missing. */
  complete: boolean;
}

const SECTIONS: ReadonlySet<string> = new Set(["versions", "libraries", "bundles", "plugins"]);
const MAX_DEPTH = 32;

interface KeyPart {
  text: string;
  width: number;
  from: number;
}

const ESCAPES: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };

/** Decode values separately from their source spans, which include escapes. */
function stringValue(raw: string, multiline = false): string {
  const value = multiline
    ? raw
        .slice(3, -3)
        .replace(/^\r?\n/, "")
        .replace(/\r\n/g, "\n")
    : raw.slice(1, -1);
  if (raw[0] === "'") return value;
  return value.replace(/\\(u[\da-fA-F]{4}|U[\da-fA-F]{8}|[ \t]*\n\s*|.)/g, (whole, escape: string) => {
    if (escape.includes("\n")) return "";
    if (escape.length === 1) return ESCAPES[escape] ?? whole;
    const code = Number.parseInt(escape.slice(1), 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/**
 * Entries of the catalog's four tables, with where they are declared. A statement that can't be
 * read is skipped to its next line, so an error (or a line being typed) leaves the others usable.
 */
export function parseCatalog(name: string, path: string, text: string): Catalog {
  const entries: CatalogEntry[] = [];
  const byAlias = new Map<string, CatalogEntry>();
  const lineStarts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  let pos = 0;
  let line = 0;

  const blank = (newlines: boolean) => {
    for (; pos < text.length; pos++) {
      const ch = text[pos]!;
      if (ch === "#") {
        while (pos + 1 < text.length && text[pos + 1] !== "\n") pos++;
      } else if (ch !== " " && ch !== "\t" && ch !== "\r" && !(newlines && ch === "\n")) return;
    }
  };
  const eat = (ch: string) => {
    blank(false);
    if (text[pos] !== ch) return false;
    pos++;
    return true;
  };
  const match = (re: RegExp) => {
    re.lastIndex = pos;
    const m = re.exec(text);
    if (m) pos += m[0].length;
    return m?.[0] ?? null;
  };
  const quoted = () => match(/"(?:[^"\\\n]|\\[^\n])*"|'[^'\n]*'/y);

  const readKey = (): KeyPart[] | null => {
    const parts: KeyPart[] = [];
    do {
      blank(false);
      const from = pos;
      const str = quoted();
      const part = str === null ? match(/[A-Za-z0-9_-]+/y) : stringValue(str);
      if (part === null) return null;
      parts.push({
        text: part,
        from: str === null ? from : from + 1,
        width: str === null ? part.length : str.length - 2,
      });
    } while (eat("."));
    return parts;
  };

  const readValue = (depth: number): Value | null => {
    blank(false);
    if (depth > MAX_DEPTH) return null;
    const from = pos;
    if (eat("[")) {
      const items: Value[] = [];
      for (;;) {
        blank(true);
        if (eat("]")) return { kind: "array", items };
        const item = readValue(depth + 1);
        if (!item) return null;
        items.push(item);
        blank(true);
        if (!eat(",") && text[pos] !== "]") return null;
      }
    }
    if (eat("{")) {
      const table: Value = { kind: "table", fields: new Map() };
      for (;;) {
        blank(true);
        if (eat("}")) return table;
        const key = readKey();
        if (!key || !eat("=")) return null;
        const value = readValue(depth + 1);
        if (!value) return null;
        assign(table, key, value);
        blank(true);
        if (!eat(",") && text[pos] !== "}") return null;
      }
    }
    const multiline = text.startsWith('"""', pos) || text.startsWith("'''", pos);
    const str = multiline ? match(/"""(?:[^"\\]|\\[\s\S]|"(?!""))*"{3,5}|'''[\s\S]*?'{3,5}/y) : quoted();
    const scalar = str === null ? match(/[^\s,\]}#"']+/y) : stringValue(str, multiline);
    return scalar === null ? null : { kind: "scalar", text: scalar, from, to: pos };
  };

  /** Records `key = value` (`value` undefined for a table header, null when unreadable). */
  const declare = (key: readonly KeyPart[], value: Value | null | undefined, source: string) => {
    const [section, alias, ...rest] = key;
    if (!alias || !SECTIONS.has(section!.text)) return;
    const id = aliasKey(section!.text, alias.text);
    let entry = byAlias.get(id);
    if (!entry) {
      while (lineStarts[line + 1] !== undefined && lineStarts[line + 1]! <= alias.from) line++;
      entry = {
        section: section!.text as Section,
        alias: alias.text,
        line,
        col: alias.from - lineStarts[line]!,
        endCol: alias.from - lineStarts[line]! + alias.width,
        source,
        value: rest.length || value === undefined ? { kind: "table", fields: new Map() } : value,
      };
      entries.push(entry);
      byAlias.set(id, entry);
    } else if (rest.length) entry.source += `\n${source}`;
    if (rest.length && value && entry.value?.kind === "table") assign(entry.value, rest, value);
  };

  let table: KeyPart[] = [];
  let complete = true;
  for (;;) {
    blank(true);
    if (pos >= text.length) break;
    const from = pos;
    let ok = false;
    if (eat("[")) {
      const key = readKey();
      ok = !!key && eat("]");
      // Keys after a header that can't be read belong to no known table.
      table = ok ? key! : [];
      complete &&= ok;
      if (ok) declare(table, undefined, text.slice(from, pos));
    } else {
      const key = readKey();
      if (key && eat("=")) {
        const value = readValue(0);
        ok = value !== null;
        const end = ok ? pos : lineEnd(text, from);
        // `versions = { … }`: a whole table as a value, which `declare` doesn't read.
        if (!table.length && key.length === 1 && SECTIONS.has(key[0]!.text)) complete = false;
        declare([...table, ...key], value, text.slice(from, end).trimEnd());
      } else complete = false;
    }
    pos = lineEnd(text, ok ? pos : from);
  }
  return { name, path, entries, byAlias, references: references(entries), complete };
}

function lineEnd(text: string, pos: number): number {
  const end = text.indexOf("\n", pos);
  return end < 0 ? text.length : end;
}

function assign(table: Value, key: readonly KeyPart[], value: Value): void {
  let at = table;
  key.forEach((part, i) => {
    if (at.kind !== "table") return;
    const existing = at.fields.get(part.text);
    if (i === key.length - 1) {
      if (!existing) at.fields.set(part.text, value);
      return;
    }
    const next: Value = existing ?? { kind: "table", fields: new Map() };
    at.fields.set(part.text, next);
    at = next;
  });
}

const field = (value: Value | null | undefined, key: string) =>
  value?.kind === "table" ? value.fields.get(key) : undefined;
const scalar = (value: Value | null | undefined) => (value?.kind === "scalar" ? value.text : undefined);

function references(entries: readonly CatalogEntry[]): CatalogReference[] {
  return entries.flatMap(({ section, value }) => {
    const members = section === "bundles" && value?.kind === "array" ? value.items : [];
    const ref = section === "bundles" ? undefined : field(field(value, "version"), "ref");
    return [...members, ...(ref ? [ref] : [])].flatMap((v) =>
      v.kind === "scalar"
        ? [{ section: ref ? ("versions" as const) : ("libraries" as const), name: v.text, from: v.from, to: v.to }]
        : [],
    );
  });
}

/**
 * The property name an accessor segment gets from its generated getter: `foo-Bar` → `getBar()` →
 * `bar`, `foo-BOM` → `getBOM()` → `bom` (Kotlin; Groovy also keeps `BOM`).
 */
const propertyName = (segment: string) => segment.replace(/^(?:[A-Z]+(?![a-z])|[A-Z])/, (s) => s.toLowerCase());

/** Gradle's accessor for an alias: `-`, `_` and `.` all separate segments. */
export function accessorSegments(alias: string): string[] {
  return alias.split(/[-_.]/).filter(Boolean).map(propertyName);
}

function findEntry(catalog: Catalog, section: Section, segments: readonly string[]): CatalogEntry | null {
  const want = segments.map(propertyName).join(".");
  return catalog.entries.find((e) => e.section === section && accessorSegments(e.alias).join(".") === want) ?? null;
}

/** TOML references use alias identity, without getter capitalization. */
function aliasKey(section: string, alias: string): string {
  return section + "." + alias.replace(/[-_]/g, ".");
}

/** The references of `catalog` no entry of it answers to. */
export function unresolvedReferences({ references, byAlias, complete }: Catalog): CatalogReference[] {
  return complete ? references.filter((r) => r.name && !byAlias.has(aliasKey(r.section, r.name))) : [];
}

/** What may follow an alias in a chain: members of the `Provider` an accessor returns. */
const PROVIDER_MEMBERS: ReadonlySet<string> = new Set([
  "asProvider",
  "filter",
  "flatMap",
  "get",
  "getOrElse",
  "getOrNull",
  "isPresent",
  "map",
  "orElse",
  "orNull",
  "present",
  "zip",
]);

/** The entry `segments` (after the catalog name) refer to, and how many of them name it. */
export function catalogEntry(
  catalog: Catalog,
  segments: readonly string[],
): { entry: CatalogEntry; length: number } | null {
  const first = segments[0];
  const section: Section = first === "versions" || first === "bundles" || first === "plugins" ? first : "libraries";
  const skip = section === "libraries" ? 0 : 1;
  for (let n = segments.length; n > skip; n--) {
    const entry = findEntry(catalog, section, segments.slice(skip, n));
    if (entry) return n === segments.length || PROVIDER_MEMBERS.has(segments[n]!) ? { entry, length: n } : null;
  }
  return null;
}

/** The dotted accessor chain around `pos` in `line`, e.g. `libs.spring.boot.starter`. */
export function chainAt(line: string, pos: number): { from: number; to: number; segments: string[] } | null {
  const word = /[A-Za-z0-9_]/;
  let from = pos;
  while (from > 0 && (word.test(line[from - 1]!) || (line[from - 1] === "." && word.test(line[from - 2] ?? ""))))
    from--;
  let to = pos;
  while (to < line.length && (word.test(line[to]!) || (line[to] === "." && word.test(line[to + 1] ?? "")))) to++;
  if (to <= from || !/^[A-Za-z_]/.test(line[from]!)) return null;
  const segments = line.slice(from, to).split(".");
  return segments.length > 1 ? { from, to, segments } : null;
}

interface BuildCatalogs {
  catalogs: Catalog[];
  /** False while a published catalog isn't downloaded yet. */
  complete: boolean;
  sources: Set<string>;
}

async function buildCatalogs({ dir, settings }: GradleBuild): Promise<BuildCatalogs> {
  const declared = catalogDeclarationsForBuild(settings);
  const sources = new Set<string>();
  const catalogs = await Promise.all(
    declared.map(async (d) => {
      const path =
        "file" in d
          ? join(dir, d.file)
          : await call(commands.gradlePublishedCatalog(d.artifact, dir)).catch(() => null);
      if (!path || onOtherShare(path, dir)) return null;
      sources.add(path);
      const text = await readText(path);
      return text === null ? null : parseCatalog(d.name, path, text);
    }),
  );
  const complete = declared.every((d, i) => "file" in d || catalogs[i] !== null);
  return { catalogs: catalogs.filter((c): c is Catalog => c !== null), complete, sources };
}

/** The catalogs a build script sees: those of the nearest enclosing build (its settings file). */
export async function readCatalogs(script: string, root: string): Promise<BuildCatalogs> {
  return buildCatalogs(await enclosingBuild(script, root));
}

/**
 * Adds the catalogs lookups by name are made in. A plugin's code sees those of the build it is applied
 * to: for sources, the build including theirs (`buildSrc`, `includeBuild`) if it has catalogs.
 */
async function readBuild(script: string, root: string): Promise<BuildCatalogs & { lookup: Catalog[] }> {
  const own = await enclosingBuild(script, root);
  const builds = [own];
  if (own.dir !== root && isSameOrInside(own.dir, root) && script.slice(own.dir.length).includes("/src/")) {
    const outer = await enclosingBuild(own.dir, root);
    if (includesBuild(outer, own.dir)) builds.unshift(outer);
  }
  const read = await Promise.all(builds.map(buildCatalogs));
  return {
    catalogs: read.at(-1)!.catalogs,
    complete: read.every((b) => b.complete),
    sources: new Set(read.flatMap((b) => [...b.sources])),
    lookup: read.find((b) => b.catalogs.length)?.catalogs ?? [],
  };
}

const loaded = new Map<string, Awaited<ReturnType<typeof readBuild>>>();
const pending = new Map<string, Promise<void>>();
let watching = false;
let reload: ReturnType<typeof setTimeout> | undefined;

function importedSource(path: string): boolean {
  for (const build of loaded.values()) if (build.sources.has(path)) return true;
  return false;
}

/** Re-read for the open scripts when a catalog or settings file changes, on disk or in an editor. */
function watch(): void {
  if (watching) return;
  watching = true;
  const isSource = (path: string) =>
    /(?:\.versions\.toml|[\\/]settings\.gradle(?:\.kts)?)$/.test(path) || importedSource(path);
  const refresh = () => {
    clearTimeout(reload);
    reload = setTimeout(() => {
      // docChanged follows backend acknowledgment of the edited document.
      const scripts = new Set([...loaded.keys(), ...pending.keys()]);
      pending.clear();
      scripts.forEach(load);
    }, 150);
  };
  onIdeEvent("fsChanged", (e) => {
    if ([...e.created, ...e.modified, ...e.removed].some(isSource)) refresh();
  });
  // A published catalog is looked up with the settings of the project holding the build.
  onIdeEvent("projectRootsChanged", refresh);
  onIdeEvent("settingsChanged", (e) => {
    if (e.key === "languages" || e.key.startsWith("languages.java.")) refresh();
  });
  onEditorEvent((e) => {
    if (e.type !== "docChanged" && e.type !== "docClosed") return;
    if (isSource(e.path)) refresh();
    if (e.type === "docClosed") {
      loaded.delete(e.path);
      pending.delete(e.path);
    }
  });
}

function load(script: string): void {
  const root = useProject.getState().project?.root;
  if (!root || pending.has(script)) return;
  watch();
  const p = readBuild(script, root).then((build) => {
    if (pending.get(script) !== p) return;
    loaded.set(script, build);
    // Read again when the script is next opened, once a build has downloaded the catalog.
    if (!build.complete) pending.delete(script);
  });
  pending.set(script, p);
}

function open(entry: CatalogEntry, path: string) {
  void editorService().openFile(path, {
    selection: { line: entry.line, col: entry.col, endLine: entry.line, endCol: entry.endCol },
  });
}

/** A version as declared: `1.2`, or a rich version's constraints (`strictly [1.7, 1.8[, prefer 1.7.25`). */
function versionText(catalog: Catalog, value: Value | null | undefined): string | undefined {
  if (value?.kind !== "table") return scalar(value);
  const ref = scalar(value.fields.get("ref"));
  if (ref !== undefined) {
    const version = catalog.byAlias.get(aliasKey("versions", ref))?.value;
    // `[versions]` entries can't refer to each other.
    return field(version, "ref") ? undefined : versionText(catalog, version);
  }
  const constraints = [...value.fields].flatMap(([key, v]) => {
    const text = v.kind === "array" ? v.items.map(scalar).join(", ") : scalar(v);
    return text === undefined ? [] : [[key, text] as const];
  });
  if (constraints.length === 1 && constraints[0]![0] === "require") return constraints[0]![1];
  return constraints.map((c) => c.join(" ")).join(", ") || undefined;
}

/** `group:name` (a plugin's id) and version of an entry, or just the version of a `[versions]` one. */
export function describeEntry(catalog: Catalog, entry: CatalogEntry): { id?: string; version?: string } {
  const { section, value } = entry;
  if (section === "bundles") return {};
  if (section === "versions") return { version: versionText(catalog, value) };
  const short = scalar(value);
  if (short !== undefined) {
    const parts = short.split(":").map((s) => s.trim());
    const ids = section === "plugins" ? 1 : 2;
    return { id: parts.slice(0, ids).join(":"), version: parts.slice(ids).join(":") || undefined };
  }
  const group = scalar(field(value, "group"));
  const name = scalar(field(value, "name"));
  const id =
    section === "plugins"
      ? scalar(field(value, "id"))
      : (scalar(field(value, "module")) ?? (group && name ? `${group}:${name}` : undefined));
  return { id, version: versionText(catalog, field(value, "version")) };
}

export function hoverText(catalog: Catalog, entry: CatalogEntry): string {
  const summary = (e: CatalogEntry) => {
    const { id, version } = describeEntry(catalog, e);
    return [id, version].flatMap((s) => (s ? [`\`${s}\``] : [])).join(" ");
  };
  const { section, value } = entry;
  const members = section === "bundles" && value?.kind === "array" ? value.items.flatMap((v) => scalar(v) ?? []) : [];
  const list = members.map((name) => {
    const library = catalog.byAlias.get(aliasKey("libraries", name));
    return `- ${(library && summary(library)) || `\`${name}\``}`;
  });
  return [
    section === "bundles" ? list.join("\n") : summary(entry),
    `\`\`\`toml\n${entry.source}\n\`\`\``,
    catalog.path.slice(catalog.path.lastIndexOf("/") + 1),
  ]
    .filter(Boolean)
    .join("\n\n");
}

interface EntryAt {
  catalog: Catalog;
  entry: CatalogEntry;
  from: number;
  to: number;
}

/** The catalogs a lookup by name can mean: the one it names, else any with such an entry. */
function lookupCatalogs(script: string, { catalog, receiver }: CatalogLookup): Catalog[] {
  const all = loaded.get(script)?.lookup ?? [];
  if (catalog !== null) return all.filter((c) => c.name === catalog);
  const named = all.filter((c) => c.name === receiver);
  return named.length ? named : all;
}

function lookupEntry(script: string, state: EditorState, pos: number): EntryAt | null {
  const lookup = catalogLookupAt(state, pos);
  if (!lookup) return null;
  const key = aliasKey(lookup.section, lookup.alias);
  const catalog = lookupCatalogs(script, lookup).find((c) => c.byAlias.has(key));
  return catalog ? { catalog, entry: catalog.byAlias.get(key)!, from: lookup.from, to: lookup.to } : null;
}

function lookupCompletion(script: string, { state, pos }: CompletionContext): CompletionResult | null {
  const lookup = catalogLookupAt(state, pos);
  if (!lookup) return null;
  const seen = new Set<string>();
  const options = lookupCatalogs(script, lookup).flatMap((catalog) =>
    catalog.entries.flatMap((entry) => {
      const key = aliasKey(entry.section, entry.alias);
      if (entry.section !== lookup.section || seen.has(key)) return [];
      seen.add(key);
      return [aliasOption(catalog, entry)];
    }),
  );
  return options.length ? { from: lookup.from, to: lookup.to, options } : null;
}

function aliasOption(catalog: Catalog, entry: CatalogEntry) {
  const { id, version } = describeEntry(catalog, entry);
  return { label: entry.alias, detail: [id, version].filter(Boolean).join(" ") || undefined, type: "variable" };
}

const openEntry =
  (at: (state: EditorState, pos: number) => EntryAt | null): ContributedDefinition =>
  (view, pos) => {
    const hit = at(view.state, pos);
    if (!hit) return false;
    open(hit.entry, hit.catalog.path);
    return true;
  };

const describe =
  (at: (state: EditorState, pos: number) => EntryAt | null): ContributedHover =>
  (state, pos) => {
    const hit = at(state, pos);
    return hit && { from: hit.from, to: hit.to, markdown: hoverText(hit.catalog, hit.entry) };
  };

/** Convention plugins written as Kotlin, Java or Groovy sources: catalog lookups by name. */
function sourceSupport(ctx: EditorDocContext): Extension {
  const ready = (state: EditorState, pos: number) => {
    if (!catalogLookupAt(state, pos)) return false;
    // Lookups typed since the file was opened.
    if (!loaded.has(ctx.path) && hasCatalogLookups(state.doc.toString())) load(ctx.path);
    return loaded.has(ctx.path);
  };
  const at = (state: EditorState, pos: number) => (ready(state, pos) ? lookupEntry(ctx.path, state, pos) : null);
  const provider = { [CONTRIBUTED_DEFINITION]: openEntry(at), [CONTRIBUTED_HOVER]: describe(at) };
  const completion = (context: CompletionContext) =>
    ready(context.state, context.pos) ? lookupCompletion(ctx.path, context) : null;
  return [
    // Read up front, so that the first hover or click has the catalogs.
    ViewPlugin.define((view) => {
      if (hasCatalogLookups(view.state.doc.toString())) load(ctx.path);
      return {};
    }),
    EditorState.languageData.of((state, pos) => (at(state, pos) ? [provider] : [])),
    EditorState.languageData.of(() => [{ openideaCompletion: completion }]),
  ];
}

/** Build scripts: catalog accessors and lookups navigate to and describe their TOML entries. */
function scriptSupport(ctx: EditorDocContext): Extension {
  load(ctx.path);
  const at = (state: EditorState, pos: number): EntryAt | null => {
    const lookup = lookupEntry(ctx.path, state, pos);
    if (lookup) return lookup;
    const line = state.doc.lineAt(pos);
    const chain = chainAt(line.text, pos - line.from);
    if (!chain) return null;
    const catalog = loaded.get(ctx.path)?.catalogs.find((c) => c.name === chain.segments[0]);
    const hit = catalog && catalogEntry(catalog, chain.segments.slice(1));
    if (!hit) return null;
    const from = line.from + chain.from;
    const to = from + chain.segments.slice(0, hit.length + 1).join(".").length;
    // `.get` after the alias is the server's to answer.
    return pos <= to ? { catalog, entry: hit.entry, from, to } : null;
  };
  const definition = openEntry(at);
  const hover = describe(at);
  const completion = (completion: CompletionContext): CompletionResult | null => {
    const build = loaded.get(ctx.path);
    if (!build) return null;
    const lookup = lookupCompletion(ctx.path, completion);
    if (lookup) return lookup;
    const line = completion.state.doc.lineAt(completion.pos);
    const before = line.text.slice(0, completion.pos - line.from);
    const match = /([A-Za-z_][\w]*(?:\.[\w]*)*)$/.exec(before);
    if (!match) return null;
    const typed = match[1]!;
    if (!typed.includes(".")) return null;
    const prefix = before.slice(0, before.length - typed.length);
    if (/\/\/\s*$/.test(prefix)) return null;
    const name = typed.split(".")[0]!;
    const catalog = build.catalogs.find((c) => c.name === name);
    if (!catalog) return null;
    const options = catalog.entries.map((entry) => {
      const section = entry.section === "libraries" ? [] : [entry.section];
      const label = [catalog.name, ...section, ...accessorSegments(entry.alias)].join(".");
      const { id, version } = describeEntry(catalog, entry);
      return { label, detail: [id, version].filter(Boolean).join(" ") || undefined, type: "variable" };
    });
    return options.length ? { from: completion.pos - typed.length, to: completion.pos, options } : null;
  };
  return [
    EditorState.languageData.of((state, pos) =>
      at(state, pos) ? [{ [CONTRIBUTED_DEFINITION]: definition, [CONTRIBUTED_HOVER]: hover }] : [],
    ),
    EditorState.languageData.of(() => [{ openideaCompletion: completion }]),
  ];
}

/** Catalog files: `version.ref = "x"` goes to `[versions] x`, a bundle member to its library. */
function catalogSupport(ctx: EditorDocContext): Extension {
  let parsed: { doc: Text; catalog: Catalog } | null = null;
  const ensureLoaded = () => {
    if (isGradleVersionCatalog(ctx.path) || importedSource(ctx.path)) return;
    if (ctx.path.toLowerCase().endsWith(".toml") && !/(?:^|\/)(?:Cargo|pyproject)\.toml$/i.test(ctx.path))
      load(ctx.path);
  };
  const at = (state: EditorState, pos: number) => {
    if (!isGradleVersionCatalog(ctx.path) && !importedSource(ctx.path)) {
      ensureLoaded();
      return null;
    }
    if (parsed?.doc !== state.doc)
      parsed = { doc: state.doc, catalog: parseCatalog("", ctx.path, state.doc.toString()) };
    const { catalog } = parsed;
    const ref = catalog.references.find((r) => r.from < pos && pos < r.to);
    const entry = ref && catalog.byAlias.get(aliasKey(ref.section, ref.name));
    return entry ? { catalog, entry, from: ref.from, to: ref.to } : null;
  };
  const definition: ContributedDefinition = (view: EditorView, pos) => {
    const hit = at(view.state, pos);
    if (!hit) return false;
    const line = view.state.doc.line(hit.entry.line + 1);
    view.dispatch({
      selection: { anchor: line.from + hit.entry.col, head: line.from + hit.entry.endCol },
      scrollIntoView: true,
    });
    return true;
  };
  const hover: ContributedHover = (state, pos) => {
    const hit = at(state, pos);
    return hit && { from: hit.from, to: hit.to, markdown: hoverText(hit.catalog, hit.entry) };
  };
  const completion = (completion: CompletionContext): CompletionResult | null => {
    if (!isGradleVersionCatalog(ctx.path) && !importedSource(ctx.path)) {
      ensureLoaded();
      return null;
    }
    const doc = completion.state.doc;
    if (parsed?.doc !== doc) parsed = { doc, catalog: parseCatalog("", ctx.path, doc.toString()) };
    const { catalog } = parsed;
    const ref = catalog.references.find((r) => r.from < completion.pos && completion.pos < r.to);
    if (!ref) return null;
    const quote = (ch: string) => ch === '"' || ch === "'";
    const from = quote(completion.state.sliceDoc(ref.from, ref.from + 1)) ? ref.from + 1 : ref.from;
    const to = quote(completion.state.sliceDoc(ref.to - 1, ref.to)) ? ref.to - 1 : ref.to;
    const options = catalog.entries
      .filter((entry) => entry.section === ref.section)
      .map((entry) => aliasOption(catalog, entry));
    return options.length ? { from, to, options } : null;
  };
  return [
    EditorState.languageData.of((state, pos) =>
      at(state, pos) ? [{ [CONTRIBUTED_DEFINITION]: definition, [CONTRIBUTED_HOVER]: hover }] : [],
    ),
    EditorState.languageData.of(() => [{ openideaCompletion: completion }]),
  ];
}

export function versionCatalogExtension(ctx: EditorDocContext): Extension {
  if (ctx.virtual) return [];
  if (/\.gradle(\.kts)?$/.test(ctx.path)) return scriptSupport(ctx);
  // A settings import can identify a TOML document that is already open.
  if (ctx.path.endsWith(".toml")) return catalogSupport(ctx);
  if (/\.(?:kt|java|groovy)$/.test(ctx.path)) return sourceSupport(ctx);
  return [];
}
