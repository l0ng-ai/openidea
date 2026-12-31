/**
 * Which of several same-named classes a Java / Kotlin / Groovy / Scala file means, the way the
 * compiler resolves a simple name: a single-type import, then the file's own package, then an
 * on-demand import (`a.b.*`). Used when no language server answers Go to Declaration.
 */

const JVM_LANGUAGES = new Set(["java", "kotlin", "groovy", "scala"]);

export const isJvmLanguage = (language: string) => JVM_LANGUAGES.has(language);

const PACKAGE = /^\s*package\s+([\p{L}\p{M}\p{N}_$.]+)/mu;
/** An import's clauses; Scala's `{…}` selectors may span lines. */
const IMPORT = /^[ \t]*import[ \t]+(?!static\b)((?:[^\n;{]|\{[^{}]*\})+)/gm;
const CLAUSES = /(?:[^,{]|\{[^{}]*\})+/g;
/** Strings are matched too, so that `"libs/*.jar"` doesn't open a comment. */
const COMMENT_OR_STRING = /"(?:[^"\\\n]|\\.)*"|\/\/.*|\/\*[^]*?\*\//g;
/** `a.b.C`, `a.b.C as D`, `a.b.*`, `a.b._` or `a.b.{…}`. */
const CLAUSE = /^([\p{L}\p{M}\p{N}_$.]+?)(?:\.([*_])|\.\{([^}]*)\}|\s+as\s+([\p{L}\p{M}\p{N}_$]+))?$/u;
const SELECTOR = /^([\p{L}\p{M}\p{N}_$]+)(?:\s*(?:=>|\bas\b)\s*([\p{L}\p{M}\p{N}_$]+))?$/u;

/** The package a JVM source file declares, or "" (the default package). */
export function packageOf(text: string): string {
  return PACKAGE.exec(text)?.[1] ?? "";
}

interface SingleImport {
  fqn: string;
  /** What the file calls the class: its own name unless the import renames it ("_" hides it). */
  name: string;
  from: number;
  to: number;
}

interface Imports {
  single: SingleImport[];
  /** `except`: the names a Scala import renames or hides next to its wildcard. */
  onDemand: { pkg: string; except: string[] }[];
}

const simpleName = (fqn: string) => fqn.slice(fqn.lastIndexOf(".") + 1);

function importsOf(text: string): Imports {
  const single: SingleImport[] = [];
  const onDemand: Imports["onDemand"] = [];
  const code = text.replace(COMMENT_OR_STRING, (m) => (m[0] === '"' ? m : m.replace(/[^\n]/g, " ")));
  for (const statement of code.matchAll(IMPORT)) {
    const start = statement.index + statement[0].length - statement[1]!.length;
    for (const clause of statement[1]!.matchAll(CLAUSES)) {
      const m = CLAUSE.exec(clause[0].trim());
      if (!m) continue;
      const [, path, wildcard, selectors, alias] = m;
      const from = start + clause.index;
      if (wildcard) onDemand.push({ pkg: path!, except: [] });
      else if (selectors === undefined)
        single.push({ fqn: path!, name: alias ?? simpleName(path!), from, to: from + clause[0].length });
      else {
        const except: string[] = [];
        let all = false;
        for (const selector of selectors.matchAll(/[^,]+/g)) {
          const [, name, renamed] = SELECTOR.exec(selector[0].trim()) ?? [];
          if (!name || name === "_") {
            all ||= /^[*_]$/.test(selector[0].trim());
            continue;
          }
          if (renamed) except.push(name);
          const at = from + clause[0].indexOf("{") + 1 + selector.index;
          single.push({ fqn: `${path}.${name}`, name: renamed ?? name, from: at, to: at + selector[0].length });
        }
        if (all) onDemand.push({ pkg: path!, except });
      }
    }
  }
  return { single, onDemand };
}

/**
 * The fully qualified names the single-type imports of `text` give the simple `name`. For a name
 * written in an import, at `offset`, that import decides, also by the name it renames.
 */
export function importedNames(text: string, name: string, offset?: number): string[] {
  const { single } = importsOf(text);
  if (offset === undefined) return single.filter((i) => i.name === name).map((i) => i.fqn);
  const own = (i: SingleImport) => simpleName(i.fqn) === name;
  const here = single.find((i) => i.from <= offset && offset <= i.to && (i.name === name || own(i)));
  return (here ? [here] : single.filter((i) => i.name === name && own(i))).map((i) => i.fqn);
}

