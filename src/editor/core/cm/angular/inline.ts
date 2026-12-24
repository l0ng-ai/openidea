import { LanguageSupport, LRLanguage } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import {
  parseMixed,
  TreeFragment,
  type Input,
  type NestedParse,
  type SyntaxNode,
  type SyntaxNodeRef,
} from "@lezer/common";
import { angular, angularLanguage } from "./index";
import { commentLanguageData, type CommentHost } from "../languageComments";
import {
  contentRanges,
  JS_COMMENTS,
  parserFor,
  templateInjection,
  type TemplateLanguageResolver,
} from "../templateLanguages";

function nextCode(node: SyntaxNode): SyntaxNode | null {
  let next = node.nextSibling;
  while (next && (next.name === "BlockComment" || next.name === "LineComment")) next = next.nextSibling;
  return next;
}

/** The metadata object of an `@Component({…})` decorator. */
function componentMetadata(decorator: SyntaxNode, input: Input): SyntaxNode | null {
  const call = decorator.getChild("CallExpression");
  const callee = call?.firstChild;
  const name = callee?.name === "MemberExpression" ? callee.lastChild : callee;
  if (!name || !["VariableName", "PropertyName"].includes(name.name) || input.read(name.from, name.to) !== "Component")
    return null;
  const args = call?.getChild("ArgList");
  const metadata = args?.firstChild && nextCode(args.firstChild);
  return metadata?.name === "ObjectExpression" ? metadata : null;
}

/** The value of a metadata `property` named `key`, if it is the whole value. */
function propertyValue(property: SyntaxNode, key: string, input: Input): SyntaxNode | null {
  const name = property.firstChild;
  if (!name || ![key, `'${key}'`, `"${key}"`].includes(input.read(name.from, name.to))) return null;
  const colon = nextCode(name);
  const value = colon?.name === ":" ? nextCode(colon) : null;
  return value && !nextCode(value) ? value : null;
}

/** The text between a string's quotes; the closing quote may still be missing. */
function stringContent(value: SyntaxNode, input: Input): { from: number; to: number } {
  const quote = input.read(value.from, value.from + 1);
  const from = value.from + 1;
  const to = value.to - (!value.lastChild?.type.isError && input.read(value.to - 1, value.to) === quote ? 1 : 0);
  return { from, to };
}

function mixTemplate(node: SyntaxNodeRef, input: Input): NestedParse | null {
  if (node.name !== "Decorator") return null;
  const metadata = componentMetadata(node.node, input);
  if (!metadata) return null;
  for (const property of metadata.getChildren("Property")) {
    const value = propertyValue(property, "template", input);
    if (!value || !["String", "TemplateString"].includes(value.name)) continue;
    // A dynamic JavaScript template retains its interpolation expressions.
    if (value.getChild("Interpolation")) continue;
    const { from, to } = stringContent(value, input);
    if (from < to) return { parser: angularLanguage.parser, overlay: [{ from, to }] };
  }
  return null;
}

/** Whether `value` is `key: value` or an item of `key: [value]` in `@Component` metadata. */
function isComponentValue(value: SyntaxNode, key: "styles" | "template", input: Input): boolean {
  const item = value.parent?.name === "ArrayExpression" ? value.parent : value;
  const owner = item.parent;
  if (owner?.name !== "Property" || propertyValue(owner, key, input)?.from !== item.from) return false;
  const decorator = owner.parent?.parent?.parent?.parent;
  return decorator?.name === "Decorator" && componentMetadata(decorator, input)?.from === owner.parent?.from;
}

function mixStyles(resolve: TemplateLanguageResolver) {
  return (ref: SyntaxNodeRef, input: Input): NestedParse | null => {
    if (ref.name !== "String" && ref.name !== "TemplateString") return null;
    const value = ref.node;
    if (!isComponentValue(value, "styles", input)) return null;
    const overlay = value.name === "TemplateString" ? contentRanges(value, input) : [stringContent(value, input)];
    const parser = overlay.some((r) => r.from < r.to) && parserFor("CSS", resolve, "stylesheet");
    return parser ? { parser, overlay } : null;
  };
}

const typescript = javascript({ typescript: true });

const ANGULAR_COMMENTS: CommentHost = {
  ...JS_COMMENTS,
  embedded: (literal, input) =>
    isComponentValue(literal, "template", input) ||
    isComponentValue(literal, "styles", input) ||
    JS_COMMENTS.embedded!(literal, input),
};

export function angularTypescript(resolve: TemplateLanguageResolver): LanguageSupport {
  const literals = templateInjection(resolve);
  const styles = mixStyles(resolve);
  const base = typescript.language as LRLanguage;
  const mixed = parseMixed((node, input) => mixTemplate(node, input) ?? styles(node, input) ?? literals(node, input));
  const language = base.configure(
    {
      wrap(parse, input, fragments, ranges) {
        const safe = fragments.flatMap(trimPartialDecorators);
        if (safe.some((f, i) => f !== fragments[i]) || safe.length !== fragments.length)
          parse = base.parser.startParse(input, safe, ranges);
        return mixed(parse, input, safe, ranges);
      },
    },
    "angular-typescript",
  );
  return new LanguageSupport(language, [
    typescript.support,
    angular().support,
    typescript.language.data.of(commentLanguageData(ANGULAR_COMMENTS)),
  ]);
}

// CSS mounts belong to strings, but their eligibility depends on the surrounding decorator.
// Keep incremental reuse outside an edited decorator, even when a large string could be reused.
function trimPartialDecorators(fragment: TreeFragment): TreeFragment | TreeFragment[] {
  const { tree, offset, openStart, openEnd } = fragment;
  function boundary(pos: number, edge: "from" | "to") {
    let result = pos;
    for (let node: SyntaxNode | null = tree.resolve(pos + offset); node; node = node.parent) {
      if (node.name === "Decorator") result = node[edge] - offset;
    }
    return result;
  }
  const from = openStart ? boundary(fragment.from, "to") : fragment.from;
  const to = openEnd ? boundary(fragment.to, "from") : fragment.to;
  if (from >= to) return [];
  if (from === fragment.from && to === fragment.to) return fragment;
  return new TreeFragment(from, to, tree, offset, openStart, openEnd);
}
