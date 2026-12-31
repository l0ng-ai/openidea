/**
 * Generate (⌘N) in a PHP class or trait: a constructor for the chosen properties, getters and
 * setters, and a list of the magic methods to implement. The servers PHP projects run (Intelephense)
 * offer no code actions, so the entries come from the syntax tree.
 */
import { indentUnit, syntaxTree } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { tx } from "@/platform/i18n";
import { showHint } from "../../hint";
import { chooseMembers } from "../../memberChooser";
import type { GenerateEntry } from "../languages";

export interface PhpProperty {
  /** Without the `$`. */
  name: string;
  /** The declared type as written (`?string`, `int|null`), or null. */
  type: string | null;
  readonly: boolean;
  /** Declared as a constructor parameter (`private string $x`). */
  promoted: boolean;
  /** The property's declaration, or the parameter that declares it. */
  node: SyntaxNode;
  /** Its name in the declaration. */
  variable: SyntaxNode;
}

export interface PhpClass {
  node: SyntaxNode;
  name: string;
  body: SyntaxNode;
  properties: PhpProperty[];
  /** Lower-case names of the methods the class declares. */
  methods: Set<string>;
  hasConstructor: boolean;
}

const MODIFIERS = new Set(["Attributes", "Visibility", "static", "readonly", "var", "final", "abstract"]);
const CLASSES = new Set(["ClassDeclaration", "TraitDeclaration"]);

/** `readonly class A`, whose properties all are. The grammar does not know the modifier. */
function readonlyClass(view: EditorView, node: SyntaxNode): boolean {
  const keyword = node.getChild("class");
  if (!keyword) return false;
  const before = view.state.sliceDoc(Math.max(0, keyword.from - 100), keyword.from);
  return /(?:^|[\s\]}])readonly(?:\s+(?:final|abstract))*\s+$/i.test(before);
}

/** The class or trait around `pos`, with its instance properties and method names; none in an anonymous class. */
export function phpClassAt(view: EditorView, pos = view.state.selection.main.head): PhpClass | null {
  const doc = view.state.doc;
  let node: SyntaxNode | null = syntaxTree(view.state).resolveInner(pos, -1);
  while (node && !CLASSES.has(node.name)) {
    if (node.name === "DeclarationList" && !CLASSES.has(node.parent?.name ?? "")) return null;
    node = node.parent;
  }
  const body = node?.getChild("DeclarationList");
  if (!node || !body) return null;
  const allReadonly = readonlyClass(view, node);
  const properties: PhpProperty[] = [];
  const methods = new Set<string>();
  const typeOf = (from: number, to: number) => doc.sliceString(from, to).trim() || null;
  for (let m = body.firstChild; m; m = m.nextSibling) {
    if (m.name === "PropertyDeclaration") {
      const first = m.getChild("VariableDeclarator");
      if (!first || m.getChild("static")) continue;
      let typeFrom = -1;
      for (let c = m.firstChild; c && c.from < first.from; c = c.nextSibling)
        if (!MODIFIERS.has(c.name) && typeFrom < 0) typeFrom = c.from;
      const type = typeFrom < 0 ? null : typeOf(typeFrom, first.from);
      for (let d = m.firstChild; d; d = d.nextSibling) {
        const name = d.name === "VariableDeclarator" ? d.getChild("VariableName") : null;
        if (name)
          properties.push({
            name: doc.sliceString(name.from, name.to).replace(/^\$/, ""),
            type,
            readonly: allReadonly || !!m.getChild("readonly"),
            promoted: false,
            node: m,
            variable: name,
          });
      }
    } else if (m.name === "MethodDeclaration") {
      const name = m.getChild("Name");
      if (name) methods.add(doc.sliceString(name.from, name.to).toLowerCase());
      if (name && doc.sliceString(name.from, name.to).toLowerCase() === "__construct")
        for (let p = m.getChild("ParamList")?.firstChild ?? null; p; p = p.nextSibling) {
          const variable = p.name === "PropertyParameter" ? p.getChild("VariableName") : null;
          if (!variable) continue;
          let typeFrom = -1;
          for (let c = p.firstChild; c && c.from < variable.from; c = c.nextSibling)
            if (!MODIFIERS.has(c.name) && typeFrom < 0) typeFrom = c.from;
          properties.push({
            name: doc.sliceString(variable.from, variable.to).replace(/^\$/, ""),
            type: typeFrom < 0 ? null : typeOf(typeFrom, variable.from),
            readonly: allReadonly || !!p.getChild("readonly"),
            promoted: true,
            node: p,
            variable,
          });
        }
    }
  }
  const name = node.getChild("Name");
  return {
    node,
    name: name ? doc.sliceString(name.from, name.to) : "",
    body,
    properties,
    methods,
    hasConstructor: methods.has("__construct"),
  };
}

