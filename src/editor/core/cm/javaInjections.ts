/**
 * Embedded languages in Java annotation strings, as IntelliJ IDEA Ultimate's Spring support
 * injects them: JPQL (SQL with `nativeQuery = true`) in Spring Data JPA's `@Query`, SpEL in `@PreAuthorize`, `@Cacheable(key = …)`,
 * `@EventListener(condition = …)` and the like, and SpEL `#{…}` with property placeholders `${…}` in `@Value` and
 * `@ConditionalOnExpression`; JPQL in JPA's `@NamedQuery`; and SQL in `@NamedNativeQuery`, Spring Data JPA's
 * `@NativeQuery` and MyBatis's `@Select` / `@Insert` / `@Update` / `@Delete`.
 *
 * An annotation counts only by its resolved name: written fully qualified, or by a simple name the file
 * imports (the class itself or its package with `.*`), so a project's own `@Query` keeps a plain string.
 * Escape sequences stay outside the embedded text and keep the Java string's colours.
 *
 * A `// language=…` comment (`languageComments.ts`) names the language of the literal after it.
 */
import {
  ensureSyntaxTree,
  LanguageSupport,
  LRLanguage,
  StreamLanguage,
  syntaxTree,
  type StringStream,
} from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { literalBounds } from "./javaLiterals";
import { java, javaLanguage } from "@codemirror/lang-java";
import {
  parseMixed,
  type Input,
  type NestedParse,
  type Parser,
  type SyntaxNode,
  type SyntaxNodeRef,
  type Tree,
} from "@lezer/common";
import { SQLDialect, StandardSQL } from "@codemirror/lang-sql";
import {
  commentFragment,
  commentInjection,
  commentLanguageData,
  LANGUAGE_IDS,
  type CommentHost,
  type LanguageResolver,
} from "./languageComments";

/** `SQL`: JPQL unless `nativeQuery = true`; `JPQL` and `Native SQL`: always that. */
type Embedded = "SQL" | "JPQL" | "Native SQL" | "SpEL" | "SpEL template";

const PREPOST = "org.springframework.security.access.prepost.";
const CACHE = "org.springframework.cache.annotation.";
const MYBATIS = "org.apache.ibatis.annotations.";
const CACHE_ATTRIBUTES = {
  key: "SpEL",
  condition: "SpEL",
  unless: "SpEL",
} as const;

/** Annotation class → attribute → embedded language. */
const INJECTIONS: Record<string, Record<string, Embedded>> = {
  "org.springframework.data.jpa.repository.Query": {
    value: "SQL",
    countQuery: "SQL",
  },
  "org.springframework.data.jpa.repository.NativeQuery": {
    value: "Native SQL",
    countQuery: "Native SQL",
  },
  "jakarta.persistence.NamedQuery": { query: "JPQL" },
  "jakarta.persistence.NamedNativeQuery": { query: "Native SQL" },
  "javax.persistence.NamedQuery": { query: "JPQL" },
  "javax.persistence.NamedNativeQuery": { query: "Native SQL" },
  "org.hibernate.annotations.NamedQuery": { query: "JPQL" },
  "org.hibernate.annotations.NamedNativeQuery": { query: "Native SQL" },
  "org.springframework.beans.factory.annotation.Value": {
    value: "SpEL template",
  },
  "org.springframework.boot.autoconfigure.condition.ConditionalOnExpression": {
    value: "SpEL template",
  },
  [`${PREPOST}PreAuthorize`]: { value: "SpEL" },
  [`${PREPOST}PostAuthorize`]: { value: "SpEL" },
  [`${PREPOST}PreFilter`]: { value: "SpEL" },
  [`${PREPOST}PostFilter`]: { value: "SpEL" },
  [`${CACHE}Cacheable`]: CACHE_ATTRIBUTES,
  [`${CACHE}CachePut`]: CACHE_ATTRIBUTES,
  [`${CACHE}CacheEvict`]: CACHE_ATTRIBUTES,
  "org.springframework.context.event.EventListener": { condition: "SpEL" },
  "org.springframework.transaction.event.TransactionalEventListener": { condition: "SpEL" },
  // MyBatis mapper statements; a `<script>` one is dynamic SQL in XML, left as a string.
  [`${MYBATIS}Select`]: { value: "Native SQL" },
  [`${MYBATIS}Insert`]: { value: "Native SQL" },
  [`${MYBATIS}Update`]: { value: "Native SQL" },
  [`${MYBATIS}Delete`]: { value: "Native SQL" },
};

