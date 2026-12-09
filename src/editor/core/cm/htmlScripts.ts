import { javascriptLanguage } from "@codemirror/lang-javascript";
import { htmlLanguage, type html } from "@codemirror/lang-html";

type NestedLanguages = NonNullable<NonNullable<Parameters<typeof html>[0]>["nestedLanguages"]>;

/** Script bodies that need an explicit language beyond the standard HTML defaults. */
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
    parser: javascriptLanguage.parser,
  },
];
