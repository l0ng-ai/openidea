import { describe, expect, it } from "vitest";
import { escapeScopeGlob, maskScopePattern } from "./mask";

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
});
