import { cssLanguage } from "@codemirror/lang-css";
import { javascriptLanguage, jsxLanguage, tsxLanguage, typescriptLanguage } from "@codemirror/lang-javascript";
import { htmlLanguage, type html } from "@codemirror/lang-html";
import { styleTags } from "@lezer/highlight";
import { CSS_TAGS } from "./cssTags";
import { JS_TAGS } from "./jsTags";

type NestedLanguages = NonNullable<NonNullable<Parameters<typeof html>[0]>["nestedLanguages"]>;
type NestedAttributes = NonNullable<NonNullable<Parameters<typeof html>[0]>["nestedAttributes"]>;

// HTML nests the stock parsers; these carry the tags a file of that language gets, so CSS in
// `<style>` and scripts in `<script>` are coloured as in a `.css` or `.js` file.
export const cssParser = cssLanguage.parser.configure({ props: [styleTags(CSS_TAGS)] });
const jsProps = { props: [styleTags(JS_TAGS)] };
const jsParser = javascriptLanguage.parser.configure(jsProps);
export const typescriptParser = typescriptLanguage.parser.configure(jsProps);

/**
 * Script and style bodies: those that need an explicit language beyond the standard HTML
 * defaults, and the defaults themselves with the tags of their own files.
 */
export const HTML_SCRIPT_TYPES: NestedLanguages = [
  {
    tag: "script",
    attrs: (attrs) => {
      const value = attrs.type ?? Object.entries(attrs).find(([name]) => name.toLowerCase() === "type")?.[1];
      const type = value?.split(";", 1)[0]?.trim().toLowerCase();
      return type === "text/html" || type === "text/template";
    },
    parser: htmlLanguage.parser,
  },
  {
    tag: "script",
    attrs: (a) => /^(?:text|application)\/(?:x-)?(?:java|ecma)script-?\d+(?:\.\d+)?$/i.test(a.type ?? ""),
    parser: jsParser,
  },
  { tag: "script", attrs: (a) => a.type === "text/typescript" || a.lang === "ts", parser: typescriptParser },
  {
    tag: "script",
    attrs: (a) => a.type === "text/babel" || a.type === "text/jsx",
    parser: jsxLanguage.parser.configure(jsProps),
  },
  { tag: "script", attrs: (a) => a.type === "text/typescript-jsx", parser: tsxLanguage.parser.configure(jsProps) },
  {
    tag: "script",
    attrs: (a) => !a.type || /^(?:text|application)\/(?:x-)?(?:java|ecma)script$|^module$|^$/i.test(a.type),
    parser: jsParser,
  },
  {
    tag: "style",
    attrs: (a) => {
      const lang = a.lang?.toLowerCase();
      return (
        (!lang || lang === "css" || lang === "postcss") && (!a.type || /^(text\/)?(x-)?(stylesheet|css)$/i.test(a.type))
      );
    },
    parser: cssParser,
  },
];

/** `style="…"` with the tags of a `.css` file. Event handler attributes keep HTML's defaults. */
export const HTML_STYLE_ATTRIBUTE: NestedAttributes = [
  { name: "style", parser: cssLanguage.parser.configure({ top: "Styles", props: [styleTags(CSS_TAGS)] }) },
];