/** `first_name` → `FirstName`. */
function pascal(name: string): string {
  return name
    .split("_")
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join("");
}

const isBool = (type: string | null) => !!type && /^\??bool(ean)?$/i.test(type.trim());

const getterName = (p: PhpProperty) =>
  isBool(p.type) ? (/^is[A-Z]/.test(p.name) ? p.name : `is${pascal(p.name)}`) : `get${pascal(p.name)}`;
const setterName = (p: PhpProperty) => `set${pascal(p.name.replace(/^is(?=[A-Z])/, ""))}`;

type Block = (indent: string, unit: string) => string;

const method =
  (head: string, body: readonly string[]): Block =>
  (indent, unit) =>
    [`${indent}${head}`, `${indent}{`, ...body.map((l) => (l ? `${indent}${unit}${l}` : "")), `${indent}}`].join("\n");

const constructorBlock = (fields: readonly PhpProperty[]): Block =>
  method(
    `public function __construct(${fields.map((f) => `${f.type ? `${f.type} ` : ""}$${f.name}`).join(", ")})`,
    fields.map((f) => `$this->${f.name} = $${f.name};`),
  );

const getterBlock = (p: PhpProperty): Block =>
  method(`public function ${getterName(p)}()${p.type ? `: ${p.type}` : ""}`, [`return $this->${p.name};`]);

const setterBlock = (p: PhpProperty): Block =>
  method(`public function ${setterName(p)}(${p.type ? `${p.type} ` : ""}$${p.name}): void`, [
    `$this->${p.name} = $${p.name};`,
  ]);

const fluentSetterBlock = (p: PhpProperty): Block =>
  method(`public function ${setterName(p)}(${p.type ? `${p.type} ` : ""}$${p.name}): self`, [
    `$this->${p.name} = $${p.name};`,
    "",
    "return $this;",
  ]);

export type PhpAccessor = "getter" | "setter" | "fluentSetter";

const ACCESSORS = { getter: getterBlock, setter: setterBlock, fluentSetter: fluentSetterBlock };

/** Whether `cls` can still get `accessor` for `p`. */
export function lacksAccessor(cls: PhpClass, p: PhpProperty, accessor: PhpAccessor): boolean {
  if (accessor === "getter") return !cls.methods.has(getterName(p).toLowerCase());
  return !p.readonly && !cls.methods.has(setterName(p).toLowerCase());
}

export function addAccessors(view: EditorView, cls: PhpClass, p: PhpProperty, accessors: readonly PhpAccessor[]) {
  insertBlocks(
    view,
    cls,
    accessors.map((accessor) => ACCESSORS[accessor](p)),
  );
}

interface MagicMethod {
  name: string;
  /** Parameters and return type, as shown and inserted. */
  signature: string;
  body: readonly string[];
  static?: boolean;
}

/** The magic methods PHP calls itself, with the signatures PHP 8 gives them. */
const MAGIC_METHODS: readonly MagicMethod[] = [
  { name: "__construct", signature: "()", body: [] },
  { name: "__destruct", signature: "()", body: [] },
  { name: "__call", signature: "(string $name, array $arguments): mixed", body: ["return null;"] },
  { name: "__callStatic", signature: "(string $name, array $arguments): mixed", body: ["return null;"], static: true },
  { name: "__get", signature: "(string $name): mixed", body: ["return null;"] },
  { name: "__set", signature: "(string $name, mixed $value): void", body: [] },
  { name: "__isset", signature: "(string $name): bool", body: ["return false;"] },
  { name: "__unset", signature: "(string $name): void", body: [] },
  { name: "__sleep", signature: "(): array", body: ["return [];"] },
  { name: "__wakeup", signature: "(): void", body: [] },
  { name: "__serialize", signature: "(): array", body: ["return [];"] },
  { name: "__unserialize", signature: "(array $data): void", body: [] },
  { name: "__toString", signature: "(): string", body: ["return '';"] },
  { name: "__invoke", signature: "(): mixed", body: ["return null;"] },
  { name: "__set_state", signature: "(array $properties): object", body: ["return new static();"], static: true },
  { name: "__clone", signature: "(): void", body: [] },
  { name: "__debugInfo", signature: "(): ?array", body: ["return [];"] },
];

