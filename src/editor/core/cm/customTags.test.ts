import { describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { isCustomTagName } from "./customTags";
import { renderLineContent } from "./renderLineContent";
import { svelte } from "./svelte";
import { vueLanguage } from "./vue";

describe("Vue custom tag names", () => {
  it("are PascalCase, hyphenated or member names", () => {
    expect(["Icon", "el-input", "router-view", "item.icon"].map(isCustomTagName)).toEqual([true, true, true, true]);
    expect(["div", "template", "span", "slot"].map(isCustomTagName)).toEqual([false, false, false, false]);
  });

  it("keep their colour in a line preview of a line off screen, as sticky lines show it (#9020)", () => {
    const doc = `<template>\n  <DetailLayout :a="1">\n    <el-space>\n      <div>x</div>\n    </el-space>\n  </DetailLayout>\n</template>\n`;
    // No view: the preview must not depend on which lines a view has on screen.
    const state = EditorState.create({ doc, extensions: vueLanguage() });
    ensureSyntaxTree(state, doc.length, 5000);
    const marked = (lineNo: number) => {
      const el = document.createElement("div");
      renderLineContent(state, lineNo, el);
      return [...el.querySelectorAll(".cm-customTagName")].map((e) => e.textContent);
    };
    expect(marked(1)).toEqual(["template"]);
    expect(marked(2)).toEqual(["DetailLayout"]);
    expect(marked(3)).toEqual(["el-space"]);
    expect(marked(4)).toEqual([]);
  });

  it("get their own colour in templates, opening and closing tags alike", () => {
    const doc = `<template>\n  <div><Icon /><el-input v-model="x"></el-input></div>\n</template>\n<script setup>\nconst a = 1 < 2\n</script>\n`;
    const view = new EditorView({
      state: EditorState.create({ doc, extensions: vueLanguage() }),
      parent: document.body,
    });
    ensureSyntaxTree(view.state, doc.length, 5000);
    view.dispatch({}); // let the plugin see the finished tree
    const marked = [...view.dom.querySelectorAll(".cm-customTagName")].map((el) => el.textContent);
    view.destroy();
    expect(marked).toEqual(["template", "Icon", "el-input", "el-input", "template", "script", "script"]);
  });

  it("include the component's top-level blocks but not a `<template>` inside the template (#8602)", () => {
    const doc = `<template>\n  <MyComponent>\n    <template #default><div>hi</div></template>\n  </MyComponent>\n</template>\n\n<script setup lang="ts">\n</script>\n\n<style scoped>\n</style>\n<i18n lang="json">{}</i18n>\n`;
    const view = new EditorView({
      state: EditorState.create({ doc, extensions: vueLanguage() }),
      parent: document.body,
    });
    ensureSyntaxTree(view.state, doc.length, 5000);
    view.dispatch({});
    const marked = [...view.dom.querySelectorAll(".cm-customTagName")].map((el) => el.textContent);
    view.destroy();
    expect(marked).toEqual([
      "template",
      "MyComponent",
      "MyComponent",
      "template",
      "script",
      "script",
      "style",
      "style",
      "i18n",
      "i18n",
    ]);
  });
});

describe("Svelte component tag names", () => {
  it("get their own colour, but top-level elements, scripts and styles don't", () => {
    const doc = `<script>let a;</script>\n<div><Icon /></div>\n{#if a}<Sheet open={a}>x</Sheet>{/if}\n<style>b{}</style>\n`;
    const view = new EditorView({ state: EditorState.create({ doc, extensions: svelte() }), parent: document.body });
    ensureSyntaxTree(view.state, doc.length, 5000);
    view.dispatch({});
    const marked = [...view.dom.querySelectorAll(".cm-customTagName")].map((el) => el.textContent);
    view.destroy();
    expect(marked).toEqual(["Icon", "Sheet", "Sheet"]);
  });
});
