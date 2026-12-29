/**
 * Django field lookups in Python code: in `Coffee.objects.filter(` (and `exclude`, `get`, `create`,
 * `update`, …) the keyword completes the model's fields, `__` follows a relation to its model's
 * fields, and after a field come its lookups (`name__icontains`). In the string arguments of
 * `order_by`, `values`, `select_related` and similar methods, fields and relation paths complete.
 * Models are read from the project's `models.py` files and `models` packages; fields and managers
 * on instances come from basedpyright with django-types.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { call, commands } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { callArgs, masks, pyString } from "./pyscan";

export interface ModelField {
  name: string;
  /** `CharField`, `ForeignKey`, `reverse`… */
  type: string;
  /** The model a relation points to: as written in a parsed model (`Category`, `"shop.Category"`, `"self"`), a key in `modelFields`. */
  to?: string;
  /** A relation's `related_name` / `related_query_name`. */
  related?: string;
  relatedQuery?: string;
}

export interface Model {
  /** `app.Model`, the app being the folder of its models.py or `models` package. */
  key: string;
  name: string;
  app: string;
  /** Names without their module (`Named`); of a class imported from Django, `django.Model`. */
  bases: string[];
  abstract: boolean;
  fields: ModelField[];
}

const RELATIONS = new Set(["ForeignKey", "OneToOneField", "ManyToManyField"]);
const LOOKUPS = [
  "exact",
  "iexact",
  "contains",
  "icontains",
  "in",
  "gt",
  "gte",
  "lt",
  "lte",
  "startswith",
  "istartswith",
  "endswith",
  "iendswith",
  "range",
  "isnull",
  "regex",
  "iregex",
];
/** What follows a relation besides the related model's fields. */
const RELATION_LOOKUPS = ["exact", "in", "isnull", "gt", "gte", "lt", "lte"];
const DATE_LOOKUPS = ["date", "year", "iso_year", "month", "day", "week", "week_day", "iso_week_day", "quarter"];
const TIME_LOOKUPS = ["time", "hour", "minute", "second"];
const QUERIES = new Set(["filter", "exclude", "get", "get_or_create", "update_or_create", "create", "update"]);
/** Query methods whose string arguments name fields or relation paths. */
const STRING_QUERIES = new Set([
  "order_by",
  "values",
  "values_list",
  "only",
  "defer",
  "distinct",
  "select_related",
  "prefetch_related",
]);
/** String-argument methods that take relations and relation paths only. */
const RELATION_QUERIES = new Set(["select_related", "prefetch_related"]);

const indent = (line: string) => line.length - line.trimStart().length;
const count = (line: string, chars: RegExp) => line.match(chars)?.length ?? 0;

/** What a file calls the things it imports from Django at its top level: `models`, `Model`, the name after `as`. */
function djangoNames(bare: string): Set<string> {
  const names = new Set(["django"]);
  for (const [, module, wrapped, rest] of bare.matchAll(/^from\s+([\w.]+)\s+import\s*(?:\(([^)]*)\)|(.*))/gm)) {
    for (const item of (wrapped ?? rest!).split(",")) {
      const name = item.trim().split(/\s+/).pop()!;
      // A later import of the name replaces it.
      if (module!.startsWith("django.")) names.add(name);
      else names.delete(name);
    }
  }
  return names;
}

