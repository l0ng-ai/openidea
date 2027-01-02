/**
 * A declaration-level reader for Java and Kotlin sources: classes, methods,
 * fields and their annotations with unevaluated argument expressions. Enough
 * to read Spring Web mappings (no types, no statements); comments, strings and
 * bracket nesting are handled exactly, the rest is skipped.
 */

export interface Tok {
  kind: "id" | "str" | "num" | "p";
  text: string;
  /** String literals: the contents (escapes decoded). */
  value?: string;
  start: number;
  end: number;
  /** A line break precedes the token. */
  nl: boolean;
}

/** Unevaluated expression: its tokens. */
export type Expr = Tok[];

export interface Annotation {
  /** Simple name (`GetMapping` of `@org.springframework…GetMapping`). */
  name: string;
  qualifiedName?: string;
  duplicateArgs?: boolean;
  /** Arguments by name; a positional argument is `value`. */
  args: Map<string, Expr>;
}

export interface Param {
  /** Kotlin primary constructor parameters without val or var are initialization inputs only. Omit them from JSON. */
  constructorOnly?: boolean;
  /** Whether the Kotlin property is annotated with @Transient. */
  isTransient?: boolean;
  name: string;
  /** Type as written, without spaces (`List<String>`); "" when unknown. */
  type: string;
  annotations: Annotation[];
}

export interface Field {
  name: string;
  type: string;
  isStatic: boolean;
  /** Java field metadata used when generating a JSON example from a selection. */
  isTransient?: boolean;
  annotations?: Annotation[];
  init: Expr | null;
}

export interface Method {
  name: string;
  hasBody: boolean;
  annotations: Annotation[];
  params: Param[];
  /** Java annotation element default (`String value() default "";`). */
  defaultValue?: Expr;
  /** Return type as written (Java header type, Kotlin `: Type` or `= Type(...)`), when present. */
  returnType?: string;
  /** Offset of the name. */
  nameStart: number;
  /** Whole declaration, annotations included. */
  start: number;
  end: number;
}

export interface ClassDecl {
  name: string;
  kind: string;
  annotations: Annotation[];
  nameStart: number;
  /** Whole declaration, annotations included. */
  start: number;
  end: number;
  /** Kotlin `object` / companion: its properties are static. */
  isObject: boolean;
  /** Java `@interface` or Kotlin `annotation class`. */
  isAnnotation?: boolean;
  /** `abstract class` / `abstract` declaration. */
  isAbstract?: boolean;
  methods: Method[];
  fields: Field[];
  /** Java record components / Kotlin primary constructor parameters (`val`/`var` ones are properties). */
  ctorParams: Param[];
  classes: ClassDecl[];
  /** The class it extends (`extends Base<T>` / Kotlin `: Base()`), as written. */
  superclass?: string;
  /** Every supertype it names (`extends` / `implements` / Kotlin `:` list), without type arguments. */
  supertypes?: string[];
}

export interface SourceFile {
  packageName: string;
  imports: string[];
  classes: ClassDecl[];
  /** Top-level properties (Kotlin). */
  fields: Field[];
  /** Top-level functions (Kotlin). */
  methods: Method[];
}

const ID_START = /[A-Za-z_$]/;
const ID_PART = /[\w$]/;

