import { sassLanguage } from "@codemirror/lang-sass";
import { styleTags } from "@lezer/highlight";
import { CSS_TAGS } from "./cssTags";

/** SCSS / Sass in a component's `<style lang="scss">`, with the tags of a `.scss` file. */
export const sassParser = sassLanguage.parser.configure({ props: [styleTags(CSS_TAGS)] });
