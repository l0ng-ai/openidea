/** Issue #8541: a declaration's own `//` lines document it when the server reports none. */
import { describe, expect, it } from "vitest";
import { commentsAbove } from "./lineComments";
import { hasProse } from "./markdown";

const markdown = (value: string) => ({ kind: "markdown" as const, value });

describe("commentsAbove", () => {
  const lines = [
    "export default {",
    "  /** 2023-9-11 the initials */",
    "  ssoKFGLInitial: 'ssoKFGLInitial',",
    "  // The usage type of an infusion sheet (1 by default)",
    "  fykUsage: 'fykUsage',",
    "};",
  ];

  it("reads the // lines directly above the line, without taking the block above them", () => {
    expect(commentsAbove(lines, 4)).toBe("The usage type of an infusion sheet (1 by default)");
  });

  it("reads a block comment and leaves its stars out", () => {
    expect(commentsAbove(lines, 2)).toBe("2023-9-11 the initials");
  });

  it("stops at a blank line, so an unrelated comment above is not this line's", () => {
    const spaced = ["// a file header", "", "const x = 1;"];
    expect(commentsAbove(spaced, 2)).toBeNull();
  });

  it("reads several // lines in order, and a multi-line block", () => {
    expect(commentsAbove(["// one", "// two", "const x = 1;"], 2)).toBe("one\ntwo");
    const block = ["/**", " * First.", " * Second.", " */", "const x = 1;"];
    expect(commentsAbove(block, 4)).toBe("First.\nSecond.");
  });

  it("ignores a line comment marker inside code and a lone asterisk line", () => {
    expect(commentsAbove(["const url = 'http://x';", "const y = 1;"], 1)).toBeNull();
    expect(commentsAbove(["/**", " */", "const x = 1;"], 2)).toBeNull();
  });
});

describe("hasProse", () => {
  it("counts a signature alone as no prose, and a sentence under it as prose", () => {
    expect(hasProse(markdown("```typescript\n(property) fykUsage: string\n```"))).toBe(false);
    expect(hasProse(markdown("```typescript\n(property) fykUsage: string\n```\n\nWhat it means"))).toBe(true);
    expect(hasProse(markdown("Plain text"))).toBe(true);
  });
});