export function tokenize(text: string, kotlin = false): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let nl = false;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    if (c === "\n") {
      nl = true;
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || c === "\f") {
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      // Only Kotlin permits nested block comments. Java stops at the first closing delimiter.
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (text.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else if (kotlin && text.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else {
          if (text[i] === "\n") nl = true;
          i++;
        }
      }
      continue;
    }
    const start = i;
    if (c === '"' && text.startsWith('"""', i)) {
      const close = text.indexOf('"""', i + 3);
      const end = close < 0 ? n : close + 3;
      const body = text.slice(i + 3, close < 0 ? n : close);
      // Java text blocks start after a line break; Kotlin raw strings keep it.
      out.push({ kind: "str", text: text.slice(i, end), value: body.replace(/^[ \t]*\r?\n/, ""), start, end, nl });
      i = end;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      let value = "";
      while (j < n && text[j] !== c && text[j] !== "\n") {
        if (text[j] === "\\" && j + 1 < n) {
          const e = text[j + 1]!;
          value += e === "n" ? "\n" : e === "t" ? "\t" : e;
          j += 2;
        } else value += text[j++];
      }
      const end = Math.min(n, j + 1);
      out.push({ kind: "str", text: text.slice(i, end), value, start, end, nl });
      i = end;
    } else if (c === "`") {
      const close = text.indexOf("`", i + 1);
      const end = close < 0 || text.slice(i, close).includes("\n") ? i + 1 : close + 1;
      out.push({ kind: "id", text: end > i + 1 ? text.slice(i + 1, end - 1) : "`", start, end, nl });
      i = end;
    } else if (ID_START.test(c)) {
      let j = i + 1;
      while (j < n && ID_PART.test(text[j]!)) j++;
      out.push({ kind: "id", text: text.slice(i, j), start, end: j, nl });
      i = j;
    } else if (/\d/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(text[j]!)) j++;
      out.push({ kind: "num", text: text.slice(i, j), start, end: j, nl });
      i = j;
    } else {
      out.push({ kind: "p", text: c, start, end: i + 1, nl });
      i++;
    }
    nl = false;
  }
  return out;
}

const OPEN: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

/** Index of the matching closing bracket for every opening one (unbalanced: the end). */
function matchBrackets(toks: Tok[]): Int32Array {
  const match = new Int32Array(toks.length).fill(-1);
  const stack: number[] = [];
  toks.forEach((t, i) => {
    if (t.kind !== "p") return;
    if (OPEN[t.text]) stack.push(i);
    else if (t.text === ")" || t.text === "]" || t.text === "}") {
      // Pop to the matching opener (unclosed ones inside end here too); stray closers are ignored.
      for (let k = stack.length - 1; k >= 0; k--) {
        if (OPEN[toks[stack[k]!]!.text] === t.text) {
          for (const o of stack.splice(k)) match[o] = i;
          break;
        }
      }
    }
  });
  for (const o of stack) match[o] = toks.length;
  return match;
}

const CLASS_KW = new Set(["class", "interface", "enum", "record", "object"]);
const MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "internal",
  "static",
  "final",
  "abstract",
  "open",
  "override",
  "const",
  "data",
  "sealed",
  "inline",
  "suspend",
  "lateinit",
  "default",
  "synchronized",
  "native",
  "transient",
  "volatile",
  "strictfp",
  "operator",
  "infix",
  "external",
  "annotation",
  "inner",
  "value",
  "companion",
  "fun",
  "val",
  "var",
]);
const NOT_METHOD = new Set(["if", "for", "while", "switch", "catch", "synchronized", "return", "new", "throw", "when"]);

class Reader {
  readonly match: Int32Array;
  constructor(readonly toks: Tok[]) {
    this.match = matchBrackets(toks);
  }

  is(i: number, text: string): boolean {
    const t = this.toks[i];
    return !!t && t.text === text && (t.kind === "p" || t.kind === "id");
  }

  /** A type name at `i` (`a.b.Base<T>`): its text and the index after it. */
  typeName(i: number, to: number): { name: string; end: number } | null {
    let j = i;
    while (j < to && this.toks[j]?.kind === "id" && (j === i || this.is(j - 1, "."))) {
      j++;
      if (!this.is(j, ".") || this.toks[j + 1]?.kind !== "id") break;
      j++;
    }
    if (j === i) return null;
    if (this.is(j, "<")) {
      let depth = 0;
      for (; j < to; j++) {
        if (this.is(j, "<")) depth++;
        else if (this.is(j, ">") && --depth === 0) break;
      }
      j++;
    }
    return { name: joined(this.toks.slice(i, j)), end: j };
  }