const SIMPLE_NAMES = new Set(Object.keys(INJECTIONS).map((name) => name.slice(name.lastIndexOf(".") + 1)));

const text = (node: SyntaxNode, input: Input) => input.read(node.from, node.to).replace(/\s+/g, "");

/** The annotation's class: `name` as written when qualified, else the import that brings it in. */
function annotationClass(annotation: SyntaxNode, input: Input): string | null {
  const nameNode = annotation.getChild("Identifier") ?? annotation.getChild("ScopedIdentifier");
  if (!nameNode) return null;
  const name = text(nameNode, input);
  if (name.includes(".")) return name;
  if (!SIMPLE_NAMES.has(name)) return null;
  let program = annotation;
  while (program.parent) program = program.parent;
  let onDemand: string | null = null;
  for (const decl of program.getChildren("ImportDeclaration")) {
    if (decl.getChild("static")) continue;
    const path = decl.getChild("ScopedIdentifier");
    if (!path) continue;
    const imported = text(path, input);
    if (!decl.getChild("Asterisk")) {
      if (imported.endsWith(`.${name}`)) return imported;
    } else if (INJECTIONS[`${imported}.${name}`]) onDemand ??= `${imported}.${name}`;
  }
  // A class imported by name shadows one from a package import, whichever comes first.
  return onDemand;
}

/** The string literals of an attribute value: one literal, or several joined with `+`. */
function literals(value: SyntaxNode, out: SyntaxNode[] = []): SyntaxNode[] {
  if (value.name === "StringLiteral" || value.name === "TextBlock") out.push(value);
  // An array value (`{"select …", "from …"}`, MyBatis's `String[]`) is one statement in parts.
  else if (
    value.name === "BinaryExpression" ||
    value.name === "ParenthesizedExpression" ||
    value.name === "ElementValueArrayInitializer"
  )
    for (let child = value.firstChild; child; child = child.nextSibling) literals(child, out);
  return out;
}

const ESCAPE = /\\(?:u+[0-9a-fA-F]{4}|[0-7]{1,3}|[\s\S])/g;

/** The literal's text between its quotes, without escape sequences. */
function contentRanges(literal: SyntaxNode, input: Input, out: { from: number; to: number }[]) {
  const { from, to } = literalBounds(literal, input);
  let start = from;
  // ponytail: an escape splits the embedded text, so `FROM\nUser` reads as `FROMUser`; rare in queries.
  for (const m of input.read(from, to).matchAll(ESCAPE)) {
    const at = from + m.index;
    if (at > start) out.push({ from: start, to: at });
    start = at + m[0].length;
  }
  if (to > start) out.push({ from: start, to });
}

const SPEL_KEYWORDS = /^(?:and|or|not|eq|ne|lt|gt|le|ge|div|mod|instanceof|matches|between|new|T)\b(?![\w$])/;

interface Frame {
  kind: "#" | "$";
  /** Inside a placeholder, past the `:` before its default value. */
  fallback: boolean;
  /** Open `{` of inline lists and maps inside a `#{…}`. */
  braces: number;
}

interface SpelState {
  /** Open `#{` / `${`. Outside them a template string is text and an expression-only string is SpEL. */
  stack: Frame[];
  /** The last token was `.` or `?.`: a property or method name follows. */
  member: boolean;
}

