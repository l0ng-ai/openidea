import { describe, expect, it } from "vitest";
import { diffSideExtensions, type EditorDocContext } from "@/editor/api";
import { activateDiffLsp } from ".";

describe("diff window language features", () => {
  it("gives the panes of a window without editor tabs the editor's semantic colours", () => {
    const ctx = { doc: 1, path: "/p/AttachmentTypeResource.java", language: "java" } as EditorDocContext;
    expect(diffSideExtensions(ctx)).toEqual([]);
    const off = activateDiffLsp();
    try {
      expect(diffSideExtensions(ctx).flat()).not.toHaveLength(0);
    } finally {
      off();
    }
    expect(diffSideExtensions(ctx)).toEqual([]);
  });
});