  /** Kotlin: a token on a new line that starts a member ends the previous one. */
  startsMember(i: number): boolean {
    const t = this.toks[i];
    if (!t || !t.nl) return false;
    return t.text === "@" || t.text === "}" || (t.kind === "id" && (MODIFIERS.has(t.text) || CLASS_KW.has(t.text)));
  }

  /** `@Name(args)` at `i` (the `@`); returns the annotation and the next index. */
  annotation(i: number): [Annotation, number] | null {
    if (!this.is(i, "@") || this.toks[i + 1]?.kind !== "id" || this.is(i + 1, "interface")) return null;
    let j = i + 1;
    let name = this.toks[j]!.text;
    let qualifiedName = name;
    // Kotlin use-site targets: `@field:JsonProperty`.
    if (this.is(j + 1, ":") && this.toks[j + 2]?.kind === "id") {
      j += 2;
      name = this.toks[j]!.text;
      qualifiedName = name;
    }
    while (this.is(j + 1, ".") && this.toks[j + 2]?.kind === "id") {
      j += 2;
      name = this.toks[j]!.text;
      qualifiedName += `.${name}`;
    }
    j++;
    const args = new Map<string, Expr>();
    let duplicateArgs = false;
    if (this.is(j, "(") && !this.toks[j]!.nl) {
      const close = this.match[j]!;
      const positional: Tok[][] = [];
      for (const part of this.split(j + 1, close)) {
        if (!part.length) continue;
        if (part[0]!.kind === "id" && part[1]?.text === "=" && part[1].kind === "p" && part[2]?.text !== "=") {
          duplicateArgs ||= args.has(part[0]!.text);
          args.set(part[0]!.text, part.slice(2));
        } else positional.push(part);
      }
      // Kotlin `vararg value`: `@GetMapping("/a", "/b")` is an array.
      if (positional.length) duplicateArgs ||= args.has("value");
      if (positional.length === 1) args.set("value", positional[0]!);
      else if (positional.length > 1) {
        const p = (text: string, at: Tok): Tok => ({ kind: "p", text, start: at.start, end: at.start, nl: false });
        const first = positional[0]![0]!;
        args.set("value", [
          p("[", first),
          ...positional.flatMap((x, k) => (k ? [p(",", x[0]!), ...x] : x)),
          p("]", first),
        ]);
      }
      j = close + 1;
    }
    return [
      { name, args, ...(qualifiedName !== name ? { qualifiedName } : {}), ...(duplicateArgs ? { duplicateArgs } : {}) },
      j,
    ];
  }

  /** Java annotation element `default <expr>` at `i`, ending at `;` or the next member. */
  defaultValue(i: number, to: number): { expr: Expr; end: number } | null {
    if (!this.is(i, "default") || this.toks[i]?.kind !== "id") return null;
    const start = i + 1;
    let j = start;
    for (; j < to; j++) {
      const t = this.toks[j]!;
      if (t.kind === "p" && t.text === ";") break;
      if (t.kind === "p" && OPEN[t.text]) j = Math.min(this.match[j]!, to - 1);
      else if (j > start && this.startsMember(j)) break;
    }
    const expr = this.toks.slice(start, j);
    return expr.length ? { expr, end: j } : null;
  }

  /** Splits `[from, to)` at top-level commas (brackets and generics nest). */
  split(from: number, to: number): Tok[][] {
    const parts: Tok[][] = [];
    let cur: Tok[] = [];
    let angle = 0;
    for (let i = from; i < to; i++) {
      const t = this.toks[i]!;
      if (t.kind === "p" && OPEN[t.text]) {
        const close = Math.min(this.match[i]!, to - 1);
        for (let k = i; k <= close; k++) cur.push(this.toks[k]!);
        i = close;
        continue;
      }
      if (t.kind === "p" && t.text === "<") angle++;
      if (t.kind === "p" && t.text === ">" && angle > 0) angle--;
      if (t.kind === "p" && t.text === "," && angle === 0) {
        parts.push(cur);
        cur = [];
        continue;
      }
      cur.push(t);
    }
    parts.push(cur);
    return parts.filter((p, idx) => p.length || idx < parts.length - 1);
  }

