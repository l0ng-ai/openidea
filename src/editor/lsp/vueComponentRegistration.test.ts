import { describe, expect, it } from "vitest";
import { componentRegistration, tagNameAt } from "./vueComponentRegistration";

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
