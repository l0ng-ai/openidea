import { describe, expect, it } from "vitest";
import type { AiCatalog } from "@/bindings";
import {
  buildInlinePrompt,
  contextWindow,
  extractGeneratedCode,
  resolveInlinePromptModel,
  type InlinePromptContext,
} from "./inlinePromptModel";

const insertCtx: InlinePromptContext = {
  fileName: "main.rs",
  language: "rust",
  before: "fn main() {\n    let x = 1;",
  after: '\n    println!("{x}");\n}',
  selection: null,
};

describe("contextWindow", () => {
  it("returns the text around the range when it fits", () => {
    expect(contextWindow("abcdef", 2, 4)).toEqual({ before: "ab", after: "ef" });
  });

  it("keeps the end of before and the start of after, cut on line boundaries", () => {
    const doc = Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n");
    const { before, after } = contextWindow(doc, doc.indexOf("line50"), doc.indexOf("line51"), 20);
    expect(before).toBe("line48\nline49\n");
    expect(after).toBe("line51\nline52\n");
  });

  it("keeps a partial line when there is no newline inside the budget", () => {
    expect(contextWindow("abcdefghij", 5, 5, 3)).toEqual({ before: "cde", after: "fgh" });
  });
});

describe("buildInlinePrompt", () => {
  it("asks for code at the caret with the surrounding context", () => {
    const prompt = buildInlinePrompt("print x", insertCtx);
    expect(prompt).toContain("You are editing a rust file: main.rs.");
    expect(prompt).toContain("Write code to insert at the caret");
    expect(prompt).toContain("<context>");
    expect(prompt).toContain("<<< caret >>>");
    expect(prompt).toContain("let x = 1;");
    expect(prompt).toContain("Prompt:\nprint x");
    expect(prompt).not.toContain("<selection>");
  });

  it("asks for a replacement of the selection and shows surrounding code separately", () => {
    const prompt = buildInlinePrompt("use a loop", {
      ...insertCtx,
      before: "fn main() {",
      after: "}",
      selection: "OLD_CODE",
    });
    expect(prompt).toContain("Rewrite the selected code");
    expect(prompt).toContain("<selection>\nOLD_CODE\n</selection>");
    expect(prompt).toContain("Surrounding code, for context:");
    // The selection appears once, in its own block, not inside the context.
    expect(prompt.split("OLD_CODE")).toHaveLength(2);
    expect(prompt).toContain("fn main() {");
  });
});

describe("extractGeneratedCode", () => {
  it("unwraps a single fenced reply", () => {
    expect(extractGeneratedCode("```rust\nfn main() {}\n```")).toBe("fn main() {}");
  });

  it("drops a stray leading fence", () => {
    expect(extractGeneratedCode("```rust\nlet x = 1;")).toBe("let x = 1;");
  });

  it("takes plain code as-is and normalizes line endings", () => {
    expect(extractGeneratedCode("  let x = 1;\r\nlet y = 2;  ")).toBe("  let x = 1;\nlet y = 2;");
  });

  it("keeps the first line's indentation from a fenced reply", () => {
    expect(extractGeneratedCode("```rust\n    let x = 1;\n```")).toBe("    let x = 1;");
  });

  it("returns empty for an empty reply", () => {
    expect(extractGeneratedCode("```\n```")).toBe("");
    expect(extractGeneratedCode("  ")).toBe("");
  });
});

const catalog = (services: AiCatalog["services"], bindings: AiCatalog["bindings"] = {}): AiCatalog => ({
  revision: "",
  services,
  bindings,
});

describe("resolveInlinePromptModel", () => {
  it("uses the inlinePrompt binding when its model is enabled", () => {
    const c = catalog(
      [
        {
          id: "s1",
          name: "A",
          preset: "",
          baseUrl: "https://example.test",
          protocol: "chatCompletions",
          models: [{ id: "m1", protocol: "chatCompletions", enabled: true }],
          openaiPath: "",
          anthropicPath: "",
          geminiPath: "",
          timeoutSeconds: 30,
          apiKey: null,
          hasKey: false,
        },
      ],
      { inlinePrompt: { serviceId: "s1", model: "m1", protocol: "chatCompletions", overrides: {} } },
    );
    expect(resolveInlinePromptModel(c)).toEqual({ serviceId: "s1", modelId: "m1", protocol: "chatCompletions" });
  });

  it("falls back to the first enabled model when unbound or disabled", () => {
    const c = catalog([
      {
        id: "s1",
        name: "A",
        preset: "",
        baseUrl: "https://example.test",
        protocol: "chatCompletions",
        models: [
          { id: "off", protocol: "chatCompletions", enabled: false },
          { id: "on", protocol: "chatCompletions", enabled: true },
        ],
        openaiPath: "",
        anthropicPath: "",
        geminiPath: "",
        timeoutSeconds: 30,
        apiKey: null,
        hasKey: false,
      },
    ]);
    expect(resolveInlinePromptModel(c)).toEqual({ serviceId: "s1", modelId: "on", protocol: "chatCompletions" });
  });

  it("returns null when nothing is enabled", () => {
    expect(resolveInlinePromptModel(catalog([]))).toBeNull();
  });
});
