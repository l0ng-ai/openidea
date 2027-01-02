/** The jobs and stages of a GitLab CI/CD configuration and the places that name them, read from its YAML tree. */
import type { SyntaxNode, Tree } from "@lezer/common";

export interface Name {
  name: string;
  from: number;
  to: number;
}

/** What a scalar is quoted with; empty for a plain one. */
export type Quote = "" | "'" | '"';

export type Source = (from: number, to: number) => string;

/**
 * What a value names: a job `needs:` can wait for, any job (`extends:` and `!reference` also take
 * hidden ones, `.name`) or a stage.
 */
export type ReferenceKind = "job" | "template" | "stage";

export interface Reference extends Name {
  kind: ReferenceKind;
  /** The job that holds the reference. */
  owner: string;
  quote: Quote;
  /** The list it is an item of. */
  list: SyntaxNode | null;
}

export interface Pipeline {
  /** Jobs by name, hidden ones included. As in GitLab, the last of a name counts. */
  jobs: Map<string, Name>;
  /** `stages:`, or null when the file has none. */
  stages: Map<string, Name> | null;
}

/** Top-level keywords that are not jobs. */
const KEYWORDS = new Set([
  "after_script",
  "before_script",
  "cache",
  "default",
  "image",
  "include",
  "services",
  "spec",
  "stages",
  "variables",
  "workflow",
]);

const SCALARS = ["Literal", "QuotedLiteral"];
const LISTS = ["FlowSequence", "BlockSequence"];

/** Where jobs and stages are named, as the keys from the job down; `[]` is a list item. */
const REFERENCES: Record<string, ReferenceKind> = {
  stage: "stage",
  extends: "template",
  "extends []": "template",
  "needs []": "job",
  "needs [] job": "job",
  "rules [] needs []": "job",
  "rules [] needs [] job": "job",
  "dependencies []": "job",
  "environment on_stop": "job",
};

/** The text a quoted scalar stands for. */
function unescaped(text: string, quote: Quote): string {
  if (quote === "'") return text.replaceAll("''", "'");
  if (!quote || !text.includes("\\")) return text;
  try {
    return JSON.parse(`"${text}"`) as string;
  } catch {
    // An escape only YAML has.
    return text;
  }
}

function scalar(node: SyntaxNode, source: Source): Name & { quote: Quote } {
  const text = source(node.from, node.to);
  const quote = node.name === "QuotedLiteral" ? (text[0] as Quote) : "";
  const from = node.from + quote.length;
  // The closing quote may not be typed yet.
  const to = quote && text.length > 1 && text.endsWith(quote) ? node.to - 1 : node.to;
  return { name: unescaped(source(from, to), quote), from, to, quote };
}

/** The key of `pair`, or null when it is no scalar. */
function keyOf(pair: SyntaxNode, source: Source) {
  const key = pair.getChild("Key")?.lastChild;
  return key && SCALARS.includes(key.name) ? scalar(key, source) : null;
}

/** The value of a pair or list item without its anchor and tag. */
function valueOf(parent: SyntaxNode): SyntaxNode | null {
  let value = parent.lastChild;
  while (value && (value.name === "Anchored" || value.name === "Tagged")) value = value.lastChild;
  return value;
}

/** The names in `list`, the nodes of a sequence. */
function itemNames(list: SyntaxNode, source: Source): Name[] {
  return list.getChildren("Item").flatMap((item) => {
    const value = valueOf(item);
    return value && SCALARS.includes(value.name) ? [scalar(value, source)] : [];
  });
}

export function pipelineOf(tree: Tree, source: Source): Pipeline {
  const jobs = new Map<string, Name>();
  let stages: Pipeline["stages"] = null;
  // `spec:` is in a document of its own.
  for (const document of tree.topNode.getChildren("Document")) {
    for (const pair of document.getChild("BlockMapping")?.getChildren("Pair") ?? []) {
      const key = keyOf(pair, source);
      if (!key) continue;
      const value = valueOf(pair);
      if (key.name === "stages" && value && LISTS.includes(value.name))
        stages = new Map(itemNames(value, source).map((stage) => [stage.name, stage]));
      if (!KEYWORDS.has(key.name)) jobs.set(key.name, key);
    }
  }
  return { jobs, stages };
}

/** The job or stage named at `pos`. */
export function referenceAt(tree: Tree, pos: number, source: Source): Reference | null {
  for (const side of [1, -1] as const) {
    const node = tree.resolveInner(pos, side);
    if (!SCALARS.includes(node.name)) continue;
    const path: string[] = [];
    let list: SyntaxNode | null = null;
    let first: boolean | null = null;
    let kind: ReferenceKind | undefined;
    for (let child = node, at = node.parent; at; child = at, at = at.parent) {
      if (at.name === "Key") break;
      if (at.name === "Item") {
        // `- - a` is a list in a list.
        path.unshift("[]");
        if (!kind) list ??= at.parent;
        first ??= at.parent!.getChild("Item")!.from === at.from;
      } else if (at.name === "Tagged" && path.length === 1 && list?.from === child.from) {
        // `!reference [.job, script]`
        const tag = at.getChild("Tag");
        if (tag && source(tag.from, tag.to) === "!reference") {
          if (!first) break;
          kind = "template";
          // What follows the job are its keys.
          list = null;
        }
      } else if (at.name === "Pair") {
        const key = keyOf(at, source);
        if (!key) break;
        // A job of another pipeline or project: `{ pipeline: …, job: … }`.
        if (key.name === "job" && !path.length) {
          const others = at.parent!.getChildren("Pair").map((pair) => keyOf(pair, source)?.name);
          if (others.includes("pipeline") || others.includes("project")) break;
        }
        if (at.parent!.parent?.name === "Document") {
          if (!KEYWORDS.has(key.name)) kind ??= REFERENCES[path.join(" ")];
          if (kind) return { ...scalar(node, source), kind, owner: key.name, list: path.at(-1) === "[]" ? list : null };
          break;
        }
        path.unshift(key.name);
      }
    }
  }
  return null;
}

