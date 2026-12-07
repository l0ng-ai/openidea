import { describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { isCustomTagName } from "./customTags";
import { vueLanguage } from "./vue";

describe("Vue custom tag names", () => {
  it("are PascalCase or hyphenated names", () => {
    expect(["Icon", "el-input", "router-view", "MyButton"].map(isCustomTagName)).toEqual([true, true, true, true]);
    expect(["div", "template", "span", "slot"].map(isCustomTagName)).toEqual([false, false, false, false]);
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
