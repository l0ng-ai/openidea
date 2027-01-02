import { describe, expect, it } from "vitest";
import type { CodeAction } from "@/bindings";
import { generateActionIcon, isGenerateAction } from "./generate";

const action = (title: string, kind: string | null = null, data: unknown = null) =>
  ({ title, kind, data }) as CodeAction;

describe("Generate action filter", () => {
  it.each([
    "Add test for Add",
    "Declare missing methods of I",
    "Add methods to T to implement an interface...",
    "Generate toString()",
    "Generate constructor",
    "Implement interface 'I'",
    "Override methods",
    "Add missing members",
    "Add missing default members",
    "Add missing methods",
    "Add missing trait items",
    "Add missing fields",
    "Add missing match arms",
    "Add missing branches",
    "Add derive",
    "Add impl",
    "Add getter",
    "Create constructor",
  ])("includes %s", (title) => expect(isGenerateAction(action(title))).toBe(true));

  it("accepts source.addTest independently of its title and advertised kinds", () => {
    expect(isGenerateAction(action("Localized test action", "source.addTest"))).toBe(true);
  });

  it.each([
    ["生成构造器", "source.generate"],
    ["生成 getter 和 setter", "source.generate.accessors"],
  ])("accepts %s by its %s kind", (title, kind) => {
    expect(isGenerateAction(action(title, kind))).toBe(true);
  });

  it("includes java-analyzer's localized Implement Methods quick fix in Generate", () => {
    const implement = action("实现 2 个抽象方法", "quickfix", { id: "implement_methods" });
    expect(isGenerateAction(implement)).toBe(true);
    expect(generateActionIcon(implement)).toBe("gutter-implemented");
    expect(isGenerateAction(action("把类改成 abstract", "quickfix", { id: "make_class_abstract" }))).toBe(false);
  });

  it("excludes a localized quick fix", () => {
    expect(isGenerateAction(action("添加缺少的 import", "quickfix"))).toBe(false);
  });

  it("excludes import and fixAll source actions regardless of title", () => {
    expect(isGenerateAction(action("Add missing imports", "source.addMissingImports"))).toBe(false);
    expect(isGenerateAction(action("Generate missing imports", "source.addMissingImports.ts"))).toBe(false);
    expect(isGenerateAction(action("Organize imports", "source.organizeImports"))).toBe(false);
    expect(isGenerateAction(action("Generate imports", "source.fixAll"))).toBe(false);
  });

  it.each([
    "Browse documentation for type T",
    "Extract declarations to new file",
    "Add import",
    "Add missing import",
    "Add missing imports",
    "Add all missing imports",
    "Add missing return statement",
    "Add test framework",
    "Add methods to documentation",
    "Declare variable",
    "Split package",
  ])("excludes %s", (title) => expect(isGenerateAction(action(title))).toBe(false));
});
