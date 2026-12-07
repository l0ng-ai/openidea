import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { leadingCommentDoc } from "./hover";

function doc(text: string) {
  return EditorState.create({ doc: text }).doc;
}

describe("leadingCommentDoc", () => {
  it("collects consecutive `//` lines above the declaration", () => {
    const d = doc("const a = 1;\n\n// one\n// two\nfykUsage: 'x',");
    expect(leadingCommentDoc(d, 4)).toBe("one\ntwo");
  });

  it("strips markers from a plain block comment", () => {
    const d = doc("/* 2023-9-11 note */\nssoKey: 'x',");
    expect(leadingCommentDoc(d, 1)).toBe("2023-9-11 note");
  });

  it("reads a multi-line plain block comment in order", () => {
    const d = doc("/* first\n* second\n*/\nfoo: 1,");
    expect(leadingCommentDoc(d, 3)).toBe("first\nsecond");
  });

  it("yields nothing for a JSDoc block (the server already documents it)", () => {
    const d = doc("/** jsdoc */\nssoKey: 'x',");
    expect(leadingCommentDoc(d, 1)).toBeNull();
  });

  it("yields nothing when the line above is code", () => {
    const d = doc("const a = 1;\nfykUsage: 'x',");
    expect(leadingCommentDoc(d, 1)).toBeNull();
  });

  it("stops at a blank line", () => {
    const d = doc("// far above\n\n// near\nfykUsage: 'x',");
    expect(leadingCommentDoc(d, 3)).toBe("near");
  });
});
