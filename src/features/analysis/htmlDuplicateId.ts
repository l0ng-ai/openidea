/** IDEA's "Duplicate 'id' attribute" (`XmlDuplicatedId`) for HTML files. */
import { htmlLanguage } from "@codemirror/lang-html";
import type { Extension, Text } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { offsetsToRange, type EditorDocContext } from "@/editor/api";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import { HTML_DUPLICATE_ID_INSPECTION, HTML_DUPLICATE_ID_PRODUCER } from "@/platform/inspections";

const DEBOUNCE_MS = 300;
/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;

/** Block tags of template engines: two branches may use one id, and only one is rendered. */
export const TEMPLATE_BLOCK = new RegExp(
  [
    String.raw`\{%|<%|<\?(?!xml)|<!--#`, // Jinja, Twig, Liquid; ERB, EJS, JSP; PHP; server-side includes
    String.raw`\{\{[~-]?\s*(?:[#^/]|(?:if|else|range|with|block|define)(?=[\s}~-]))`, // Handlebars, Mustache; Go
    String.raw`[<[]#(?:if|list|switch|macro)\b`, // FreeMarker
    String.raw`@(?:if|switch|for|defer)\s*[({]`, // Angular
  ].join("|"),
  "i",
);
/** The same for an element: Vue, Angular, AngularJS and Thymeleaf conditions. */
const CONDITION =
  /^(?:v-(?:if|else-if|else)|\*ng(?:if|switchcase|switchdefault)|(?:data-)?ng-(?:if|switch-when|switch-default)|(?:data-)?th[:-](?:if|unless|case))$/;
/** Elements whose content is not on the page together with what is around them. */
const SEPARATE = new Set(["template", "ng-template", "noscript"]);
const FRAGMENT = /^(?:data-)?th[:-]fragment$/;

export interface DuplicateId {
  /** The id without its quotes. */
  from: number;
  to: number;
}

/** Every use of an id that several elements of `doc` have, in source order. */
export function duplicateIds(doc: Text): DuplicateId[] {
  const text = doc.toString();
  if (TEMPLATE_BLOCK.test(text)) return [];
  const byId = new Map<string, DuplicateId[]>();
  /** Starts of the open elements whose content has ids of its own. */
  const separate: number[] = [];
  /** Start of the outermost open element with a condition, or -1. */
  let conditional = -1;

  htmlLanguage.parser.parse(text).iterate({
    enter: ({ name, from, node }) => {
      if (name !== "Element") return;
      const tag = node.getChild("OpenTag") ?? node.getChild("SelfClosingTag");
      if (!tag) return;
      const attributes = tag.getChildren("Attribute");
      const has = (pattern: RegExp) => attributes.some((a) => pattern.test(nameIn(a, "AttributeName", text)));
      const condition = has(CONDITION);
      // The parser ignores the slash of `<app-x *ngIf="a" />` and takes what follows as content.
      if (condition && conditional < 0 && !text.startsWith("/>", tag.to - 2)) conditional = from;
      // A fragment is inserted with its own tag, so that tag's id is separate too.
      const fragment = has(FRAGMENT);
      if (fragment) separate.push(from);
      const id = !condition && conditional < 0 && idOf(attributes, text);
      if (id) {
        const key = `${separate.at(-1) ?? ""} ${text.slice(id.from, id.to)}`;
        const uses = byId.get(key);
        if (uses) uses.push(id);
        else byId.set(key, [id]);
      }
      if (!fragment && SEPARATE.has(nameIn(tag, "TagName", text))) separate.push(from);
    },
    leave: ({ name, from }) => {
      if (name !== "Element") return;
      if (conditional === from) conditional = -1;
      if (separate.at(-1) === from) separate.pop();
    },
  });
  return [...byId.values()]
    .filter((uses) => uses.length > 1)
    .flat()
    .sort((a, b) => a.from - b.from);
}

/** The lower-cased name that child `type` of `node` spells. */
function nameIn(node: SyntaxNode, type: string, text: string): string {
  const child = node.getChild(type);
  return child ? text.slice(child.from, child.to).toLowerCase() : "";
}

/** The value of the first `id` attribute, unless it is empty or a template engine fills it in. */
function idOf(attributes: readonly SyntaxNode[], text: string): DuplicateId | null {
  const attribute = attributes.find((a) => nameIn(a, "AttributeName", text) === "id");
  const quoted = attribute?.getChild("AttributeValue");
  const node = quoted ?? attribute?.getChild("UnquotedAttributeValue");
  if (!node) return null;
  // The closing quote is missing while the value is being typed.
  if (quoted && (node.to - node.from < 2 || text[node.from] !== text[node.to - 1])) return null;
  const inset = quoted ? 1 : 0;
  const id = { from: node.from + inset, to: node.to - inset };
  const value = text.slice(id.from, id.to);
  return value.trim() && !/[{}]/.test(value) ? id : null;
}

/** Marks every use of a repeated id, as an error like IDEA. */
export function htmlDuplicateIdExtension({ path, language, virtual, readOnly, doc: id }: EditorDocContext): Extension {
  if (language !== "html" || virtual || readOnly || id < 0) return [];
  return ViewPlugin.define((view) => {
    const release = holdFileDiagnostics(path, HTML_DUPLICATE_ID_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      const { doc } = view.state;
      const found = doc.length > MAX_LENGTH ? [] : duplicateIds(doc);
      setFileDiagnostics(
        path,
        HTML_DUPLICATE_ID_PRODUCER,
        found.map(({ from, to }) => ({
          range: offsetsToRange(doc, from, to),
          severity: "error",
          message: tx`Duplicate id reference`,
          source: "HTML",
          code: HTML_DUPLICATE_ID_INSPECTION,
        })),
      );
    };
    run();
    return {
      update: ({ docChanged }) => {
        if (!docChanged) return;
        clearTimeout(timer);
        timer = setTimeout(run, DEBOUNCE_MS);
      },
      destroy: () => {
        clearTimeout(timer);
        release();
      },
    };
  });
}