/** The names the classes imported as `name` are declared with. */
export const declaredNames = (imported: readonly string[], name: string) =>
  imported.length ? [...new Set(imported.map(simpleName))] : [name];

/**
 * The candidates `fromText` refers to by the simple `name`, by their fully qualified names
 * (`qualified(c)`, null when unknown); all of them when the file's imports and package don't
 * single any out, or the language isn't a JVM one.
 */
export function narrowByImports<T>(
  language: string,
  fromText: string,
  name: string,
  candidates: readonly T[],
  qualified: (candidate: T) => string | null,
  imported?: readonly string[],
): T[] {
  if (!isJvmLanguage(language) || candidates.length < 2) return [...candidates];
  const matches = matchImports(fromText, name, candidates, qualified, imported);
  return matches.length ? matches : [...candidates];
}

/** Like {@link narrowByImports}, but none when the imports and the package don't name any. */
export function matchImports<T>(
  fromText: string,
  name: string,
  candidates: readonly T[],
  qualified: (candidate: T) => string | null,
  imported: readonly string[] = importedNames(fromText, name),
): T[] {
  const own = packageOf(fromText);
  const join = (pkg: string) => (pkg ? `${pkg}.${name}` : name);
  const matching = (wanted: ReadonlySet<string>) =>
    candidates.filter((c) => {
      const fqn = qualified(c);
      return fqn !== null && wanted.has(fqn);
    });
  // A single-type import shadows the package's own classes: when it names a class the
  // candidates don't include, nothing else decides either.
  if (imported.length) return matching(new Set(imported));
  const onDemand = importsOf(fromText).onDemand.filter((i) => !i.except.includes(name));
  for (const wanted of [new Set([join(own)]), new Set(onDemand.map((i) => join(i.pkg)))]) {
    const matches = matching(wanted);
    if (matches.length) return matches;
  }
  return [];
}

const RECEIVER = /(?:^|[^\p{L}\p{N}_$.\s]|\bthis\s*\.)\s*([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:\?|!!)?\.\s*$/u;
/** Words that stand where a type would: `return service;`, `val service = …`. */
const NOT_TYPES =
  /^(?:return|throw|new|else|case|assert|yield|in|is|as|do|package|import|instanceof|goto|extends|implements)$/;
const INFERRED = /^(?:var|val|def|final|lateinit|lazy)$/;

/**
 * Simple names of the classes that the variable before `.` at `offset` is declared with anywhere in
 * the file (`service.` → `Service`), or the class itself (`Service.`). Null when the file doesn't tell.
 */
export function receiverTypes(language: string, text: string, offset: number): string[] | null {
  const receiver = RECEIVER.exec(text.slice(Math.max(0, offset - 300), offset))?.[1];
  if (!receiver || receiver === "this" || receiver === "super") return null;
  const code = text.replace(COMMENT_OR_STRING, (m) => m.replace(/[^\n]/g, " "));
  const name = receiver.replaceAll("$", "\\$");
  const types = new Set<string>();
  const before = new RegExp(
    `(?:^|[^\\p{L}\\p{N}_$.])((?:[\\p{L}_$][\\p{L}\\p{N}_$]*\\.)*[\\p{L}_$][\\p{L}\\p{N}_$]*)(?:<[^;(){}=]*>)?\\s+${name}\\s*(?=[;=,):])`,
    "gu",
  );
  for (const m of code.matchAll(before)) {
    const type = simpleName(m[1]!);
    if (NOT_TYPES.test(type)) continue;
    // `val service: Service` says it below; `var service = …` doesn't.
    if (INFERRED.test(type)) {
      if (/^\s*:/.test(code.slice(m.index + m[0].length))) continue;
      return null;
    }
    types.add(type);
  }
  // Java's `for (Order o : orders)` names no type there.
  if (language !== "java") {
    const after = new RegExp(`(?:^|[^\\p{L}\\p{N}_$.])${name}\\s*:\\s*([\\p{L}_$][\\p{L}\\p{N}_$.]*)`, "gu");
    for (const m of code.matchAll(after)) types.add(simpleName(m[1]!));
  }
  if (types.size) return [...types];
  return /^\p{Lu}/u.test(receiver) ? [receiver] : null;
}
