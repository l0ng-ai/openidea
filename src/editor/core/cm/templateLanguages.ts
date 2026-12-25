/**
 * Embedded languages in JavaScript and TypeScript template literals, as WebStorm injects them:
 * CSS in styled-components / emotion / Lit (`styled.div`, `styled(Button).attrs(…)`, `css`,
 * `createGlobalStyle`, `keyframes`, `injectGlobal`), GraphQL (`gql`, `graphql`, also called as
 * `graphql(`…`)`), SQL (`sql`) and HTML (`html`). A `/* GraphQL *\/`-style comment right before
 * a plain template literal names its language too.
 *
 * The literal's text between `${…}` substitutions is parsed as one document of the embedded
 * language; the substitutions stay JavaScript. A `// language=…` comment (`languageComments.ts`)
 * names the language of any string literal after it.
 */
import { LanguageDescription, LanguageSupport, LRLanguage, ParseContext, type Language } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import type { LRParser } from "@lezer/lr";
import {
  Parser,
  parseMixed,
  type Input,
  type NestedParse,
  type SyntaxNode,
  type SyntaxNodeRef,
  type TreeFragment,
} from "@lezer/common";
import {
  commentInjection,
  commentLanguageData,
  commentStart,
  quotedContent,
  type CommentHost,
} from "./languageComments";

/** A mode by `LanguageDescription` name, with the tag patches of a file in that language. */
export type TemplateLanguageResolver = (name: string) => Language | LanguageDescription | null;

const CSS_TAGS = new Set(["css", "createGlobalStyle", "keyframes", "injectGlobal"]);

/** The embedded language a tag names, by mode name. */
function tagLanguage(tag: SyntaxNode, input: Input): string | null {
  if (rootName(tag, input) === "styled") return "CSS";
  const name = lastName(tag, input);
  if (!name) return null;
  if (CSS_TAGS.has(name)) return "CSS";
  if (name === "gql" || name === "graphql") return "GraphQL";
  if (name === "sql" || name === "SQL") return "SQL";
  if (name === "html") return "HTML";
  return null;
}

const COMMENT_LANGUAGES: Record<string, string> = {
  css: "CSS",
  graphql: "GraphQL",
  gql: "GraphQL",
  sql: "SQL",
  html: "HTML",
};

/** The language a `/* name *\/` comment names. */
function commentLanguage(comment: SyntaxNode, input: Input): string | null {
  const name = /^\/\*\s*([A-Za-z]+)\s*\*\/$/.exec(input.read(comment.from, comment.to))?.[1];
  return (name && COMMENT_LANGUAGES[name.toLowerCase()]) ?? null;
}

/** The identifier a tag expression starts from: `styled` in `styled(Button).attrs({})`. */
function rootName(node: SyntaxNode, input: Input): string | null {
  for (let n: SyntaxNode | null = node; n; n = n.firstChild) {
    if (n.name === "VariableName") return input.read(n.from, n.to);
    if (!["MemberExpression", "CallExpression", "InstantiationExpression"].includes(n.name)) return null;
  }
  return null;
}

/** The name a tag expression ends with: `sql` in `sql` and `Prisma.sql`, `css` in `css<Props>`. */
function lastName(node: SyntaxNode, input: Input): string | null {
  let n: SyntaxNode | null = node;
  if (n.name === "InstantiationExpression") n = n.firstChild;
  if (n?.name === "MemberExpression") n = n.lastChild;
  return n && (n.name === "VariableName" || n.name === "PropertyName") ? input.read(n.from, n.to) : null;
}

/** The literal's text between the backticks, without its `${…}` substitutions. */
export function contentRanges(template: SyntaxNode, input: Input): { from: number; to: number }[] {
  const ranges: { from: number; to: number }[] = [];
  let from = template.from + 1;
  for (const sub of template.getChildren("Interpolation")) {
    if (sub.from > from) ranges.push({ from, to: sub.from });
    from = sub.to;
  }
  const closed = template.to - template.from > 1 && input.read(template.to - 1, template.to) === "`";
  const to = closed ? template.to - 1 : template.to;
  if (to > from) ranges.push({ from, to });
  return ranges;
}

/** Styled-components and emotion bodies are declarations and nested rules, as in a `style` attribute. */
const declarationParsers = new WeakMap<Parser, Parser>();

/** The parser for mode `name`; CSS parses as declarations unless `css` asks for a whole stylesheet. */
export function parserFor(
  name: string,
  resolve: TemplateLanguageResolver,
  css: "declarations" | "stylesheet" = "declarations",
): Parser | null {
  const mode = resolve(name);
  if (!mode) return null;
  let language: Language;
  if (mode instanceof LanguageDescription) {
    if (!mode.support) return ParseContext.getSkippingParser(mode.load());
    language = mode.support.language;
  } else language = mode;
  if (name !== "CSS" || css === "stylesheet" || !(language instanceof LRLanguage)) return language.parser;
  let parser = declarationParsers.get(language.parser);
  if (!parser)
    declarationParsers.set(language.parser, (parser = (language.parser as LRParser).configure({ top: "Styles" })));
  return parser;
}