const magicBlock = (m: MagicMethod): Block =>
  method(`public ${m.static ? "static " : ""}function ${m.name}${m.signature}`, m.body);

/** Cut short by the end of the text, or by syntax the grammar does not know (`private(set)`). */
function unfinished(member: SyntaxNode): boolean {
  let node: SyntaxNode | null = member;
  while (node && !node.type.isError) node = node.lastChild;
  return !!node;
}

/**
 * Inserts `blocks` into the body of `cls`: after its last member, or with `beforeMethods` after
 * the last member that precedes its first method and that method's comments (the constructor goes
 * with the properties). What follows on the same line moves to a line of its own.
 */
function insertBlocks(view: EditorView, cls: PhpClass, blocks: readonly Block[], beforeMethods = false) {
  const doc = view.state.doc;
  const unit = view.state.facet(indentUnit) || "    ";
  const classIndent = /^\s*/.exec(doc.lineAt(cls.node.from).text)![0];
  const lineBefore = (pos: number) => doc.sliceString(doc.lineAt(pos).from, pos);
  const lineAfter = (pos: number) => doc.sliceString(pos, doc.lineAt(pos).to);
  const members: SyntaxNode[] = [];
  for (let m = cls.body.firstChild; m; m = m.nextSibling) if (m.name !== "{" && m.name !== "}") members.push(m);
  const ownLine = members.find((m) => !m.type.isError && !lineBefore(m.from).trim());
  const indent = ownLine ? lineBefore(ownLine.from) : classIndent + unit;
  const text = blocks.map((b) => b(indent, unit)).join("\n\n");
  const firstMethod = beforeMethods ? members.findIndex((m) => m.name === "MethodDeclaration") : -1;
  let count = firstMethod < 0 ? members.length : firstMethod;
  for (; count; count--) {
    const m = members[count - 1]!;
    // The `;` in `function f() {};` is an error too, but stays with the method.
    if (unfinished(m) && doc.sliceString(m.from, m.to) !== ";") continue;
    const below = members[count];
    if (!below || !m.name.endsWith("Comment")) break;
    // A comment that ends the line of a member belongs to it, unless it is the docblock of what the next line starts.
    const docblock =
      doc.sliceString(m.from, m.from + 3) === "/**" &&
      !below.name.endsWith("Comment") &&
      doc.lineAt(below.from).number === doc.lineAt(m.to).number + 1;
    if (!docblock && lineBefore(m.from).trim() && !lineAfter(m.to).trim()) break;
  }
  const last = members[count - 1];
  const from = last?.to ?? cls.body.firstChild!.to;
  const rest = lineAfter(from);
  const next = rest.trimStart();
  const close = cls.body.getChild("}");
  const to = next ? from + rest.length - next.length : from;
  let after = !last && members.length ? "\n" : "";
  if (next) after = to === close?.from ? `\n${classIndent}` : `\n\n${indent}`;
  view.dispatch({
    changes: { from, to, insert: `${last ? "\n\n" : "\n"}${text}${after}` },
    userEvent: "input.complete",
    scrollIntoView: true,
  });
}

const detail = (p: PhpProperty) => (p.type ? `: ${p.type}` : undefined);

/** The properties the class declares come first, then the constructor's promoted parameters. */
async function chooseProperties(view: EditorView, cls: PhpClass, title: string, candidates: readonly PhpProperty[]) {
  const ordered = [...candidates.filter((p) => !p.promoted), ...candidates.filter((p) => p.promoted)];
  const ids = await chooseMembers(view, {
    title,
    members: ordered.map((p, i) => ({
      id: String(i),
      label: `$${p.name}`,
      detail: detail(p),
      icon: "field",
      group: p.promoted ? "__construct" : cls.name,
      groupIcon: p.promoted ? "method" : "class",
    })),
  });
  return ids ? ids.map((id) => ordered[Number(id)]!) : null;
}

/** The class again after a dialog: null when the text changed meanwhile. */
function unchanged(view: EditorView, text: string): boolean {
  return view.state.doc.toString() === text;
}

export async function generatePhpConstructor(view: EditorView): Promise<void> {
  const cls = phpClassAt(view);
  if (!cls) return;
  if (cls.hasConstructor) return showHint(view, "The class already defines __construct");
  const text = view.state.doc.toString();
  const candidates = cls.properties.filter((p) => !p.promoted);
  const chosen = candidates.length
    ? await chooseProperties(view, cls, "Choose Properties to Initialize by Constructor", candidates)
    : [];
  if (!chosen || !unchanged(view, text)) return;
  insertBlocks(view, cls, [constructorBlock(chosen)], true);
}