/** Model classes of a models file (of app `app`): `class X(…):` and the fields assigned in its body. */
export function parseModels(text: string, app = ""): Model[] {
  const { code, bare } = masks(text);
  const django = djangoNames(bare);
  const models: Model[] = [];
  let current: Model | null = null;
  let body = 0;
  let offset = 0;
  // Brackets open in a class's header.
  let depth = 0;
  for (const { length } of code.split("\n")) {
    const at = offset;
    offset += length + 1;
    // Comments and strings are blanked: neither a comment nor a docstring at column 0 ends a class.
    const line = bare.slice(at, at + length);
    if (!line.trim()) continue;
    const cls = /^class\s+(\w+)\s*\(/.exec(line);
    if (cls || depth) {
      depth = Math.max(0, (cls ? 0 : depth) + count(line, /[([{]/g) - count(line, /[)\]}]/g));
      if (!cls) continue;
    }
    // Nor does the end of a call or of a docstring.
    if (/^(?:[)\]}]|(?:"""|''')\s*$)/.test(line)) continue;
    if (cls) {
      const bases = callArgs(code, bare, at + cls[0].length - 1)
        .filter((a) => !a.key)
        .map(({ value }) => {
          const name = value.split(".").pop()!;
          return django.has(value.split(".")[0]!) ? `django.${name}` : name;
        });
      // From here on the name is this class, not an import.
      django.delete(cls[1]!);
      current = { key: `${app}.${cls[1]}`, name: cls[1]!, app, bases, abstract: false, fields: [] };
      models.push(current);
      body = 0;
      continue;
    }
    if (!current) continue;
    if (!indent(line)) {
      current = null;
      continue;
    }
    body ||= indent(line);
    if (indent(line) > body) {
      if (/^\s*abstract\s*=\s*True\b/.test(line)) current.abstract = true;
      continue;
    }
    const field = /^\s*(\w+)\s*(?::[^=]+)?=\s*(?:[\w.]+\.)?(\w+(?:Field|Key))\s*\(/.exec(line);
    if (!field) continue;
    const [, name, type] = field;
    const args = callArgs(code, bare, at + field[0].length - 1);
    const kw = (key: string) => {
      const arg = args.find((a) => a.key === key);
      return (arg && pyString(arg.value)) ?? undefined;
    };
    const target = args.find((a) => !a.key || a.key === "to")?.value;
    const to = RELATIONS.has(type!) && target ? (pyString(target) ?? (/^[\w.]+$/.test(target) ? target : null)) : null;
    const related = kw("related_name");
    const relatedQuery = kw("related_query_name");
    current.fields.push({
      name: name!,
      type: type!,
      ...(to && { to }),
      ...(related && { related }),
      ...(relatedQuery && { relatedQuery }),
    });
  }
  return models;
}

/** The key of the model `ref` names from `from` (`"self"`, `"app.Model"`, `Model`: same app first). */
function resolve(byKey: Map<string, Model>, ref: string, from: Model): string | null {
  if (ref === "self") return from.key;
  if (ref.includes(".")) return byKey.has(ref) ? ref : null;
  if (byKey.has(`${from.app}.${ref}`)) return `${from.app}.${ref}`;
  return [...byKey.values()].find((m) => m.name === ref)?.key ?? null;
}

/**
 * Fields by model key: `pk`, `id`, what a model inherits from project models, `<fk>_id`, and the
 * reverse relations concrete models point at it with (`related_query_name`, `related_name`, else
 * the lowercase model name; none for a name ending in `+`).
 */
export function modelFields(models: readonly Model[]): Map<string, ModelField[]> {
  const byKey = new Map(models.map((m) => [m.key, m]));
  const own = (m: Model, seen = new Set<string>()): ModelField[] => {
    if (seen.has(m.key)) return [];
    seen.add(m.key);
    const inherited = m.bases.flatMap((b) => {
      const key = resolve(byKey, b, m);
      return key ? own(byKey.get(key)!, seen) : [];
    });
    return [...inherited, ...m.fields];
  };
  // A model's own relations: its fields and what abstract bases copy into it, not those of a
  // concrete parent (multi-table inheritance), which point back from the parent alone.
  const declared = (m: Model, seen = new Set<string>()): ModelField[] => {
    if (seen.has(m.key)) return [];
    seen.add(m.key);
    const copied = m.bases.flatMap((b) => {
      const key = resolve(byKey, b, m);
      const base = key ? byKey.get(key)! : null;
      return base?.abstract ? declared(base, seen) : [];
    });
    return [...copied, ...m.fields];
  };
  const out = new Map<string, ModelField[]>();
  for (const m of models) {
    const fields = own(m).flatMap((f): ModelField[] => {
      if (!f.to) return [f];
      const to = resolve(byKey, f.to, m) ?? undefined;
      const field: ModelField = { ...f, to };
      if (!to) delete field.to;
      return f.type === "ManyToManyField" ? [field] : [field, { name: `${f.name}_id`, type: "AutoField" }];
    });
    out.set(m.key, [{ name: "pk", type: "AutoField" }, { name: "id", type: "AutoField" }, ...fields]);
  }
  for (const m of models) {
    if (m.abstract) continue;
    for (const f of declared(m)) {
      const to = f.to && resolve(byKey, f.to, m);
      const target = to ? out.get(to) : undefined;
      const name = (f.relatedQuery ?? f.related ?? m.name.toLowerCase())
        .replace("%(class)s", m.name.toLowerCase())
        .replace("%(app_label)s", m.app);
      if (target && !name.endsWith("+")) target.push({ name, type: "reverse", to: m.key });
    }
  }
  return out;
}

/** The model key a `Model.objects` query in a file of `apps` means: these apps' own models of the name first. */
export function modelKey(fields: Map<string, ModelField[]>, name: string, apps: readonly string[]): string | null {
  const own = apps.find((app) => fields.has(`${app}.${name}`));
  if (own !== undefined) return `${own}.${name}`;
  return [...fields.keys()].find((k) => k.slice(k.lastIndexOf(".") + 1) === name) ?? null;
}

/** The model of `Model.objects[.method(…)…].query(` whose `(` is at `open` in `bare`. */
function queryModel(bare: string, open: number, methods: ReadonlySet<string> = QUERIES): string | null {
  let i = open;
  const word = () => {
    const m = /(\w+)\s*$/.exec(bare.slice(0, i));
    if (!m) return null;
    i -= m[0].length;
    return m[1]!;
  };
  const dot = () => {
    const m = /\.\s*$/.exec(bare.slice(0, i));
    if (m) i -= m[0].length;
    return !!m;
  };
  if (!methods.has(word() ?? "")) return null;
  for (let steps = 0; steps < 20 && dot(); steps++) {
    while (i > 0 && /\s/.test(bare[i - 1]!)) i--;
    if (bare[i - 1] === ")") {
      // An earlier call of the chain: `.exclude(Q(a=1)).filter(`.
      let depth = 0;
      for (i--; i >= 0; i--) {
        if (bare[i] === ")") depth++;
        else if (bare[i] === "(" && --depth === 0) break;
      }
      if (i < 0 || !word()) return null;
      continue;
    }
    if (word() !== "objects" || !dot()) return null;
    const model = word();
    return model && /^[A-Z]/.test(model) ? model : null;
  }
  return null;
}

export interface Lookup {
  model: string;
  path: string[];
  word: string;
  /** Set in a string argument of a query method: the method, and `order_by`'s leading `-`. */
  string?: { method: string; minus: boolean };
}

/** The opening quote and text of the single-line string literal `text` ends in, else null. */
function openString(text: string): { at: number; text: string } | null {
  for (let i = 0; i < text.length;) {
    const c = text[i]!;
    if (c === "#") {
      const end = text.indexOf("\n", i);
      if (end < 0) return null;
      i = end + 1;
    } else if (c === '"' || c === "'") {
      const quote = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let j = i + quote.length;
      while (j < text.length && !text.startsWith(quote, j) && (quote.length === 3 || text[j] !== "\n")) {
        j += text[j] === "\\" ? 2 : 1;
      }
      if (j >= text.length) return quote.length === 1 ? { at: i, text: text.slice(i + 1) } : null;
      i = j + quote.length;
    } else i++;
  }
  return null;
}

/** The model and typed field path when the caret is in a string argument of a query method's field list. */
function stringLookup(before: string, bare: string): Lookup | null {
  const quote = openString(before);
  if (!quote) return null;
  // The string must be a whole positional argument, not part of a larger expression or a keyword value.
  const prev = bare.slice(0, quote.at).trimEnd().at(-1);
  if (prev !== "(" && prev !== ",") return null;
  const opens: number[] = [];
  for (let i = 0; i < quote.at; i++) {
    const c = bare[i];
    if (c === "(" || c === "[" || c === "{") opens.push(i);
    else if (c === ")" || c === "]" || c === "}") opens.pop();
  }
  const paren = opens.at(-1);
  if (paren === undefined || bare[paren] !== "(") return null;
  const method = /(\w+)\s*$/.exec(bare.slice(0, paren))?.[1];
  if (!method || !STRING_QUERIES.has(method)) return null;
  const model = queryModel(bare, paren, STRING_QUERIES);
  if (!model) return null;
  const minus = method === "order_by" && quote.text.startsWith("-");
  const body = minus ? quote.text.slice(1) : quote.text;
  if (!/^(?:\w+__)*\w*$/.test(body)) return null;
  const parts = body.split("__");
  return {
    model,
    path: parts.slice(0, -1),
    word: parts[parts.length - 1]!,
    string: { method, minus },
  };
}

/**
 * The model and the lookup typed so far, when the caret is at a keyword of a query (or of a `Q(`
 * inside one), or in a string argument of a query method that names fields.
 */
export function lookupAt(before: string): Lookup | null {
  if (!before.includes("objects")) return null;
  const { bare, inString } = masks(before);
  if (inString) return stringLookup(before, bare);
  const opens: number[] = [];
  const commas: number[] = [];
  let comma = -1;
  for (let i = 0; i < bare.length; i++) {
    const c = bare[i];
    if (c === "(" || c === "[" || c === "{") {
      opens.push(i);
      commas.push(comma);
      comma = -1;
    } else if ((c === ")" || c === "]" || c === "}") && opens.length) {
      opens.pop();
      comma = commas.pop()!;
    } else if (c === ",") comma = i;
  }
  const open = opens.at(-1);
  if (open === undefined || bare[open] !== "(") return null;
  const kw = /^\s*(\w*)$/.exec(before.slice(Math.max(comma, open) + 1));
  if (!kw) return null;
  // `Q(` may sit in a query's arguments: the query is the nearest enclosing call.
  const callee = /(\w+)\s*$/.exec(bare.slice(0, open))?.[1];
  const candidates = callee === "Q" ? opens.slice(0, -1).reverse() : [open];
  const model = candidates.map((o) => (bare[o] === "(" ? queryModel(bare, o) : null)).find(Boolean);
  if (!model) return null;
  const parts = kw[1]!.split("__");
  return { model, path: parts.slice(0, -1), word: parts[parts.length - 1]! };
}

const isRelation = (f: ModelField) => f.type === "reverse" || RELATIONS.has(f.type);

/** Fields (or only relations) of the model `path` leads to, for the string arguments of query methods. */
export function fieldOptions(
  fields: Map<string, ModelField[]>,
  key: string,
  path: readonly string[],
  relationsOnly = false,
): Array<{ label: string; detail?: string; field: boolean }> {
  let current = fields.get(key);
  for (const name of path) {
    const field = current?.find((f) => f.name === name);
    current = field?.to ? fields.get(field.to) : undefined;
  }
  if (!current) return [];
  return current
    .filter((f) => !relationsOnly || isRelation(f))
    .map((f) => ({ label: f.name, detail: f.to?.split(".").pop() ?? f.type, field: true }));
}

/** What may follow `path` on model `key`: fields of the model the path leads to (and the lookups of a relation), or a field's lookups. */
export function lookupOptions(
  fields: Map<string, ModelField[]>,
  key: string,
  path: readonly string[],
): Array<{ label: string; detail?: string; field: boolean }> {
  let current = fields.get(key);
  let last: ModelField | null = null;
  for (const name of path) {
    if (!current) return [];
    last = current.find((f) => f.name === name) ?? null;
    if (!last) return [];
    current = last.to ? fields.get(last.to) : undefined;
  }
  const lookups = (names: readonly string[]) => names.map((l) => ({ label: l, field: false }));
  if (current) {
    const own = current.map((f) => ({ label: f.name, detail: f.to?.split(".").pop() ?? f.type, field: true }));
    return last ? [...own, ...lookups(RELATION_LOOKUPS)] : own;
  }
  if (!last) return [];
  if (last.to) return lookups(RELATION_LOOKUPS);
  const extra = /^Date/.test(last.type) ? DATE_LOOKUPS : [];
  const time = /^(?:DateTime|Time)Field$/.test(last.type) ? TIME_LOOKUPS : [];
  return lookups([...LOOKUPS, ...extra, ...time]);
}

/**
 * Whether a change of `path` can change the models: a models.py, a file of a `models` package,
 * or such a package's folder (renamed or moved as a whole).
 */
export const isModels = (path: string) => /\/models(?:(?:\/[^/.]+)*|(?:\/.+)?\.py)$/.test(path);

export interface ProjectModels {
  /** Fields by model key. */
  fields: Map<string, ModelField[]>;
  /** The app folder (`/p/shop`) by folder: of a models.py, of a `models` package, and the package itself. */
  apps: Map<string, string>;
}

const folder = (path: string) => path.slice(0, path.lastIndexOf("/"));
const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * The folders of the apps around a file, the closest first (`shop/models/product.py`,
 * `shop/models.py`, `shop/api/views.py` → `shop`), then the file's own.
 */
function appFolders(path: string, apps: ReadonlyMap<string, string>): string[] {
  const found: string[] = [];
  for (let dir = folder(path); dir; dir = folder(dir)) if (apps.has(dir)) found.push(apps.get(dir)!);
  return [...found, folder(path)];
}

/**
 * The classes of `models` packages without those that aren't models but have a model's name: a
 * package may hold a schema or form called like it.
 */
function packageModels(classes: readonly Model[], single: readonly Model[]): Model[] {
  const names = new Set(["Model", "AbstractUser", "AbstractBaseUser"]);
  const isModel = (m: Model) => m.fields.length > 0 || m.bases.some((b) => names.has(b.split(".").pop()!));
  const all = [...single, ...classes];
  // Until a pass finds no more: a class may come before its base.
  for (let size = 0; size !== names.size;) {
    size = names.size;
    for (const m of all) if (isModel(m)) names.add(m.name);
  }
  const taken = new Set([...single, ...classes.filter(isModel)].map((m) => m.name));
  return classes.filter((m) => isModel(m) || !taken.has(m.name));
}

const installed = (path: string) => /\/(?:site-packages|node_modules|\.venv|venv)(?:\/|$)/.test(path);

/** Project files of this name, installed packages left out. */
const named = async (name: string) =>
  (await call(commands.findFilesNamed(name))).map((p) => ipcPath(String(p))).filter((p) => !installed(p));

/** The Python files of a package, at any depth. */
async function pythonFiles(dir: string): Promise<string[]> {
  const entries = await call(commands.fsReadDir(dir)).catch(() => []);
  const found = entries.map((e) => {
    const path = `${dir}/${e.name}`;
    if (e.ignored || e.excluded || installed(path)) return [];
    if (e.kind === "dir") return pythonFiles(path);
    return path.endsWith(".py") ? [path] : [];
  });
  return (await Promise.all(found)).flat();
}

let cache: Promise<ProjectModels> | null = null;

/** The project's models (read once, until a models file changes or indexing ends). */
export function projectModels(): Promise<ProjectModels> {
  const read = (cache ??= (async () => {
    const [single, inits] = await Promise.all([named("models.py"), named("__init__.py")]);
    const packages = inits.map(folder).filter((dir) => dir.endsWith("/models"));
    const apps = new Map(single.map((p) => [folder(p), folder(p)]));
    for (const dir of packages) apps.set(folder(dir), folder(dir)).set(dir, folder(dir));
    const classesOf = async (path: string) => {
      const app = basename(appFolders(path, apps)[0]!);
      return parseModels(await call(commands.fsReadText(path)).catch(() => ""), app);
    };
    // The last class of a key is kept: the package itself after a build folder's copy of it.
    const files = new Set((await Promise.all(packages.sort((a, b) => b.length - a.length).map(pythonFiles))).flat());
    const inSingle = (await Promise.all(single.map(classesOf))).flat();
    const inPackages = (await Promise.all([...files].filter((p) => !single.includes(p)).map(classesOf))).flat();
    const models = [...inSingle, ...packageModels(inPackages, inSingle)];
    return { fields: modelFields([...new Map(models.map((m) => [m.key, m])).values()]), apps };
  })().catch(() => ({ fields: new Map<string, ModelField[]>(), apps: new Map<string, string>() })));
  // Nothing found (the index may still be building): ask again next time.
  void read.then(({ fields }) => !fields.size && cache === read && (cache = null));
  return read;
}

export const forgetModels = () => void (cache = null);

export function lookupCompletion(path: string) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    if (ctx.aborted) return null;
    const at = lookupAt(ctx.state.sliceDoc(Math.max(0, ctx.pos - 1000), ctx.pos));
    if (!at) return null;
    const { fields, apps } = await projectModels();
    const key = modelKey(fields, at.model, appFolders(ipcPath(path), apps).map(basename));
    const options = key
      ? at.string
        ? fieldOptions(fields, key, at.path, RELATION_QUERIES.has(at.string.method))
        : lookupOptions(fields, key, at.path)
      : [];
    if (ctx.aborted || !options.length) return null;
    // The whole keyword (`category__name`), so the list merges with sources completing the word.
    const prefix = at.path.map((p) => `${p}__`).join("");
    const lead = at.string?.minus ? "-" : "";
    return {
      from: ctx.pos - (lead + prefix).length - at.word.length,
      options: options.map((o) => ({
        label: lead + prefix + o.label,
        detail: o.detail,
        type: o.field ? "property" : "keyword",
        // Above the language server's names (auto-imports) at a query keyword.
        boost: 50,
      })),
    };
  };
}

export function lookupCompletionExtension(doc: EditorDocContext): Extension {
  return doc.language === "python" && !doc.virtual && !doc.readOnly
    ? EditorState.languageData.of(() => [{ openideaCompletion: lookupCompletion(doc.path) }])
    : [];
}
