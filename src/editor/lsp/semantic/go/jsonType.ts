/** A Go type that encoding/json decodes a JSON sample into, laid out as gofmt does. */

type Json =
  | { kind: "null" | "bool" | "string" }
  | { kind: "number"; text: string }
  | { kind: "array"; items: Json[] }
  | { kind: "object"; members: [key: string, value: Json][] };

const TOKEN = /[ \t\r\n]*("|-?\d[\d.eE+-]*|[{}[\],:]|true|false|null)/y;

/** Reads JSON that `JSON.parse` accepts, keeping what it drops: member order, repeated keys and how numbers are written. */
function readJson(text: string): Json {
  let at = 0;
  const next = () => {
    TOKEN.lastIndex = at;
    const token = TOKEN.exec(text)![1]!;
    at = TOKEN.lastIndex;
    if (token !== '"') return token;
    // By hand: WebKit gives up matching a string of a megabyte with a regular expression.
    const start = at - 1;
    while (text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
    return text.slice(start, ++at);
  };
  const value = (token: string): Json => {
    if (token === "{") {
      const members: [string, Json][] = [];
      for (let key = next(); key !== "}"; key = next()) {
        if (key === ",") continue;
        next(); // the colon
        members.push([JSON.parse(key) as string, value(next())]);
      }
      return { kind: "object", members };
    }
    if (token === "[") {
      const items: Json[] = [];
      for (let item = next(); item !== "]"; item = next()) if (item !== ",") items.push(value(item));
      return { kind: "array", items };
    }
    if (token[0] === '"') return { kind: "string" };
    if (token === "null") return { kind: "null" };
    return token === "true" || token === "false" ? { kind: "bool" } : { kind: "number", text: token };
  };
  return value(next());
}

/** Everything seen at one place of the sample: the values of a field in all the objects of an array, say. */
interface Shape {
  kinds: Set<Json["kind"]>;
  /** Integers seen, or `float` once a number isn't one. */
  float: boolean;
  min: bigint;
  max: bigint;
  /** Elements of the arrays. */
  items?: Shape;
  objects: number;
  fields: Map<string, { shape: Shape; seenIn: number }>;
}

const newShape = (): Shape => ({
  kinds: new Set(),
  float: false,
  min: 0n,
  max: 0n,
  objects: 0,
  fields: new Map(),
});

function add(shape: Shape, json: Json): void {
  shape.kinds.add(json.kind);
  if (json.kind === "number") {
    if (!/^-?\d+$/.test(json.text)) shape.float = true;
    else {
      const value = BigInt(json.text);
      if (value < shape.min) shape.min = value;
      if (value > shape.max) shape.max = value;
    }
  } else if (json.kind === "array") {
    shape.items ??= newShape();
    for (const item of json.items) add(shape.items, item);
  } else if (json.kind === "object") {
    shape.objects++;
    const seen = new Set<string>();
    for (const [key, value] of json.members) {
      let field = shape.fields.get(key);
      if (!field) shape.fields.set(key, (field = { shape: newShape(), seenIn: 0 }));
      if (!seen.has(key)) field.seenIn++;
      seen.add(key);
      add(field.shape, value);
    }
  }
}

function numberType({ float, min, max }: Shape): string {
  if (float) return "float64";
  if (min >= -(2n ** 31n) && max < 2n ** 31n) return "int";
  if (min >= -(2n ** 63n) && max < 2n ** 63n) return "int64";
  return min >= 0n && max < 2n ** 64n ? "uint64" : "float64";
}

/** The names encoding/json reads from a tag; any other key can only be a map key. */
const TAG_NAME = /^[\p{L}\p{Nd}!#$%&()*+\-./:;<=>?@[\]^_{|}~ ]+$/u;

/** https://go.dev/wiki/CodeReviewComments#initialisms, the list golint checks. */
const INITIALISMS = new Set(
  (
    "ACL API ASCII CPU CSS DNS EOF GUID HTML HTTP HTTPS ID IP JSON LHS QPS RAM RHS RPC SLA SMTP SQL SSH TCP TLS TTL " +
    "UDP UI UID UUID URI URL UTF8 VM XML XMPP XSRF XSS"
  ).split(" "),
);

function fieldName(key: string): string {
  const words = key
    .replace(/[^\p{L}\p{Nd}]+/gu, " ")
    .replace(/([\p{Ll}\p{Nd}])(?=\p{Lu})/gu, "$1 ")
    .replace(/(\p{Lu})(?=\p{Lu}\p{Ll})/gu, "$1 ")
    .trim()
    .split(" ");
  const shouting = words.length > 1 && !/\p{Ll}/u.test(key);
  const name = words
    .map((word) => {
      const upper = word.toUpperCase();
      if (INITIALISMS.has(upper)) return upper;
      const [first = "", ...rest] = word;
      return first.toUpperCase() + (shouting ? rest.join("").toLowerCase() : rest.join(""));
    })
    .join("")
    // Changing the case can add a combining mark ("İ" → "i̇"), which Go doesn't allow in a name.
    .replace(/[^\p{L}\p{Nd}]/gu, "");
  // Only a name that starts with an upper-case letter is exported, and encoding/json skips the others.
  return /^\p{Lu}/u.test(name) ? name : `X${name}`;
}

const width = (text: string) => [...text].length;

function goType(shape: Shape, indent: string): string {
  const kinds = [...shape.kinds].filter((kind) => kind !== "null");
  if (kinds.length !== 1) return "any";
  const pointer = shape.kinds.has("null") ? "*" : "";
  switch (kinds[0]!) {
    case "array":
      return `[]${goType(shape.items!, indent)}`;
    case "object":
      break;
    case "number":
      return pointer + numberType(shape);
    default:
      return pointer + kinds[0]!;
  }
  if (!shape.fields.size) return "map[string]any";
  if ([...shape.fields.keys()].some((key) => !TAG_NAME.test(key))) {
    const values = newShape();
    for (const { shape: value } of shape.fields.values()) merge(values, value);
    return `map[string]${goType(values, indent)}`;
  }
  return `${pointer}struct {\n${structFields(shape, `${indent}\t`)}${indent}}`;
}

function merge(into: Shape, from: Shape): void {
  for (const kind of from.kinds) into.kinds.add(kind);
  into.float ||= from.float;
  if (from.min < into.min) into.min = from.min;
  if (from.max > into.max) into.max = from.max;
  if (from.items) merge((into.items ??= newShape()), from.items);
  into.objects += from.objects;
  for (const [key, { shape, seenIn }] of from.fields) {
    let field = into.fields.get(key);
    if (!field) into.fields.set(key, (field = { shape: newShape(), seenIn: 0 }));
    field.seenIn += seenIn;
    merge(field.shape, shape);
  }
}

function structFields(shape: Shape, indent: string): string {
  const used = new Set<string>();
  const rows = [...shape.fields].map(([key, field]) => {
    const base = fieldName(key);
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base}${n}`;
    used.add(name);
    const optional = field.seenIn < shape.objects ? ",omitempty" : "";
    // `json:"-"` alone would leave the field out.
    const tag = `\`json:"${key === "-" && !optional ? "-," : key}${optional}"\``;
    return { name, type: goType(field.shape, indent), tag };
  });
  let out = "";
  // gofmt aligns the fields up to and including the first one that takes several lines.
  for (let start = 0; start < rows.length;) {
    const multiline = rows.findIndex((row, i) => i >= start && row.type.includes("\n"));
    const section = rows.slice(start, multiline < 0 ? undefined : multiline + 1);
    const names = Math.max(...section.map(({ name }) => width(name)));
    const types = Math.max(...section.map(({ type }) => (type.includes("\n") ? 0 : width(type))));
    for (const { name, type, tag } of section) {
      const padding = type.includes("\n") ? "" : " ".repeat(types - width(type));
      out += `${indent}${name}${" ".repeat(names - width(name))} ${type}${padding} ${tag}\n`;
    }
    start += section.length;
  }
  return out;
}

/**
 * `type <name> …` for a JSON object or array.
 * @throws SyntaxError when `text` isn't JSON
 * @returns null for a bare string, number, boolean or null
 */
export function goTypeFromJson(text: string, name: string): string | null {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null) return null;
  const shape = newShape();
  add(shape, readJson(text));
  return `type ${name} ${goType(shape, "")}`;
}

const KEYWORDS = new Set(
  (
    "break case chan const continue default defer else fallthrough for func go goto if import interface map package " +
    "range return select struct switch type var"
  ).split(" "),
);

export function isGoTypeName(name: string): boolean {
  return /^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(name) && name !== "_" && !KEYWORDS.has(name);
}