function spelToken(stream: StringStream, state: SpelState, template: boolean): string | null {
  if (stream.match(/^[#$]\{/)) {
    state.stack.push({
      kind: stream.current()[0] as "#" | "$",
      fallback: false,
      braces: 0,
    });
    return "meta";
  }
  const frame = state.stack[state.stack.length - 1];
  if (frame && (frame.kind === "$" || !frame.braces) && stream.eat("}")) {
    state.stack.pop();
    return "meta";
  }
  if (template && !frame) {
    if (!stream.match(/^[^#$]+/)) stream.next();
    return "string";
  }
  if (frame?.kind === "$") {
    if (frame.fallback) {
      if (!stream.match(/^[^#$}]+/)) stream.next();
      return "string";
    }
    if (stream.eat(":")) {
      frame.fallback = true;
      return "operator";
    }
    if (!stream.match(/^[^:#$}]+/)) stream.next();
    return "propertyName";
  }
  if (stream.eatSpace()) return null;
  const member = state.member;
  state.member = false;
  if (stream.eat("'")) {
    while (!stream.eol()) if (stream.next() === "'" && !stream.eat("'")) break;
    return "string";
  }
  if (stream.match(/^\d+(?:\.\d+)?(?:[eE][-+]?\d+)?[lLfFdD]?/)) return "number";
  if (stream.match(/^#\w+/)) return "variableName.standard";
  if (stream.match(/^[@&][\w$]+/)) return "meta";
  if (!member && stream.match(/^(?:true|false)\b/)) return "bool";
  if (!member && stream.match(/^null\b/)) return "null";
  if (!member && stream.match(SPEL_KEYWORDS)) return "keyword";
  if (stream.match(/^[A-Za-z_$][\w$]*/)) {
    const call = stream.match(/^\s*\(/, false);
    if (member) return call ? "propertyName.function" : "propertyName";
    return call ? "variableName.function" : "variableName";
  }
  if (stream.match(/^\??\./)) {
    state.member = true;
    return "derefOperator";
  }
  if (stream.match(/^(?:\?:|\.\?|\.\^|\.\$|[!=<>]=?|&&|\|\||[-+*/%^?:])/)) return "operator";
  if (frame && stream.match(/^[{}]/)) frame.braces += stream.current() === "{" ? 1 : -1;
  else if (!stream.match(/^[()[\]{}]/)) {
    if (stream.eat(",")) return "separator";
    stream.next();
    return null;
  }
  return "bracket";
}

function spel(template: boolean): Parser {
  return StreamLanguage.define<SpelState>({
    name: template ? "spel-template" : "spel",
    startState: () => ({ stack: [], member: false }),
    copyState: (s) => ({
      stack: s.stack.map((f) => ({ ...f })),
      member: s.member,
    }),
    token: (stream, state) => spelToken(stream, state, template),
  }).parser;
}

/** JPQL / HQL: entity names such as `User` or `Order` are not keywords, unlike in SQL. */
const JPQL_KEYWORDS =
  "select from where and or not as join left right inner outer full cross fetch on with distinct order by group " +
  "having asc desc nulls first last in like escape between is null empty member of exists all any some case when " +
  "then else end new update set delete insert into union intersect except true false count sum avg min max upper " +
  "lower trim leading trailing both length locate abs sqrt mod size index key value entry treat type coalesce " +
  "nullif concat substring cast extract function current_date current_time current_timestamp object limit offset";

let parsers: Record<Embedded, Parser> | null = null;

function embeddedParsers(): Record<Embedded, Parser> {
  return (parsers ??= {
    SQL: StandardSQL.language.parser,
    "Native SQL": StandardSQL.language.parser,
    JPQL: SQLDialect.define({ keywords: JPQL_KEYWORDS, types: "", builtin: "" }).language.parser,
    SpEL: spel(false),
    "SpEL template": spel(true),
  });
}

/** Whether `@Query(…)` has `nativeQuery = true`. */
function nativeQuery(args: SyntaxNode, input: Input): boolean {
  return args
    .getChildren("ElementValuePair")
    .some((pair) => /^nativeQuery\s*=\s*true$/.test(input.read(pair.from, pair.to)));
}

/** The attribute value of an annotation that holds an embedded language. */
function annotationValue(ref: SyntaxNodeRef, input: Input) {
  // Called for every node on each parse: rule out the rest before materializing the node.
  if (ref.name !== "ElementValuePair" && ref.name !== "AnnotationArgumentList") return null;
  const node = ref.node;
  let attribute: string;
  let value: SyntaxNode | null;
  let annotation: SyntaxNode | null;
  if (node.name === "ElementValuePair") {
    const name = node.getChild("Identifier");
    attribute = name ? input.read(name.from, name.to) : "";
    value = node.lastChild;
    annotation = node.parent?.parent ?? null;
  } else {
    // `@Ann("…")`: the value attribute's shorthand.
    attribute = "value";
    value = node.firstChild?.nextSibling ?? null;
    if (value?.name === "ElementValuePair") return null;
    annotation = node.parent;
  }
  if (!value || annotation?.name !== "Annotation") return null;
  const cls = annotationClass(annotation, input);
  const language = cls ? INJECTIONS[cls]?.[attribute] : undefined;
  if (!language) return null;
  // The mount is per attribute, so toggling `nativeQuery` restyles the query once it is edited.
  const jpql =
    language === "JPQL" || (language === "SQL" && !nativeQuery(annotation.getChild("AnnotationArgumentList")!, input));
  const parts = literals(value);
  // `query = /* language=PostgreSQL */ "…"`: the comment names the language itself.
  if (parts.some((part) => commentFragment(part, input, JAVA_COMMENTS))) return null;
  return { language, jpql, literals: parts };
}

/** A MyBatis `<script>` statement is dynamic SQL in XML, not SQL. */
const isScript = (from: number, input: Input) => /^\s*<script>/.test(input.read(from, from + 40));

/** The nested parse for an annotation attribute value (`ElementValuePair`) or a lone value. */
export function javaInjection() {
  return (ref: SyntaxNodeRef, input: Input): NestedParse | null => {
    const value = annotationValue(ref, input);
    if (!value) return null;
    const { language, jpql } = value;
    const overlay: { from: number; to: number }[] = [];
    for (const literal of value.literals) contentRanges(literal, input, overlay);
    if (!overlay.length) return null;
    if (language === "Native SQL" && isScript(overlay[0]!.from, input)) return null;
    return { parser: embeddedParsers()[jpql ? "JPQL" : language], overlay };
  };
}

/** The `language=` ids that mean SQL. */
const SQL_IDS = new Set("sql genericsql postgresql mysql mariadb sqlite tsql sqlserver oracle plsql".split(" "));

/** One literal of an SQL statement: the range between its quotes, escapes included. */
export interface SqlLiteral {
  from: number;
  to: number;
  textBlock: boolean;
}

const statements = new WeakMap<Tree, SqlLiteral[][]>();

/**
 * The SQL statements of a Java file, each as the literals it is written in: native `@Query`,
 * `@NativeQuery`, `@NamedNativeQuery`, MyBatis annotations and `language=sql` comments, as they are
 * highlighted. JPQL is not SQL.
 */
export function javaSqlStatements(state: EditorState): SqlLiteral[][] {
  const tree = ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
  let found = statements.get(tree);
  if (found) return found;
  const input = { read: (from: number, to: number) => state.doc.sliceString(from, to) } as Input;
  const out: SqlLiteral[][] = [];
  const add = (nodes: SyntaxNode[]) => {
    const list = nodes.map((n) => ({ ...literalBounds(n, input), textBlock: n.name === "TextBlock" }));
    if (list.length && !isScript(list[0]!.from, input)) out.push(list);
  };
  tree.iterate({
    enter: (ref) => {
      const comment = commentFragment(ref, input, JAVA_COMMENTS);
      if (comment) {
        if (SQL_IDS.has(comment.id.toLowerCase())) add(comment.literals);
        return;
      }
      const value = annotationValue(ref, input);
      if (value && !value.jpql && (value.language === "SQL" || value.language === "Native SQL")) add(value.literals);
    },
  });
  statements.set(tree, (found = out));
  return found;
}

/** IDEA's ids for the embedded languages Java strings have here only, by lowercase id. */
const OWN_IDS: Record<string, "JPQL" | "SpEL"> = { jpaql: "JPQL", jpql: "JPQL", hql: "JPQL", spel: "SpEL" };

const JAVA_COMMENTS: CommentHost = {
  targets: new Set([
    "FieldDeclaration",
    "ConstantDeclaration",
    "LocalVariableDeclaration",
    "ExpressionStatement",
    "ReturnStatement",
    "StringLiteral",
    "TextBlock",
  ]),
  literals: new Set(["StringLiteral", "TextBlock"]),
  joins: new Set(["BinaryExpression", "ParenthesizedExpression"]),
  opaque: new Set(["Block", "ClassBody", "InterfaceBody", "EnumBody", "LambdaExpression"]),
  content: (literal, input) => {
    const out: { from: number; to: number }[] = [];
    contentRanges(literal, input, out);
    return out;
  },
  embedded: (literal, input) => {
    for (let node = literal.parent; node && node.name !== "Annotation"; node = node.parent)
      if (annotationValue(node, input)?.literals.some((l) => l.from === literal.from))
        return !isScript(literalBounds(literal, input).from, input);
    return false;
  },
  own: (id) => (OWN_IDS[id] ? embeddedParsers()[OWN_IDS[id]] : null),
};

/** `$` is a Java identifier character (`Outer$Inner`, generated names); `@codemirror/lang-java` doesn't declare it. */
export const javaWordChars = javaLanguage.data.of({ wordChars: "$" });

/** `java()` that also parses the embedded languages of Spring annotation strings and `language=` comments. */
export function javaWithInjections(resolve: LanguageResolver = () => null): LanguageSupport {
  const base = java();
  const comments = commentInjection(JAVA_COMMENTS, resolve);
  const annotations = javaInjection();
  const language = (base.language as LRLanguage).configure({
    wrap: parseMixed((ref, input) => comments(ref, input) ?? annotations(ref, input)),
  });
  return new LanguageSupport(language, [
    base.support,
    javaWordChars,
    language.data.of(commentLanguageData(JAVA_COMMENTS, [...LANGUAGE_IDS, "JPAQL", "HQL", "SpEL"])),
  ]);
}