export const JS_COMMENTS: CommentHost = {
  targets: new Set([
    "VariableDeclaration",
    "ExpressionStatement",
    "ReturnStatement",
    "ExportDeclaration",
    "PropertyDeclaration",
    "String",
    "TemplateString",
  ]),
  literals: new Set(["String", "TemplateString"]),
  joins: new Set(["BinaryExpression", "ParenthesizedExpression"]),
  // Not between a tag and its template.
  commentStart: (node) => (node.parent?.name === "TaggedTemplateExpression" ? null : commentStart(node)),
  // The template itself, `tag`…`` or `graphql(`…`)`.
  embedded: (literal, input) =>
    [literal, literal.parent, literal.parent?.parent].some(
      (node) => !!node && namedTemplate(node, input)?.template.from === literal.from,
    ),
  opaque: new Set(["Block", "ClassBody", "ArrowFunction", "FunctionExpression"]),
  content: (literal, input) =>
    literal.name === "TemplateString" ? contentRanges(literal, input) : quotedContent(literal, input),
};

const jsCommentData = commentLanguageData(JS_COMMENTS);

/** The template literal of `node` whose language its tag, call or comment names. */
function namedTemplate(ref: SyntaxNodeRef, input: Input): { template: SyntaxNode; language: string } | null {
  // Called for every node on each parse: rule out the rest before materializing the node.
  if (ref.name !== "TaggedTemplateExpression" && ref.name !== "CallExpression" && ref.name !== "TemplateString")
    return null;
  const node = ref.node;
  let template: SyntaxNode | null = null;
  let language: string | null = null;
  if (node.name === "TaggedTemplateExpression") {
    template = node.lastChild;
    const tag = node.firstChild;
    language = tag && template !== tag ? tagLanguage(tag, input) : null;
  } else if (node.name === "CallExpression") {
    // `graphql(`…`)` (gql.tada, GraphQL Code Generator's client preset).
    const callee = node.firstChild;
    const first = node.getChild("ArgList")?.firstChild?.nextSibling;
    if (callee && first?.name === "TemplateString" && tagLanguage(callee, input) === "GraphQL") {
      template = first;
      language = "GraphQL";
    }
  } else if (node.name === "TemplateString" && node.parent?.name !== "TaggedTemplateExpression") {
    const before = node.prevSibling;
    if (before?.name === "BlockComment") {
      template = node;
      language = commentLanguage(before, input);
    }
  }
  return template?.name === "TemplateString" && language ? { template, language } : null;
}

/** The nested parse for `node`, mounted on the tagged template or call so editing the tag re-parses it. */
export function templateInjection(resolve: TemplateLanguageResolver) {
  const comments = commentInjection(JS_COMMENTS, resolve);
  return (ref: SyntaxNodeRef, input: Input): NestedParse | null => {
    const commented = comments(ref, input);
    if (commented) return commented;
    const named = namedTemplate(ref, input);
    if (!named) return null;
    const { template, language } = named;
    const overlay = contentRanges(template, input);
    if (!overlay.length) return null;
    const parser = parserFor(language, resolve);
    return parser ? { parser, overlay } : null;
  };
}

type JavaScriptConfig = NonNullable<Parameters<typeof javascript>[0]>;

/** A complete JSX element ends in `</tag>`, `</>` or `<tag/>`; nothing else produces these. */
const JSX_CLOSE_MARKER = /<\/|\/>/;

/** Whether `input` holds a JSX close marker, read in overlapping windows (a marker may straddle one). */
function hasJsxCloseMarker(input: Input): boolean {
  const window = 1 << 16;
  for (let at = 0; at < input.length; at += window - 1) {
    if (JSX_CLOSE_MARKER.test(input.read(at, Math.min(input.length, at + window)))) return true;
  }
  return false;
}

/**
 * Picks the JSX or the plain-JS parser per document: with the JSX dialect on, a Flow-style
 * generic (`Promise<number>`) parses as an unclosed JSX tag that swallows the rest of the
 * file as JSX text, so documents without a close marker — where no complete element could
 * exist — parse as plain JavaScript. Both parsers share the grammar's node ids, so fragments
 * reused across a switch stay valid.
 */
class JsxByCloseMarker extends Parser {
  constructor(
    private readonly jsx: LRParser,
    private readonly plain: LRParser,
  ) {
    super();
  }
  createParse(input: Input, fragments: readonly TreeFragment[], ranges: readonly { from: number; to: number }[]) {
    return (hasJsxCloseMarker(input) ? this.jsx : this.plain).startParse(input, fragments, ranges);
  }
  configure(options: Parameters<LRParser["configure"]>[0]): LRParser {
    return new JsxByCloseMarker(this.jsx.configure(options), this.plain.configure(options)) as unknown as LRParser;
  }
  hasWrappers(): boolean {
    return this.jsx.hasWrappers();
  }
}

/** `javascript(config)` that also parses embedded languages in template literals. */
export function javascriptWithTemplates(config: JavaScriptConfig, resolve: TemplateLanguageResolver): LanguageSupport {
  const base = javascript(config);
  const withInjections = (support: LanguageSupport) =>
    (support.language as LRLanguage).configure({ wrap: parseMixed(templateInjection(resolve)) });
  const support = [base.support, base.language.data.of(jsCommentData)];
  if (!config?.jsx || config.typescript) return new LanguageSupport(withInjections(base), support);
  // The LRLanguage constructor is TS-private but shares its `data` with `javascriptLanguage`,
  // which `autoCloseTags`, completion and `isActiveAt` all key on; `define` would mint a new one.
  const language = new (LRLanguage as unknown as new (data: unknown, parser: Parser) => LRLanguage)(
    (base.language as LRLanguage).data,
    new JsxByCloseMarker(withInjections(base).parser, withInjections(javascript({ ...config, jsx: false })).parser),
  );
  return new LanguageSupport(language, support);
}