  params(open: number, primaryConstructor = false): Param[] {
    const close = this.match[open]!;
    const out: Param[] = [];
    for (const part of this.split(open + 1, close)) {
      const annotations: Annotation[] = [];
      const rest: Tok[] = [];
      const sub = new Reader(part);
      for (let i = 0; i < part.length;) {
        const a = sub.annotation(i);
        if (a) {
          annotations.push(a[0]);
          i = a[1];
        } else rest.push(part[i++]!);
      }
      const colon = rest.findIndex((t) => t.kind === "p" && t.text === ":");
      if (colon >= 0) {
        // Kotlin `name: Type = default`.
        // The identifier before the colon names the parameter, even for soft keywords such as value.
        const name = rest[colon - 1];
        if (name?.kind !== "id") continue;
        const eq = rest.findIndex((t, k) => k > colon && t.kind === "p" && t.text === "=");
        const type = joined(rest.slice(colon + 1, eq < 0 ? undefined : eq));
        const param: Param = { name: name.text, type, annotations };
        if (primaryConstructor) {
          const property = rest.slice(0, colon - 1).some((t) => t.text === "val" || t.text === "var");
          if (!property) param.constructorOnly = true;
          if (annotations.some((a) => a.name === "Transient")) param.isTransient = true;
        }
        out.push(param);
      } else {
        const toks = rest.filter((t) => !(t.kind === "id" && t.text === "final"));
        const last = toks[toks.length - 1];
        if (last?.kind === "id") out.push({ name: last.text, type: joined(toks.slice(0, -1)), annotations });
      }
    }
    return out;
  }

  /** Kotlin `: ReturnType` after a parameter list, up to `{`, `=`, `where` or a new member. */
  kotlinReturnType(i: number, to: number): { type: string; end: number } | null {
    const out: Tok[] = [];
    let angle = 0;
    let j = i;
    for (; j < to; j++) {
      const tok = this.toks[j]!;
      if (angle === 0 && (this.is(j, "{") || this.is(j, "=") || this.is(j, ";") || this.startsMember(j))) break;
      if (angle === 0 && tok.kind === "id" && tok.text === "where") break;
      if (tok.kind === "p" && tok.text === "<") angle++;
      else if (tok.kind === "p" && tok.text === ">" && angle > 0) angle--;
      if (tok.kind === "p" && OPEN[tok.text]) {
        const close = Math.min(this.match[j]!, to - 1);
        for (let k = j; k <= close; k++) out.push(this.toks[k]!);
        j = close;
        continue;
      }
      out.push(tok);
    }
    const type = joinedType(out);
    return type ? { type, end: j } : null;
  }

  /** Kotlin single-expression constructor return: `= ItemResource(...)` / `= pkg.ItemResource(...)`. */
  kotlinExprCtorType(i: number, to: number): string | undefined {
    const type = this.typeName(i, to);
    if (!type || !this.is(type.end, "(")) return undefined;
    const base = type.name.replace(/<.*$/, "");
    const simple = base.slice(base.lastIndexOf(".") + 1);
    return /^[A-Z]/.test(simple) ? type.name : undefined;
  }

