/** RestTemplate / WebClient calls whose URL is one string literal; URLs built
 * from variables or concatenation need dataflow and are not followed. */
import { literal, MAX_NAVIGATION_SOURCE, VERBS, type HttpShape } from "./feign";
import { allClasses, parseSource, tokenize, type Method, type SourceFile, type Tok } from "./source";

const TEMPLATE = new Map([
  ["getForObject", "GET"],
  ["getForEntity", "GET"],
  ["headForHeaders", "HEAD"],
  ["postForObject", "POST"],
  ["postForEntity", "POST"],
  ["postForLocation", "POST"],
  ["patchForObject", "PATCH"],
  ["put", "PUT"],
  ["delete", "DELETE"],
  ["optionsForAllow", "OPTIONS"],
]);

export interface RestCall extends HttpShape {
  /** The URL literal, excluding quotes. */
  from: number;
  to: number;
  service: string | null;
}

const MAP_TYPE =
  /^(?:[\w.]*\.)?(?:Map|HashMap|LinkedHashMap|TreeMap|SortedMap|NavigableMap|ConcurrentMap|ConcurrentHashMap|Hashtable|Properties|MutableMap)(?:<.*>)?\??$/;

/**
 * Whether bare `receiver.put(…)` at `at` writes to a map: the declaration in scope (the enclosing
 * method's parameters, then the enclosing classes' fields, then top-level ones) is a JDK or Kotlin
 * map. The body naming it otherwise may declare a local or lambda parameter, so that keeps the call.
 */
function writesMap(
  file: SourceFile,
  toks: Tok[],
  at: number,
  receiver: string,
  named: Map<Method, Map<string, number>>,
) {
  const offset = toks[at]!.start;
  const around = (s: { start: number; end: number }) => s.start <= offset && offset <= s.end;
  const classes = allClasses(file)
    .filter(around)
    .sort((a, b) => b.start - a.start);
  const method = [...file.methods, ...classes.flatMap((c) => c.methods)]
    .filter(around)
    .sort((a, b) => b.start - a.start)[0];
  if (!method) return false;
  let names = named.get(method);
  if (!names) {
    names = new Map();
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i]!;
      if (t.start < method.start || t.end > method.end || t.kind !== "id" || toks[i + 1]?.text === ".") continue;
      names.set(t.text, (names.get(t.text) ?? 0) + 1);
    }
    named.set(method, names);
  }
  const param = method.params.find((p) => p.name === receiver);
  if ((names.get(receiver) ?? 0) > (param ? 1 : 0)) return false;
  const declared =
    param ??
    [...classes.flatMap((c) => [...c.fields, ...c.ctorParams]), ...file.fields].find((d) => d.name === receiver);
  return !!declared && MAP_TYPE.test(declared.type);
}

/** `HttpMethod.X` written from `from` up to the next `,` or `)`, and that index. */
function verb(toks: Tok[], from: number): [string | null, number] {
  let written = "",
    i = from;
  for (; i < toks.length && i < from + 12 && ![",", ")"].includes(toks[i]!.text); i++) written += toks[i]!.text;
  const name = /^(?:org\.springframework\.http\.)?HttpMethod\.(\w+)$/.exec(written)?.[1];
  return [name && VERBS.has(name) ? name : null, i];
}

/** Index after Kotlin's explicit type arguments (`getForObject<List<User>>`), else `at`. */
function afterTypeArgs(toks: Tok[], at: number): number {
  if (toks[at]?.text !== "<") return at;
  for (let i = at, depth = 0; i < toks.length && i < at + 32; i++) {
    if (toks[i]!.text === "<") depth++;
    else if (toks[i]!.text === ">" && !--depth) return i + 1;
  }
  return -1;
}

/** A literal sole or first argument at `toks[at]`, as a matchable call. */
function call(toks: Tok[], at: number, method: string | null): RestCall | null {
  const t = toks[at],
    value = literal(t);
  if (!method || value === null || ![",", ")"].includes(toks[at + 1]?.text ?? "")) return null;
  const url = /^(?:https?:\/\/([^/?#]*))?(\/[^?#]*)?(?:[?#].*)?$/.exec(value);
  if (!url || (url[1] === undefined && url[2] === undefined)) return null;
  const host = url[1];
  return {
    paths: [url[2] ?? "/"],
    methods: [method],
    from: t!.start + 1,
    to: t!.end - 1,
    // A bare host is a load-balanced service id; real hosts can be any service.
    service: host && /^[\w-]+$/.test(host) && host !== "localhost" ? host : null,
  };
}

export function restCalls(text: string): RestCall[] {
  if (text.length > MAX_NAVIGATION_SOURCE || !/RestTemplate|WebClient|RestClient/.test(text)) return [];
  const toks = tokenize(text);
  const result: RestCall[] = [];
  let file: SourceFile | undefined;
  const named = new Map<Method, Map<string, number>>();
  for (let i = 1; i < toks.length; i++) {
    const name = toks[i]!.text;
    if (toks[i]!.kind !== "id" || toks[i - 1]!.text !== ".") continue;
    let found: RestCall | null = null;
    // Fluent: `.get().uri("…")` or `.method(HttpMethod.X).uri("…")`.
    const [fluent, close] =
      name === "method"
        ? verb(toks, i + 2)
        : [VERBS.has(name.toUpperCase()) && name === name.toLowerCase() ? name.toUpperCase() : null, i + 2];
    if (
      fluent &&
      toks[i + 1]?.text === "(" &&
      toks
        .slice(close, close + 4)
        .map((t) => t.text)
        .join("") === ").uri("
    )
      found = call(toks, close + 4, fluent);
    else {
      const open = afterTypeArgs(toks, i + 1);
      const explicit =
        (name === "exchange" || name === "execute") && toks[open + 2]?.text === "," ? verb(toks, open + 3)[0] : null;
      const receiver = toks[i - 2];
      if (open > 0 && toks[open]?.text === "(") found = call(toks, open + 1, TEMPLATE.get(name) ?? explicit);
      if (
        found &&
        name === "put" &&
        receiver?.kind === "id" &&
        // `this.cache` or `other.cache` is a member this check does not resolve: kept.
        toks[i - 3]?.text !== "." &&
        writesMap((file ??= parseSource(text)), toks, i, receiver.text, named)
      )
        found = null;
    }
    if (found) result.push(found);
  }
  return result;
}
