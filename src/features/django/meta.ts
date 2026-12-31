/**
 * Django model Meta options in Python code: inside a model's `class Meta:` (or `class Meta(Base.Meta):`)
 * the writable Meta options complete with their value types. Models are recognized through Django
 * model imports and the project's `models.py` files and `models` packages; comments, strings,
 * assigned values and bracketed values are left alone.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension, type Text } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { topLevelBindings } from "@/editor/lsp/semantic/python/imports";
import { projectModels } from "./models";
import { callArgs, masks } from "./pyscan";

export interface MetaOption {
  label: string;
  detail: string;
}

/** The writable model Meta options of Django 5.1 and their value types; read-only label/label_lower are left out. */
const META_OPTION_DATA: readonly (readonly [string, string])[] = [
  ["abstract", "bool"],
  ["app_label", "str"],
  ["base_manager_name", "str"],
  ["constraints", "list[BaseConstraint]"],
  ["db_table", "str"],
  ["db_table_comment", "str"],
  ["db_tablespace", "str"],
  ["default_manager_name", "str"],
  ["default_permissions", "list[str]"],
  ["default_related_name", "str"],
  ["get_latest_by", "str | list[str]"],
  ["indexes", "list[models.Index]"],
  ["managed", "bool"],
  ["order_with_respect_to", "str"],
  ["ordering", "list[str]"],
  ["permissions", "list[tuple[str, str]]"],
  ["proxy", "bool"],
  ["required_db_features", "list[str]"],
  ["required_db_vendor", "str"],
  ["select_on_save", "bool"],
  ["unique_together", "list[tuple[str, ...]]"],
  ["verbose_name", "str"],
  ["verbose_name_plural", "str"],
];
export const META_OPTIONS: readonly MetaOption[] = META_OPTION_DATA.map(([label, detail]) => ({ label, detail }));

interface PyClass {
  name: string;
  indent: number;
  bases: string[];
  parent: PyClass | null;
  /** Whether the class is directly in its parent class's body, not in a method or nested block. */
  direct: boolean;
  /** The indentation of the class's first direct body statement. */
  bodyIndent: number | null;
}

export interface DjangoImports {
  /** Bare names bound to `django.db.models.Model` (`Model`, an alias). */
  modelNames: Set<string>;
  /** Module qualifiers whose `.Model` is a Django model (`models`, `django.db.models`, aliases). */
  moduleQualifiers: Set<string>;
  /** Names imported from Django that are not models (`TextChoices`, `Manager`, …). */
  nonModelNames: Set<string>;
  /** Original imported name by local name, for project model bases imported with `from … import …`. */
  origins: Map<string, string>;
}

interface MetaLocation {
  from: number;
  word: string;
  model: PyClass;
  classes: readonly PyClass[];
  imports: DjangoImports;
  localModel: boolean;
}