/** The declaration of what is named at `pos` in this file. */
export function targetAt(tree: Tree, pos: number, source: Source): Name | null {
  const reference = referenceAt(tree, pos, source);
  if (!reference) return null;
  const { jobs, stages } = pipelineOf(tree, source);
  return (reference.kind === "stage" ? stages : jobs)?.get(reference.name) ?? null;
}

/** The stages of a pipeline that has no `stages:`. */
const DEFAULT_STAGES = ["build", "test", "deploy"];

export interface NameCompletion {
  from: number;
  /** The end of the word the caret is in, which the name replaces. */
  to: number;
  quote: Quote;
  kind: ReferenceKind;
  names: string[];
}

/** The jobs or stages that can be named at `pos` of `text`. */
export function nameCompletion(parse: (text: string) => Tree, text: string, pos: number): NameCompletion | null {
  const before = text.slice(text.lastIndexOf("\n", pos - 1) + 1, pos);
  const opened = /(?:^|[\s[,{])(["'])[^"']*$/.exec(before)?.[1] ?? "";
  // In quotes that end on this line the name may have spaces.
  const quoted = opened && new RegExp(`^[^"'\\n,[\\]{}]*(?=${opened}(?:[\\s,\\]}]|$))`).exec(text.slice(pos));
  const word = (quoted || /^[^\s,[\]{}"']*/.exec(text.slice(pos))!)[0].length;
  const after = text.slice(pos + word);
  const closed = opened && after.startsWith(opened) ? opened : "";
  // An unclosed quote or `[` takes the rest of the file, so each is also tried closed after the word.
  for (const missing of new Set(["", `${closed}]`, opened, `${opened}]`])) {
    // A name at the caret gives the place a node, also where nothing is typed yet.
    const rest = missing ? after.slice(closed.length) : after;
    const edited = `${text.slice(0, pos)}x${text.slice(pos, pos + word)}${missing}${rest}`;
    const source: Source = (from, to) => edited.slice(from, to);
    const tree = parse(edited);
    const reference = referenceAt(tree, pos, source);
    if (!reference || !isClosed(tree, pos, reference, source)) continue;
    // Outside a list the `]` has become part of the name.
    if (missing.endsWith("]") && reference.name.includes("]")) continue;
    const { from, kind, owner, quote } = reference;
    // With the caret after a word, what follows may be the next item of a list without its comma yet.
    const inWord = /^[\p{L}\p{N}_]/u.test(text.slice(pos));
    const to = inWord ? pos + /^.*/.exec(source(pos + 1, reference.to))![0].length : pos;
    const { jobs, stages } = pipelineOf(tree, source);
    const others = reference.list ? itemNames(reference.list, source).filter((item) => item.from !== from) : [];
    const listed = others.map((item) => item.name);
    const names =
      kind === "stage"
        ? [".pre", ...(stages?.keys() ?? DEFAULT_STAGES), ".post"]
        : [...jobs.keys()].filter((name) => name !== owner && (kind === "template" || !name.startsWith(".")));
    return { from, to, quote, kind, names: [...new Set(names)].filter((name) => !listed.includes(name)) };
  }
  return null;
}

/** Whether the quotes and lists around `reference` end where they should: none ran on into the text after them. */
function isClosed(tree: Tree, pos: number, { from, to, quote }: Reference, source: Source): boolean {
  if (source(from, pos).includes("\n")) return false;
  if (quote && (source(from, to).includes("\n") || !/^["'](?:[\s,\]}]|$)/.test(source(to, to + 2)))) return false;
  for (let node: SyntaxNode | null = tree.resolveInner(pos, 1); node; node = node.parent) {
    if (node.name === "FlowSequence" && !node.getChild("]")) return false;
    if (node.name === "FlowMapping" && node.getChild("{") && !node.getChild("}")) return false;
  }
  return true;
}

/** `name` as the text of a scalar in `quote`; a plain one gets quotes where YAML would read it as something else. */
export function yamlScalar(name: string, quote: Quote = ""): string {
  if (quote === '"') return JSON.stringify(name).slice(1, -1);
  if (quote) return name.replaceAll("'", "''");
  const plain =
    /^[^\s\-?:,[\]{}#&*!|>'"%@`]/.test(name) &&
    !/[,[\]{}]|:(?=\s|$)|\s#|\s$/.test(name) &&
    !/^(?:[-+.\d][\d_.:eE+-]*|\+?0(?:[xo][\da-f_]+|b[01_]+)|\+?\.inf|\.nan)$/i.test(name) &&
    !/^(?:true|false|yes|no|on|off|null|~)$/i.test(name);
  return plain ? name : `'${name.replaceAll("'", "''")}'`;
}