async function generateAccessors(view: EditorView, getters: boolean, setters: boolean): Promise<void> {
  const cls = phpClassAt(view);
  if (!cls) return;
  const wants = (p: PhpProperty) =>
    (getters && cls.methods.has(getterName(p).toLowerCase()) === false) ||
    (setters && !p.readonly && cls.methods.has(setterName(p).toLowerCase()) === false);
  const candidates = cls.properties.filter(wants);
  if (!candidates.length) {
    return showHint(
      view,
      getters && setters
        ? "No properties to generate getters and setters for"
        : getters
          ? "No properties to generate getters for"
          : "No properties to generate setters for",
    );
  }
  const text = view.state.doc.toString();
  const title =
    getters && setters
      ? "Choose Properties to Generate Getters and Setters For"
      : getters
        ? "Choose Properties to Generate Getters For"
        : "Choose Properties to Generate Setters For";
  const chosen = await chooseProperties(view, cls, title, candidates);
  if (!chosen?.length || !unchanged(view, text)) return;
  // `$first_name` and `$firstName` share their accessors: both go to the first, even if it is readonly and has no setter.
  const taken = new Set(cls.methods);
  const add = (name: string, block: Block, wanted: boolean) => {
    const free = !taken.has(name.toLowerCase());
    taken.add(name.toLowerCase());
    return free && wanted ? [block] : [];
  };
  const blocks = chosen.flatMap((p) => [
    ...add(getterName(p), getterBlock(p), getters),
    ...add(setterName(p), setterBlock(p), setters && !p.readonly),
  ]);
  insertBlocks(view, cls, blocks);
}

export const generatePhpGetters = (view: EditorView) => generateAccessors(view, true, false);
export const generatePhpSetters = (view: EditorView) => generateAccessors(view, false, true);
export const generatePhpGettersAndSetters = (view: EditorView) => generateAccessors(view, true, true);

/** Generate › Implement Methods: the magic methods the class does not have yet. */
export async function implementPhpMagicMethods(view: EditorView): Promise<void> {
  const cls = phpClassAt(view);
  if (!cls) return;
  const candidates = MAGIC_METHODS.filter((m) => !cls.methods.has(m.name.toLowerCase()));
  if (!candidates.length) return showHint(view, "The class already defines every magic method");
  const text = view.state.doc.toString();
  const ids = await chooseMembers(view, {
    title: "Select Methods to Implement",
    members: candidates.map((m, i) => ({
      id: String(i),
      label: m.name,
      detail: m.signature,
      icon: "method",
      group: tx("Magic methods"),
    })),
  });
  if (!ids?.length || !unchanged(view, text)) return;
  insertBlocks(
    view,
    cls,
    ids.map((id) => magicBlock(candidates[Number(id)]!)),
    false,
  );
}

/** Generate (⌘N) in a PHP class or trait. */
export function phpGenerateEntries(view: EditorView): GenerateEntry[] {
  const cls = phpClassAt(view);
  if (!cls) return [];
  const accessors = cls.properties.some((p) => !cls.methods.has(getterName(p).toLowerCase()));
  const writable = cls.properties.some((p) => !p.readonly && !cls.methods.has(setterName(p).toLowerCase()));
  return [
    {
      id: "php.generateConstructor",
      label: "Constructor…",
      icon: "symbol-constructor",
      run: () => generatePhpConstructor(view),
      disabled: cls.hasConstructor ? "The class already defines __construct" : undefined,
    },
    {
      id: "php.generateGetters",
      label: "Getters…",
      icon: "field",
      run: () => generatePhpGetters(view),
      disabled: accessors ? undefined : "Every property already has one",
    },
    {
      id: "php.generateSetters",
      label: "Setters…",
      icon: "field",
      run: () => generatePhpSetters(view),
      disabled: writable ? undefined : "Every property already has one",
    },
    {
      id: "php.generateGettersAndSetters",
      label: "Getters and Setters…",
      icon: "field",
      run: () => generatePhpGettersAndSetters(view),
      disabled: accessors || writable ? undefined : "Every property already has one",
    },
    {
      id: "php.implementMethods",
      label: "Implement Methods…",
      icon: "gutter-implemented",
      run: () => implementPhpMagicMethods(view),
    },
  ];
}
