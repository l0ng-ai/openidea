import { describe, expect, it } from "vitest";
import { gistBody, parseGistOptions } from "./model";

describe("gistBody", () => {
  it("is secret unless asked otherwise and keys files by name", () => {
    expect(gistBody([{ name: "a.py", content: "print(1)\n" }], "  demo ", true)).toEqual({
      description: "demo",
      public: false,
      files: { "a.py": { content: "print(1)\n" } },
    });
    expect(gistBody([{ name: "a.py", content: "x" }], "", false).public).toBe(true);
  });

  it("drops blank files and makes repeated names unique", () => {
    const body = gistBody(
      [
        { name: "index.ts", content: "a" },
        { name: "index.ts", content: "b" },
        { name: "Makefile", content: "c" },
        { name: "Makefile", content: "d" },
        { name: "empty.txt", content: " \n" },
        { name: " ", content: "e" },
      ],
      "",
      true,
    );
    expect(Object.keys(body.files)).toEqual(["index.ts", "index (2).ts", "Makefile", "Makefile (2)", "snippet.txt"]);
  });
});

describe("parseGistOptions", () => {
  it("falls back to IntelliJ's defaults for missing or malformed values", () => {
    expect(parseGistOptions(null)).toEqual({ secret: true, openInBrowser: true, copyUrl: false });
    expect(parseGistOptions({ secret: false, copyUrl: "yes" })).toEqual({
      secret: false,
      openInBrowser: true,
      copyUrl: false,
    });
  });
});
