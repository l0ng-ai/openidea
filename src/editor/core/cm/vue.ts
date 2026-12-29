/**
 * Vue single-file components: `@codemirror/lang-vue`'s parser over an HTML
 * base that also highlights `<style lang="scss|sass">` with the Sass grammar
 * and `<style lang="less">` with the Less one — stock `vue()` parses every
 * `<style>` as plain CSS, which loses their variables, nesting and mixins.
 */
import { indentNodeProp, LanguageSupport, type LRLanguage, type TreeIndentContext } from "@codemirror/language";
import { html } from "@codemirror/lang-html";
import { lessLanguage } from "@codemirror/lang-less";
import { vue } from "@codemirror/lang-vue";
import { customTagNames } from "./customTags";
import { HTML_SCRIPT_TYPES, HTML_STYLE_ATTRIBUTE } from "./htmlScripts";
import { scriptLanguageScope } from "./languageScope";
import { sassParser } from "./sassParser";

/**
 * WebStorm's Vue code style indents the children of the top-level `<template>` only: code in
 * `<script setup>` or `<style>` starts at the margin, as `npm create vue` writes it.
 */
function elementIndent(context: TreeIndentContext): number | null {
  const after = /^(\s*)(<\/)?/.exec(context.textAfter)!;
  const node = context.node;
  if (node.to <= context.pos + after[0].length) return context.continue();
  const tag = node.firstChild?.getChild("TagName");
  const flat =
    node.parent?.name === "Document" && !!tag && context.state.sliceDoc(tag.from, tag.to).toLowerCase() !== "template";
  return context.lineIndent(node.from) + (after[2] || flat ? 0 : context.unit);
}

export function vueLanguage(): LanguageSupport {
  const base = html({
    selfClosingTags: true,
    nestedAttributes: HTML_STYLE_ATTRIBUTE,
    // `<style>` without `lang` (or with `lang="css"`) is CSS (`HTML_SCRIPT_TYPES`);
    // an explicit SCSS/Sass/Less dialect re-parses it.
    nestedLanguages: [
      ...HTML_SCRIPT_TYPES,
      {
        tag: "style",
        attrs: (a) => a.lang === "scss" || a.lang === "sass",
        parser: sassParser,
      },
      { tag: "style", attrs: (a) => a.lang === "less", parser: lessLanguage.parser },
    ],
  });
  const language = (base.language as LRLanguage).configure({ props: [indentNodeProp.add({ Element: elementIndent })] });
  const support = vue({ base: new LanguageSupport(language, base.support) });
  return new LanguageSupport(support.language, [support.support, customTagNames, scriptLanguageScope]);
}
