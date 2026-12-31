import { describe, expect, it } from "vitest";
import { classifySuggestionQuery, relativeLinkPath } from "./linkSuggestions";

describe("linkSuggestions helpers", () => {
  it("computes Markdown-friendly relative link paths across sibling, nested, and parent folders", () => {
    expect(relativeLinkPath("/repo/docs/guide.md", "/repo/docs/api.md")).toBe("./api.md");
    expect(relativeLinkPath("/repo/README.md", "/repo/docs/nested/spec.md")).toBe("./docs/nested/spec.md");
    expect(relativeLinkPath("/repo/docs/guide.md", "/repo/src/App.tsx")).toBe("../src/App.tsx");
    expect(relativeLinkPath("/repo/docs/guide.md", "/repo/docs/my notes.md")).toBe("./my%20notes.md");
  });

  it("classifies #heading, relative/root path, workspace, and external URL queries", () => {
    expect(classifySuggestionQuery("")).toEqual({ kind: "none" });
    expect(classifySuggestionQuery("", true)).toEqual({ kind: "heading", filter: "" });
    expect(classifySuggestionQuery("#alerts")).toEqual({ kind: "heading", filter: "alerts" });
    expect(classifySuggestionQuery("https://example.com")).toEqual({ kind: "none" });
    expect(classifySuggestionQuery("mailto:alice@example.com")).toEqual({ kind: "none" });
    expect(classifySuggestionQuery("./docs/ap")).toEqual({
      kind: "path",
      dirPrefix: "./docs/",
      baseFilter: "ap",
    });
    expect(classifySuggestionQuery("../")).toEqual({
      kind: "path",
      dirPrefix: "../",
      baseFilter: "",
    });
    expect(classifySuggestionQuery("architecture")).toEqual({
      kind: "workspace",
      query: "architecture",
    });
  });
});
