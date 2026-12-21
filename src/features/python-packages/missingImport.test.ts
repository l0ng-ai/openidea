import { describe, expect, it } from "vitest";
import { missingModule, packageFor } from "./missingImport";

describe("missingModule", () => {
  it("reads the module of each type checker's unresolved-import diagnostic", () => {
    expect(missingModule("reportMissingImports", "requests", 'Import "requests" could not be resolved')).toBe(
      "requests",
    );
    expect(
      missingModule(
        "reportMissingModuleSource",
        "yaml.parser",
        'Import "yaml.parser" could not be resolved from source',
      ),
    ).toBe("yaml");
    expect(missingModule("unresolved-import", "numpy", "Cannot resolve imported module `numpy`")).toBe("numpy");
    expect(missingModule("missing-import", "cv2", "Cannot find module `cv2`")).toBe("cv2");
  });

  it("falls back to the name the message quotes when the range covers more", () => {
    expect(missingModule("unresolved-import", "import torch as t", "Cannot resolve imported module `torch.nn`")).toBe(
      "torch",
    );
  });

  it("leaves out other diagnostics and relative imports", () => {
    expect(missingModule("reportAttributeAccessIssue", "requests", 'Cannot access "x"')).toBeNull();
    expect(missingModule(null, "requests", 'Import "requests" could not be resolved')).toBeNull();
    expect(missingModule("reportMissingImports", ".sibling", 'Import ".sibling" could not be resolved')).toBeNull();
    expect(missingModule("unresolved-import", "..", "Cannot resolve imported module `..utils`")).toBeNull();
  });
});

describe("packageFor", () => {
  it("maps import names to the distributions that provide them", () => {
    expect(packageFor("cv2")).toBe("opencv-python");
    expect(packageFor("PIL")).toBe("Pillow");
    expect(packageFor("yaml")).toBe("PyYAML");
    expect(packageFor("sklearn")).toBe("scikit-learn");
    expect(packageFor("bs4")).toBe("beautifulsoup4");
    expect(packageFor("requests")).toBe("requests");
  });

  it("offers nothing for the standard library", () => {
    for (const module of ["os", "asyncio", "tomllib", "distutils", "_thread"]) expect(packageFor(module)).toBeNull();
  });
});