const IDENTIFIER_PATH = /^(?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*$/;
const MODEL_FILES = /(?:^|\/)models(?:\/[^/]+)*\.py$/;
const CLASS_HEADER = /^class\s+([A-Za-z_]\w*)\b/;
const WORD_LINE = /^[ \t]*([A-Za-z_]\w*)?$/;
const META_HEADER = /^\s*class\s+Meta\b/;
const BLOCK_HEADER =
  /^(?:class|def|async\s+(?:def|for|with)|if|elif|else|for|while|try|except|finally|with|match|case)\b/;
const NON_MODEL_BASES = new Set([
  "object",
  "str",
  "int",
  "float",
  "bool",
  "bytes",
  "list",
  "tuple",
  "dict",
  "set",
  "frozenset",
  "type",
  "Enum",
  "IntEnum",
  "StrEnum",
  "NamedTuple",
  "Protocol",
  "ABC",
]);

const leadingWhitespace = (line: string) => /^[ \t]*/.exec(line)![0].length;
const bracketDelta = (line: string) => (line.match(/[([{]/g)?.length ?? 0) - (line.match(/[)\]}]/g)?.length ?? 0);
const simpleBaseName = (base: string) => {
  const name = base.replace(/\s+/g, "");
  return IDENTIFIER_PATH.test(name) && !name.includes(".") ? name : null;
};

const isModelFile = (path: string) => MODEL_FILES.test(path.replace(/\\/g, "/"));

/** What the file imports from Django at its top level: model bases, model modules and their aliases. */
export function djangoImports(text: string): DjangoImports {
  const out: DjangoImports = {
    modelNames: new Set(),
    moduleQualifiers: new Set(),
    nonModelNames: new Set(),
    origins: new Map(),
  };
  for (const [local, binding] of topLevelBindings(text.split("\n"))) {
    if (!("import" in binding)) continue;
    const from = /^from\s+(\S+)\s+import\s+(\w+)(?:\s+as\s+(\w+))?$/.exec(binding.import);
    if (from) {
      const [, module, name, alias] = from;
      const bound = alias ?? name!;
      out.origins.set(local, name!);
      if (module === "django.db" && name === "models") {
        out.moduleQualifiers.add(bound);
      } else if (module === "django.db.models" || module === "django.db.models.base") {
        if (name === "Model") out.modelNames.add(bound);
        else out.nonModelNames.add(bound);
      } else if (module!.startsWith("django.")) {
        const abstractAuth = module === "django.contrib.auth.models" || module === "django.contrib.auth.base_user";
        if (abstractAuth && (name === "AbstractUser" || name === "AbstractBaseUser")) out.modelNames.add(bound);
        else out.nonModelNames.add(bound);
      }
      continue;
    }
    const imp = /^import\s+([\w.]+)(?:\s+as\s+(\w+))?$/.exec(binding.import);
    if (!imp) continue;
    const [, module, alias] = imp;
    if (module === "django.db.models" || module === "django.db.models.base") {
      out.moduleQualifiers.add(alias ?? module);
    } else if (module === "django.db") {
      out.moduleQualifiers.add(alias ? `${alias}.models` : "django.db.models");
    }
  }
  return out;
}

/** The colon and base expressions of a class header starting at `start`, before `limit`. */
function classHeaderAt(
  code: string,
  bare: string,
  start: number,
  limit: number,
): { colon: number; bases: string[] } | null {
  let depth = 0;
  let colon = -1;
  for (let i = start; i < bare.length; i++) {
    const c = bare[i]!;
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
    else if (c === ":" && depth === 0) {
      colon = i;
      break;
    } else if (c === "\n" && depth === 0) {
      // An explicit backslash joins the next header line; otherwise the header is incomplete.
      let j = i - 1;
      while (j >= start && /[ \t\r]/.test(bare[j]!)) j--;
      if (bare[j] !== "\\") return null;
    }
  }
  if (colon < 0 || colon >= limit) return null;
  const head = bare.slice(start, colon);
  const name = /^class\s+[A-Za-z_]\w*/.exec(head)?.[0];
  if (!name) return null;
  let i = start + name.length;
  while (i < colon && /\s/.test(bare[i]!)) i++;
  // Python 3.12 type parameters: `class X[T](Base)`.
  if (bare[i] === "[") {
    let brackets = 0;
    for (; i < colon; i++) {
      if (bare[i] === "[") brackets++;
      else if (bare[i] === "]" && --brackets === 0) {
        i++;
        break;
      }
    }
    while (i < colon && /\s/.test(bare[i]!)) i++;
  }
  const bases =
    bare[i] === "("
      ? callArgs(code, bare, i)
          .filter((a) => !a.key)
          .map((a) => a.value)
      : [];
  return { colon, bases };
}

/** The classes and open class stack before `limit`; lines inside brackets, strings or comments are skipped. */
function scanClasses(
  text: string,
  code: string,
  bare: string,
  limit: number,
): { stack: PyClass[]; classes: PyClass[]; depth: number; backslash: boolean } {
  const stack: PyClass[] = [];
  const classes: PyClass[] = [];
  let depth = 0;
  let backslash = false;
  let offset = 0;
  while (offset < limit) {
    const newline = text.indexOf("\n", offset);
    const lineEnd = newline < 0 || newline >= limit ? limit : newline;
    const lineBare = bare.slice(offset, lineEnd);
    const next = lineEnd >= limit ? limit : lineEnd + 1;
    if (depth > 0 || backslash) {
      depth = Math.max(0, depth + bracketDelta(lineBare));
      backslash = lineBare.trimEnd().endsWith("\\");
      offset = next;
      continue;
    }
    const trimmed = lineBare.trim();
    if (!trimmed || /^["']{2,3}$/.test(trimmed)) {
      offset = next;
      continue;
    }
    if (trimmed === "\\") {
      backslash = true;
      offset = next;
      continue;
    }
    const indent = leadingWhitespace(lineBare);
    while (stack.length && indent <= stack[stack.length - 1]!.indent) stack.pop();
    const cls = CLASS_HEADER.exec(trimmed);
    if (cls) {
      const header = classHeaderAt(code, bare, offset + indent, limit);
      if (header) {
        const parent = stack.at(-1) ?? null;
        if (parent && parent.bodyIndent === null) parent.bodyIndent = indent;
        const direct = !parent || parent.bodyIndent === indent;
        const info: PyClass = { name: cls[1]!, indent, bases: header.bases, parent, direct, bodyIndent: null };
        stack.push(info);
        classes.push(info);
        const end = text.indexOf("\n", header.colon);
        offset = end < 0 || end + 1 > limit ? limit : end + 1;
        depth = 0;
        backslash = false;
        continue;
      }
    }
    const top = stack.at(-1);
    if (top && top.bodyIndent === null) top.bodyIndent = indent;
    depth = Math.max(0, depth + bracketDelta(lineBare));
    backslash = lineBare.trimEnd().endsWith("\\");
    offset = next;
  }
  return { stack, classes, depth, backslash };
}

function baseKind(base: string, imports: DjangoImports): "model" | "non-model" | "unknown" {
  const name = base.replace(/\s+/g, "");
  if (!name) return "unknown";
  if (NON_MODEL_BASES.has(name)) return "non-model";
  if (!IDENTIFIER_PATH.test(name)) return "unknown";
  if (imports.modelNames.has(name)) return "model";
  if (imports.nonModelNames.has(name)) return "non-model";
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "unknown";
  const prefix = name.slice(0, dot);
  const tail = name.slice(dot + 1);
  for (const qualifier of imports.moduleQualifiers) {
    if (prefix === qualifier || prefix.startsWith(`${qualifier}.`)) return tail === "Model" ? "model" : "non-model";
  }
  return "unknown";
}

function localModel(
  cls: PyClass,
  byName: ReadonlyMap<string, PyClass>,
  imports: DjangoImports,
  path: string,
  seen = new Set<PyClass>(),
): boolean {
  if (seen.has(cls)) return false;
  seen.add(cls);
  let unresolved = false;
  for (const base of cls.bases) {
    const kind = baseKind(base, imports);
    if (kind === "model") return true;
    if (kind === "non-model") continue;
    const name = simpleBaseName(base);
    const target = name ? byName.get(name) : undefined;
    if (target) {
      if (localModel(target, byName, imports, path, seen)) return true;
      continue;
    }
    unresolved = true;
  }
  return isModelFile(path) && unresolved;
}

/** Bases of a project model's local inheritance chain that are not recognized by imports or local classes. */
function unresolvedBaseNames(
  cls: PyClass,
  byName: ReadonlyMap<string, PyClass>,
  imports: DjangoImports,
  seen = new Set<PyClass>(),
): string[] {
  if (seen.has(cls)) return [];
  seen.add(cls);
  const names: string[] = [];
  for (const base of cls.bases) {
    if (baseKind(base, imports) !== "unknown") continue;
    const simple = simpleBaseName(base);
    if (simple) {
      const target = byName.get(simple);
      if (target) {
        names.push(...unresolvedBaseNames(target, byName, imports, seen));
        continue;
      }
      names.push(imports.origins.get(simple) ?? simple);
      continue;
    }
    const normalized = base.replace(/\s+/g, "");
    const last = normalized.slice(normalized.lastIndexOf(".") + 1);
    if (normalized.includes(".") && /^[A-Za-z_]\w*$/.test(last)) names.push(last);
  }
  return names;
}

/** The model Meta context at `offset`, without deciding whether a project model file defines its base. */
function metaLocation(text: string, offset: number, path: string): MetaLocation | null {
  if (offset < 0 || offset > text.length) return null;
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  const prefix = text.slice(lineStart, offset);
  const wordAt = WORD_LINE.exec(prefix);
  if (!wordAt) return null;
  const { code, bare, inString } = masks(text.slice(0, offset));
  if (inString) return null;
  const scan = scanClasses(text, code, bare, lineStart);
  if (scan.depth > 0 || scan.backslash) return null;
  const meta = scan.stack.at(-1);
  if (!meta || meta.name !== "Meta" || !meta.parent || !meta.direct) return null;
  const indent = leadingWhitespace(prefix);
  if (indent <= meta.indent) return null;
  if (meta.bodyIndent !== null && indent !== meta.bodyIndent) return null;
  const imports = djangoImports(text);
  const byName = new Map(scan.classes.map((cls) => [cls.name, cls]));
  return {
    from: offset - (wordAt[1]?.length ?? 0),
    word: wordAt[1] ?? "",
    model: meta.parent,
    classes: scan.classes,
    imports,
    localModel: localModel(meta.parent, byName, imports, path),
  };
}

/** The triple-quoted string open at the end of `line`, from `open` at its start. */
function tripleQuoteAfter(line: string, open: string): string {
  let quote = open;
  for (let i = 0; i < line.length; i++) {
    if (quote) {
      if (line[i] === "\\") i++;
      else if (line.startsWith(quote, i)) {
        quote = "";
        i += 2;
      }
    } else {
      const c = line[i]!;
      if (c === "#") break;
      if (c === '"' || c === "'") {
        if (line.startsWith(c.repeat(3), i)) {
          quote = c.repeat(3);
          i += 2;
        } else {
          for (i++; i < line.length && line[i] !== c; i++) if (line[i] === "\\") i++;
        }
      }
    }
  }
  return quote;
}

/**
 * Whether `pos` can be a Meta option position: a bare word on a line inside a block whose enclosing
 * header is `class Meta` (possibly a multi-line header). Walks the lines above the caret without
 * copying the document; the full `metaLocation` check still decides after this gate.
 */
export function metaCandidateAt(doc: Text, pos: number): boolean {
  if (pos < 0 || pos > doc.length) return false;
  const line = doc.lineAt(pos);
  const prefix = line.text.slice(0, pos - line.from);
  if (!WORD_LINE.test(prefix)) return false;
  const indent = leadingWhitespace(prefix);
  if (indent === 0) return false;
  // Walking upward, an unmatched triple quote on a line marks the end of a multi-line string above.
  let quote = "";
  for (let n = line.number - 1; n >= 1; n--) {
    const text = doc.line(n).text;
    const hasQuote = text.includes('"') || text.includes("'");
    if (quote) {
      if (hasQuote) quote = tripleQuoteAfter(text, quote);
      continue;
    }
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (leadingWhitespace(text) >= indent) {
      if (hasQuote) quote = tripleQuoteAfter(text, "");
      continue;
    }
    if (META_HEADER.test(text)) return true;
    // Closing brackets, string content and continuation lines may be less indented than the
    // caret line without closing the block; only a new compound statement does.
    if (BLOCK_HEADER.test(trimmed) && /:\s*(?:#.*)?$/.test(trimmed)) return false;
    if (hasQuote) quote = tripleQuoteAfter(text, "");
  }
  return false;
}

function projectBaseNames(location: MetaLocation): string[] {
  const byName = new Map(location.classes.map((cls) => [cls.name, cls]));
  return unresolvedBaseNames(location.model, byName, location.imports);
}

/**
 * The Meta option name position at `offset` when it is inside a Django model's Meta in this file
 * (imports or a `models.py`/`models` package). `projectModelNames` also recognizes bases of project models.
 */
export function metaAt(
  text: string,
  offset: number,
  path = "",
  projectModelNames?: ReadonlySet<string>,
): { from: number; word: string } | null {
  const location = metaLocation(text, offset, path);
  if (!location) return null;
  if (!location.localModel) {
    if (!projectModelNames || !projectBaseNames(location).some((name) => projectModelNames.has(name))) return null;
  }
  return { from: location.from, word: location.word };
}

async function completeMeta(ctx: CompletionContext, path: string): Promise<CompletionResult | null> {
  if (ctx.aborted) return null;
  if (!metaCandidateAt(ctx.state.doc, ctx.pos)) return null;
  const location = metaLocation(ctx.state.doc.toString(), ctx.pos, path);
  if (!location) return null;
  if (!location.localModel) {
    const names = projectBaseNames(location);
    if (!names.length) return null;
    const { fields } = await projectModels();
    const project = new Set([...fields.keys()].map((key) => key.slice(key.lastIndexOf(".") + 1)));
    if (!names.some((name) => project.has(name))) return null;
  }
  if (ctx.aborted) return null;
  return {
    from: location.from,
    validFor: /^\w*$/,
    options: META_OPTIONS.map(({ label, detail }) => ({
      label,
      detail,
      type: "keyword",
      // Above the language server's names in the class body.
      boost: 50,
    })),
  };
}

type MetaCompletion = (ctx: CompletionContext) => Promise<CompletionResult | null>;

/** Completion source for a Python file at `path`, or for `ctx` directly when called with a context. */
export function metaCompletion(path?: string): MetaCompletion;
export function metaCompletion(ctx: CompletionContext, path?: string): Promise<CompletionResult | null>;
export function metaCompletion(
  arg: CompletionContext | string = "",
  path = "",
): Promise<CompletionResult | null> | MetaCompletion {
  if (typeof arg !== "string") return completeMeta(arg, path);
  return (ctx) => completeMeta(ctx, arg);
}

export function metaCompletionExtension(doc: EditorDocContext): Extension {
  return doc.language === "python" && !doc.virtual && !doc.readOnly
    ? EditorState.languageData.of(() => [{ openideaCompletion: metaCompletion(doc.path) }])
    : [];
}
