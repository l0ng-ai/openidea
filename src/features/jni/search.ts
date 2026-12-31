/** Resolves a JNI symbol to a location in the opposite language. The IDE's
 * symbol index is tried first; a literal/regex text search is the fallback,
 * because mangled `Java_...` names are scored badly by fuzzy symbol search. */
import type { FileMatches } from "@/bindings";
import { call, commands, nextRequestId, type Location } from "@/platform/ipc";
import { streamSearch } from "@/platform/textSearch";
import { jniImplementations } from "./names";

const CPP_FILE = /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx)$/i;
const JAVA_FILE = /\.java$/i;
const CPP_INCLUDE = ["*.c", "*.cc", "*.cpp", "*.cxx", "*.h", "*.hh", "*.hpp", "*.hxx"];

export interface JniTarget extends Location {
  name?: string;
}

let cache = new Map<string, JniTarget[]>();

/** `find` calls `incomplete` when a search failed: its targets are used once, not kept. */
async function cached(key: string, find: (incomplete: () => void) => Promise<JniTarget[]>): Promise<JniTarget[]> {
  // A search still running when files change writes to the map that was dropped.
  const current = cache;
  const hit = current.get(key);
  if (hit) return hit;
  let complete = true;
  const targets = await find(() => (complete = false));
  if (complete) {
    if (current.size > 256) current.clear();
    current.set(key, targets);
  }
  return targets;
}

export function invalidateJniCache() {
  cache = new Map();
}

async function fromSymbols(
  query: string,
  files: RegExp,
  exact: string | null,
  limit: number,
  incomplete: () => void,
): Promise<JniTarget[]> {
  const matches = await call(commands.findSymbols(query, "all", limit)).catch(() => {
    incomplete();
    return [];
  });
  return matches
    .filter((match) => files.test(match.path) && (!exact || match.name === exact))
    .slice(0, limit)
    .map((match) => ({ path: match.path, range: match.range, name: match.name }));
}

async function fromText(
  pattern: string,
  include: string[],
  limit: number,
  incomplete: () => void,
  accept?: (path: string) => boolean,
): Promise<JniTarget[]> {
  const found: FileMatches[] = [];
  const summary = await streamSearch(
    nextRequestId(),
    {
      pattern,
      isRegex: true,
      caseSensitive: true,
      wholeWord: false,
      include,
      exclude: [],
      scope: { kind: "project" },
      maxMatches: limit,
    },
    (file) => found.push(file),
  ).catch(() => null);
  if (!summary || summary.cancelled) incomplete();
  const out: JniTarget[] = [];
  for (const file of found) {
    if (accept && !accept(file.path)) continue;
    for (const match of file.matches) {
      for (const range of match.ranges) {
        out.push({
          path: file.path,
          range: {
            start: { line: match.line, col: match.textOffset + range[0] },
            end: { line: match.line, col: match.textOffset + range[1] },
          },
        });
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

/** Java `native` method → its `Java_...` implementation in C/C++, or those of all its overloads. */
export function findCppTargets(symbol: string): Promise<JniTarget[]> {
  return cached(`cpp:${symbol}`, async (incomplete) => {
    const fromIndex = await fromSymbols(symbol, CPP_FILE, symbol, 100, incomplete);
    if (fromIndex.length) return fromIndex;
    return fromText(jniImplementations(symbol), CPP_INCLUDE, 50, incomplete);
  });
}

/** `Java_pkg_Class_method` → the Java `native` declaration. */
export function findJavaTargets(fqn: string, method: string): Promise<JniTarget[]> {
  return cached(`java:${fqn}.${method}`, async (incomplete) => {
    const parts = fqn.split(".");
    const outerType = parts.at(-1)!.split("$")[0]!;
    const suffix = `/${outerType}.java`;
    const inClass = (path: string) => path.replace(/\\/g, "/").endsWith(suffix);
    const fromIndex = (await fromSymbols(method, JAVA_FILE, method, 300, incomplete)).filter((target) =>
      inClass(target.path),
    );
    if (fromIndex.length) return fromIndex;
    const name = method.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return fromText(`\\bnative\\b[^\\n;{}]*\\b${name}\\s*\\(`, ["*.java"], 100, incomplete, inClass);
  });
}
