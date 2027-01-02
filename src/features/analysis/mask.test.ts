import { describe, expect, it } from "vitest";
import { escapeScopeGlob, maskMatcher, maskScopePattern } from "./mask";

describe("mask scope patterns", () => {
  it("turns include and exclude globs into a case-insensitive scope pattern", () => {
    expect(maskScopePattern("")).toBe("file:*");
    expect(maskScopePattern("*.ts")).toBe("file:*.[tT][sS]");
    expect(maskScopePattern("*.ts, !b.ts")).toBe("file:*.[tT][sS] && !(file:[bB].[tT][sS])");
    expect(maskScopePattern("*.sh, *.PY; !test_*")).toBe(
      "(file:*.[sS][hH] || file:*.[pP][yY]) && !(file:[tT][eE][sS][tT]_*)",
    );
    expect(maskScopePattern("?.c")).toBe("file:?.[cC]");
    expect(maskScopePattern("!*.min.js")).toBe("file:* && !(file:*.[mM][iI][nN].[jJ][sS])");
    expect(maskScopePattern("*.ts, !a.ts, !b.ts")).toBe(
      "file:*.[tT][sS] && !(file:[aA].[tT][sS] || file:[bB].[tT][sS])",
    );
  });

  it("escapes scope operators and glob specials in file names", () => {
    expect(maskScopePattern("a(b).ts && x|y")).toBe("file:[aA]\\([bB]\\).[tT][sS] \\&\\& [xX]\\|[yY]");
    expect(escapeScopeGlob("src (old) & [x]")).toBe("src \\(old\\) \\& \\[x\\]");
  });

  it("treats globs with a path separator as matching no file name", () => {
    expect(maskScopePattern("src/*.ts")).toBe("(file:*&&!file:*)");
    expect(maskScopePattern("src/*.ts, *.py")).toBe("file:*.[pP][yY]");
    expect(maskScopePattern("!src/*.ts")).toBe("file:*");
  });

  it("reads braces as alternatives of one mask", () => {
    expect(maskScopePattern("*.{ts,js}")).toBe("(file:*.[tT][sS] || file:*.[jJ][sS])");
    expect(maskScopePattern("*.py, !*.{min,dev}.py")).toBe(
      "file:*.[pP][yY] && !(file:*.[mM][iI][nN].[pP][yY] || file:*.[dD][eE][vV].[pP][yY])",
    );
    expect(maskScopePattern("{src/*,a}.c")).toBe("file:[aA].[cC]");
  });
});

describe("mask matcher", () => {
  const matching = (mask: string, names: string[]) => names.filter(maskMatcher(mask));

  it("reads braces as alternatives of one mask", () => {
    const names = ["a.ts", "a.tsx", "a.test.ts", "a.spec.tsx", "a.js", "tsx}"];
    expect(matching("*.{ts,tsx}", names)).toEqual(["a.ts", "a.tsx", "a.test.ts", "a.spec.tsx"]);
    expect(matching("*.{ts, tsx}; !*.{test,spec}.*", names)).toEqual(["a.ts", "a.tsx"]);
    expect(matching("*.ts{,x}, *.js", names)).toEqual(["a.ts", "a.tsx", "a.test.ts", "a.spec.tsx", "a.js"]);
    expect(matching("*.{j{s,sx},t{s,sx}}", ["a.js", "a.jsx", "a.ts", "a.tsx", "a.css"])).toEqual([
      "a.js",
      "a.jsx",
      "a.ts",
      "a.tsx",
    ]);
  });

  it("keeps a brace without its pair literal", () => {
    const names = ["a{b.ts", "a}b.ts", "main.rs"];
    expect(matching("a{b.*, *.rs", names)).toEqual(["a{b.ts", "main.rs"]);
    expect(matching("a}b.*, *.rs", names)).toEqual(["a}b.ts", "main.rs"]);
  });
});
