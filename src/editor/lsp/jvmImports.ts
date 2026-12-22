/**
 * Which of several same-named classes a Java / Kotlin / Groovy / Scala file means, the way the
 * compiler resolves a simple name: a single-type import, then the file's own package, then an
 * on-demand import (`a.b.*`). Used when no language server answers Go to Declaration.
 */

const JVM_LANGUAGES = new Set(["java", "kotlin", "groovy", "scala"]);

export const isJvmLanguage = (language: string) => JVM_LANGUAGES.has(language);

const PACKAGE = /^\s*package\s+([\w.]+)/m;
const IMPORT = /^\s*import\s+(?!static\b)([\w.]+?)(\.\*|\._)?\s*;?\s*$/gm;

/** The package a JVM source file declares, or "" (the default package). */
export function packageOf(text: string): string {
  return PACKAGE.exec(text)?.[1] ?? "";
}

interface Imports {
  single: Set<string>;
  onDemand: string[];
}

function importsOf(text: string): Imports {
  const single = new Set<string>();
  const onDemand: string[] = [];
  for (const m of text.matchAll(IMPORT)) {
    if (m[2]) onDemand.push(m[1]!);
    else single.add(m[1]!);
  }
  return { single, onDemand };
}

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
): T[] {
  if (!isJvmLanguage(language) || candidates.length < 2) return [...candidates];
  const matches = matchImports(fromText, name, candidates, qualified);
  return matches.length ? matches : [...candidates];
}

/** Like {@link narrowByImports}, but none when the imports and the package don't name any. */
export function matchImports<T>(
  fromText: string,
  name: string,
  candidates: readonly T[],
  qualified: (candidate: T) => string | null,
): T[] {
  const { single, onDemand } = importsOf(fromText);
  const own = packageOf(fromText);
  const join = (pkg: string) => (pkg ? `${pkg}.${name}` : name);
  const named = [...single].filter((fqn) => fqn === name || fqn.endsWith(`.${name}`));
  const matching = (wanted: ReadonlySet<string>) =>
    candidates.filter((c) => {
      const fqn = qualified(c);
      return fqn !== null && wanted.has(fqn);
    });
  // A single-type import shadows the package's own classes: when it names a class the
  // candidates don't include, nothing else decides either.
  if (named.length) return matching(new Set(named));
  for (const wanted of [new Set([join(own)]), new Set(onDemand.map(join))]) {
    const matches = matching(wanted);
    if (matches.length) return matches;
  }
  return [];
}