  /** Members of a body `[from, to)`; nested declarations recurse. */
  body(from: number, to: number, into: ClassDecl): void {
    let annotations: Annotation[] = [];
    let header: Tok[] = [];
    let declStart = -1;
    let angle = 0;
    const reset = () => {
      annotations = [];
      header = [];
      declStart = -1;
      angle = 0;
    };
    const flushField = (init: Expr | null) => {
      const ids = header.filter((t) => t.kind === "id");
      const kw = header.findIndex((t) => t.kind === "id" && (t.text === "val" || t.text === "var"));
      const isStatic = into.isObject || ids.some((t) => t.text === "static" || t.text === "const");
      if (kw >= 0) {
        const name = header[kw + 1];
        const colon = header.findIndex((t, k) => k > kw && t.text === ":" && t.kind === "p");
        if (name?.kind === "id")
          into.fields.push({
            name: name.text,
            type: colon >= 0 ? joined(header.slice(colon + 1)) : "",
            isStatic,
            annotations,
            isTransient: annotations.some((a) => a.name === "Transient"),
            init,
          });
      } else {
        const typeToks = header.filter((t) => !(t.kind === "id" && MODIFIERS.has(t.text)));
        const name = typeToks[typeToks.length - 1];
        if (name?.kind === "id" && typeToks.length >= 2)
          into.fields.push({
            name: name.text,
            type: joined(typeToks.slice(0, -1)),
            isStatic,
            isTransient: ids.some((t) => t.text === "transient"),
            annotations,
            init,
          });
      }
    };
    let i = from;
    while (i < to) {
      const t = this.toks[i]!;
      if (header.length && this.startsMember(i) && !this.is(i, "}")) {
        flushField(null);
        reset();
      }
      const a = this.annotation(i);
      if (a) {
        if (declStart < 0) declStart = t.start;
        annotations.push(a[0]);
        i = a[1];
        continue;
      }
      if (t.kind === "p" && t.text === ";") {
        flushField(null);
        reset();
        i++;
        continue;
      }
      if (declStart < 0) declStart = t.start;
      const companion = t.kind === "id" && t.text === "object" && this.is(i + 1, "{");
      if (t.kind === "id" && CLASS_KW.has(t.text) && (this.toks[i + 1]?.kind === "id" || companion)) {
        const nameTok = companion ? t : this.toks[i + 1]!;
        const isAnnotation =
          (t.text === "interface" && header[header.length - 1]?.text === "@") ||
          (t.text === "class" && header.some((h) => h.kind === "id" && h.text === "annotation"));
        const isAbstract = header.some((h) => h.kind === "id" && h.text === "abstract");
        const cls: ClassDecl = {
          name: companion ? "Companion" : nameTok.text,
          kind: t.text,
          annotations,
          nameStart: nameTok.start,
          start: declStart,
          end: nameTok.end,
          isObject: t.text === "object",
          ...(isAnnotation ? { isAnnotation: true } : {}),
          ...(isAbstract ? { isAbstract: true } : {}),
          methods: [],
          fields: [],
          ctorParams: [],
          classes: [],
        };
        let j = companion ? i + 1 : i + 2;
        if (this.is(j, "<")) {
          let depth = 0;
          for (; j < to; j++) {
            if (this.is(j, "<")) depth++;
            else if (this.is(j, ">") && --depth === 0) break;
          }
          j++;
        }
        // Kotlin `class A @Inject constructor(…)`.
        while (j < to && (this.is(j, "@") || this.toks[j]?.kind === "id") && !this.toks[j]!.nl) {
          const ann = this.annotation(j);
          if (ann) j = ann[1];
          else if (this.toks[j]!.kind === "id" && (MODIFIERS.has(this.toks[j]!.text) || this.is(j, "constructor"))) j++;
          else break;
        }
        if (this.is(j, "(")) {
          cls.ctorParams = this.params(j, true);
          j = this.match[j]! + 1;
        }
        let inSupertypes = false;
        let generics = 0;
        for (; j < to; j++) {
          if (this.is(j, "{") || this.is(j, ";") || this.startsMember(j)) break;
          // Java `extends Base`; Kotlin `: Base(…)` (a supertype called with arguments is the class).
          const javaSuper = this.toks[j]!.kind === "id" && this.toks[j]!.text === "extends";
          if (!cls.superclass && (javaSuper || this.is(j, ":") || this.is(j, ","))) {
            const type = this.typeName(j + 1, to);
            if (type && (javaSuper || this.is(type.end, "("))) cls.superclass = type.name;
          }
          if (this.is(j, "<")) generics++;
          else if (this.is(j, ">")) generics = Math.max(0, generics - 1);
          const opens =
            javaSuper || (this.toks[j]!.kind === "id" && this.toks[j]!.text === "implements") || this.is(j, ":");
          if (opens) inSupertypes = true;
          if (inSupertypes && generics === 0 && (opens || this.is(j, ","))) {
            const type = this.typeName(j + 1, to);
            if (type) (cls.supertypes ??= []).push(type.name.replace(/<.*$/s, ""));
          }
          if (OPEN[this.toks[j]!.text] && this.toks[j]!.kind === "p") j = this.match[j]!;
        }
        if (this.is(j, "{")) {
          const close = Math.min(this.match[j]!, to);
          this.body(j + 1, close, cls);
          cls.end = this.toks[close]?.end ?? this.toks[to - 1]!.end;
          j = close + 1;
        } else cls.end = this.toks[j - 1]!.end;
        into.classes.push(cls);
        reset();
        i = j;
        continue;
      }
      if (
        t.kind === "id" &&
        this.is(i + 1, "(") &&
        !NOT_METHOD.has(t.text) &&
        !header.some((h) => h.kind === "p" && h.text === "=") &&
        header[header.length - 1]?.text !== "."
      ) {
        const params = this.params(i + 1);
        const isKotlinFun = header.some((h) => h.kind === "id" && h.text === "fun");
        let returnType = isKotlinFun ? undefined : javaReturnType(header);
        let j = this.match[i + 1]! + 1;
        if (isKotlinFun && this.is(j, ":")) {
          const parsed = this.kotlinReturnType(j + 1, to);
          if (parsed) {
            returnType = parsed.type;
            j = parsed.end;
          }
        }
        let hasBody = false;
        const defaultValue = this.defaultValue(j, to);
        if (defaultValue) j = defaultValue.end;
        for (; j < to; j++) {
          if (this.is(j, "{")) {
            hasBody = true;
            j = this.match[j]! + 1;
            break;
          }
          if (this.is(j, ";")) {
            j++;
            break;
          }
          if (this.startsMember(j)) break;
          if (this.is(j, "=")) {
            hasBody = true;
            if (isKotlinFun && !returnType) returnType = this.kotlinExprCtorType(j + 1, to);
          }
          if (this.toks[j]!.kind === "p" && OPEN[this.toks[j]!.text]) j = this.match[j]!;
        }
        const end = this.toks[Math.min(j, this.toks.length) - 1]?.end ?? t.end;
        into.methods.push({
          name: t.text,
          hasBody,
          annotations,
          params,
          ...(returnType ? { returnType } : {}),
          ...(defaultValue ? { defaultValue: defaultValue.expr } : {}),
          nameStart: t.start,
          start: declStart,
          end,
        });
        reset();
        i = j;
        continue;
      }
      if (t.kind === "p" && t.text === "=") {
        const init: Tok[] = [];
        let j = i + 1;
        for (; j < to; j++) {
          if (this.is(j, ";") || this.is(j, "}")) break;
          const prev = this.toks[j - 1]!;
          const operand = prev.kind === "p" && /[+.(,=]/.test(prev.text);
          if (j > i + 1 && this.startsMember(j) && !operand) break;
          if (j > i + 1 && this.toks[j]!.nl && !operand && !/^[+.]$/.test(this.toks[j]!.text)) break;
          const tok = this.toks[j]!;
          if (tok.kind === "p" && OPEN[tok.text]) {
            const close = Math.min(this.match[j]!, to - 1);
            for (let k = j; k <= close; k++) init.push(this.toks[k]!);
            j = close;
          } else init.push(tok);
        }
        flushField(init);
        reset();
        i = this.is(j, ";") ? j + 1 : j;
        continue;
      }
      if (this.is(i, "[") && this.is(i + 1, "]")) {
        // Keep Java array dimensions in the type instead of skipping them as an expression.
        header.push(t, this.toks[i + 1]!);
        i += 2;
        continue;
      }
      if (t.kind === "p" && OPEN[t.text]) {
        // Initializer blocks, enum constant arguments…
        i = this.match[i]! + 1;
        if (t.text === "{") reset();
        continue;
      }
      if (t.kind === "p" && t.text === "," && angle === 0) {
        // In `int a, b;` only the name changes. An enum constant has no field type.
        const before = into.fields.length;
        flushField(null);
        if (into.fields.length > before) header.pop();
        else reset();
        i++;
        continue;
      }
      if (t.kind === "p" && t.text === "<") angle++;
      else if (t.kind === "p" && t.text === ">" && angle > 0) angle--;
      header.push(t);
      i++;
    }
    if (header.length) flushField(null);
  }
}

function joined(toks: Tok[]): string {
  return toks.map((t) => t.text).join("");
}

/** Joins type tokens while keeping spaces between wildcard/variance keywords and type names. */
function joinedType(toks: Tok[]): string {
  let out = "";
  for (let i = 0; i < toks.length; i++) {
    const prev = toks[i - 1];
    const cur = toks[i]!;
    if (prev && (prev.kind === "id" || prev.text === "?") && cur.kind === "id") out += " ";
    out += cur.text;
  }
  return out;
}

/** Extracts the return type from Java method header tokens (stripping modifiers and leading `<T>` type parameters). */
function javaReturnType(header: Tok[]): string | undefined {
  let idx = 0;
  while (idx < header.length) {
    const tok = header[idx]!;
    if (tok.kind === "id" && MODIFIERS.has(tok.text)) {
      idx++;
      continue;
    }
    if (tok.kind === "p" && tok.text === "<") {
      let depth = 0;
      for (; idx < header.length; idx++) {
        if (header[idx]!.kind === "p" && header[idx]!.text === "<") depth++;
        else if (header[idx]!.kind === "p" && header[idx]!.text === ">" && --depth === 0) {
          idx++;
          break;
        }
      }
      continue;
    }
    break;
  }
  const type = joinedType(header.slice(idx));
  return type || undefined;
}

export function parseSource(text: string, kotlin = false): SourceFile {
  const toks = tokenize(text, kotlin);
  const r = new Reader(toks);
  let packageName = "";
  const imports: string[] = [];
  let i = 0;
  // `package a.b;` / `import a.b.C;` (Kotlin: no semicolons; `import a.b.C as D`).
  for (;;) {
    const t = toks[i];
    if (!t || t.kind !== "id" || (t.text !== "package" && t.text !== "import")) {
      if (t && r.is(i, "@") && toks[i + 1]?.text === "file") {
        const a = r.annotation(i);
        if (a) {
          i = a[1];
          continue;
        }
      }
      break;
    }
    let j = i + 1;
    let name = "";
    while (j < toks.length && !toks[j]!.nl && !r.is(j, ";")) {
      if (toks[j]!.kind === "id" && toks[j]!.text === "as") break;
      name += toks[j]!.text;
      j++;
    }
    while (j < toks.length && !toks[j]!.nl && !r.is(j, ";")) j++;
    if (r.is(j, ";")) j++;
    if (t.text === "package") packageName = name;
    else imports.push(name.replace(/^static/, ""));
    i = j;
  }
  const root: ClassDecl = {
    name: "",
    kind: "",
    annotations: [],
    nameStart: 0,
    start: 0,
    end: text.length,
    isObject: true,
    methods: [],
    fields: [],
    ctorParams: [],
    classes: [],
  };
  r.body(i, toks.length, root);
  return { packageName, imports, classes: root.classes, fields: root.fields, methods: root.methods };
}

/** Every class of the file, nested ones included. */
export function allClasses(file: SourceFile): ClassDecl[] {
  const out: ClassDecl[] = [];
  const walk = (cs: ClassDecl[]) => {
    for (const c of cs) {
      out.push(c);
      walk(c.classes);
    }
  };
  walk(file.classes);
  return out;
}
