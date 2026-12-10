import { describe, expect, it } from "vitest";
import { narrowByImports, packageOf } from "./jvmImports";

const classes = ["com.example.a.User", "com.example.b.User", "com.example.User"];
const narrow = (text: string, language = "java", candidates = classes) =>
  narrowByImports(language, text, "User", candidates, (fqn) => fqn);

describe("narrowByImports", () => {
  it("takes the class a single-type import names", () => {
    expect(narrow("package com.example;\n\nimport com.example.a.User;\n")).toEqual(["com.example.a.User"]);
    expect(narrow("package other\n\nimport com.example.b.User\n", "kotlin")).toEqual(["com.example.b.User"]);
  });

  it("then the file's own package, then an on-demand import", () => {
    expect(narrow("package com.example;\nimport com.example.a.*;\n")).toEqual(["com.example.User"]);
    expect(narrow("package other;\nimport com.example.b.*;\n")).toEqual(["com.example.b.User"]);
  });

  it("keeps every candidate when nothing singles one out", () => {
    expect(narrow("package other;\n")).toEqual(classes);
    // An imported class the candidates lack shadows the package's own one.
    expect(narrow("package com.example;\nimport org.acme.User;\n")).toEqual(classes);
    expect(narrow("import com.example.a.User;", "typescript")).toEqual(classes);
    // Unknown packages can't match.
    expect(narrowByImports("java", "import com.example.a.User;", "User", ["x", "y"], () => null)).toEqual(["x", "y"]);
  });

  it("ignores static imports", () => {
    expect(narrow("package other;\nimport static com.example.a.User;\nimport com.example.b.*;\n")).toEqual([
      "com.example.b.User",
    ]);
  });

  it("reads the package declaration", () => {
    expect(packageOf("// header\npackage com.example.a;\n\nclass X {}")).toBe("com.example.a");
    expect(packageOf("class X {}")).toBe("");
  });
});
