import { describe, expect, it } from "vitest";
import { componentRegistration, globalComponentRegistration, tagNameAt } from "./vueComponentRegistration";

const SFC = [
  "<template>",
  "  <div>",
  "    <ai-qa-entry></ai-qa-entry>",
  "    <OnlineView />",
  "    <opinion-but />",
  "  </div>",
  "</template>",
  "<script>",
  "import aiQaEntry from '@/views/ai-qa-entry'",
  "import OnlineView from './OnlineView.vue'",
  "import Opinion from './Opinion.vue'",
  "export default {",
  "  name: 'App',",
  "  components: {",
  "    OnlineView,",
  "    'opinion-but': Opinion,",
  "    aiQaEntry",
  "  },",
  "  data() { return { a: { b: 1 } } },",
  "}",
  "</script>",
].join("\n");
const word = (range: { from: number; to: number } | null) => (range ? SFC.slice(range.from, range.to) : null);

describe("Vue Options API component registration (#9037)", () => {
  it("reads the tag name under the caret, in opening and closing tags", () => {
    const at = SFC.indexOf("ai-qa-entry") + 3;
    expect(tagNameAt(SFC, at)).toEqual({ name: "ai-qa-entry", from: SFC.indexOf("ai-qa-entry") });
    expect(tagNameAt(SFC, SFC.indexOf("</ai-qa-entry") + 4)?.name).toBe("ai-qa-entry");
    expect(tagNameAt(SFC, SFC.indexOf("name: 'App'") + 2)).toBeNull();
  });

  it("finds the entry for kebab, camel and Pascal names, and a quoted key's value", () => {
    const shorthand = componentRegistration(SFC, "ai-qa-entry");
    expect(word(shorthand)).toBe("aiQaEntry");
    expect(shorthand!.from).toBe(SFC.lastIndexOf("aiQaEntry"));
    expect(word(componentRegistration(SFC, "OnlineView"))).toBe("OnlineView");
    expect(SFC.slice(0, componentRegistration(SFC, "OnlineView")!.from)).toContain("components: {");
    expect(word(componentRegistration(SFC, "opinion-but"))).toBe("Opinion");
    expect(componentRegistration(SFC, "el-button")).toBeNull();
  });
});


const GLOBAL = [
  "import Vue from 'vue'",
  "import CellGroup from './cell/zhjm-cell-group.vue'",
  "import Other from './other.vue'",
  "Vue.component('zhjm-cell-group', CellGroup)",
  "Vue.component(Other.name, Other)",
  "const x = Vue.componentMissing(1, 2)",
].join("\n");
const globalWord = (range: { from: number; to: number } | null) => (range ? GLOBAL.slice(range.from, range.to) : null);

describe("Vue 2 global component registration (#11163)", () => {
  it("finds the binding a Vue.component('tag', Binding) registration imports", () => {
    const at = globalComponentRegistration(GLOBAL, "zhjm-cell-group");
    expect(globalWord(at)).toBe("CellGroup");
    expect(at!.from).toBe(GLOBAL.indexOf("CellGroup", GLOBAL.indexOf("Vue.component")));
  });

  it("accepts the component's PascalCase name, also registered via its .name", () => {
    expect(globalWord(globalComponentRegistration(GLOBAL, "Other"))).toBe("Other");
    expect(globalWord(globalComponentRegistration(GLOBAL, "ZhjmCellGroup"))).toBe("CellGroup");
  });

  it("ignores other calls, other tags and calls that are not registrations", () => {
    expect(globalComponentRegistration(GLOBAL, "Missing")).toBeNull();
    expect(globalComponentRegistration(GLOBAL, "componentMissing")).toBeNull();
    expect(globalComponentRegistration(SFC, "ai-qa-entry")).toBeNull();
  });
});
