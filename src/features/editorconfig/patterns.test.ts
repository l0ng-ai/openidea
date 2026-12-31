import { describe, expect, it } from "vitest";
import { covers, disjoint, parsePattern } from "./patterns";

const compare = (compared: typeof covers, a: string, b: string) => compared(parsePattern(a), parsePattern(b));

describe("covers", () => {
  it.each([
    ["*", "*.md"],
    ["*", "docs/**/*.{md,txt}"],
    ["**", "Makefile"],
    ["**/*", "a/b.c"],
    ["*.js", "*.min.js"],
    ["*.js", "lib/**.js"],
    ["*.js", "/webpack.config.js"],
    ["**/*.js", "*.js"],
    ["*.js", "**/*.js"],
    ["*.{js,ts}", "*.ts"],
    ["*.{js,ts}", "{*.ts,src/*.js}"],
    ["{*.js,*.ts}", "*.{ts,js}"],
    ["*.ts{,x}", "*.tsx"],
    ["{package.json,*.yml}", "{package.json,.travis.yml}"],
    ["docs/**", "docs/*.md"],
    ["/docs/**", "docs/api/index.md"],
    ["*.[ch]", "*.[ch]"],
  ])("[%s] covers [%s]", (a, b) => {
    expect(compare(covers, a, b)).toBe(true);
  });

  it.each([
    ["*.md", "*"],
    ["*.ts", "*.{js,ts}"],
    ["*.js", "*.jsx"],
    ["*.JS", "*.js"],
    // With a `/` anywhere in it the pattern starts at the folder of the .editorconfig.
    ["/*.js", "*.js"],
    ["/*", "*.js"],
    ["{*.js,lib/*.ts}", "*.js"],
    ["/Makefile", "Makefile"],
    ["docs/*", "docs/api/index.md"],
    ["docs/**", "docs2/a.md"],
    ["docs/**", "**/docs/a.md"],
    ["d?cs/**", "docs/a.md"],
    ["*_test.*", "a_test.go"],
    ["?.js", "a.js"],
    // Patterns it can't tell about.
    ["docs/{**,x}", "docs/api/*.md"],
    ["docs/{*,a}*", "docs/api/*.md"],
    ["{*,a}*/*.js", "a/b/x.js"],
    ["*{,x}*/*.js", "a/b/x.js"],
    ["**{/a,b}", "a"],
    ["*.[ch]", "*.c"],
    ["/*.[ch]", "*.[ch]"],
    ["*", "*.[ch]"],
    ["*", "*.{js"],
    ["*.{js}", "*.js"],
    ["{1..3}", "2"],
    ["{a,{b,c}}", "b"],
    ["*", "a\\*"],
  ])("[%s] does not cover [%s]", (a, b) => {
    expect(compare(covers, a, b)).toBe(false);
  });

  it("gives up on a pattern that stands for too many names", () => {
    const many = `{${Array.from({ length: 30 }, (_, i) => i).join(",")}}`;
    expect(compare(covers, "*", many)).toBe(true);
    expect(compare(covers, "*", many + many)).toBe(false);
  });
});

describe("disjoint", () => {
  it.each([
    ["*.js", "*.ts", true],
    ["*.{js,ts}", "{Makefile,docs/*.md}", true],
    ["*.js", "*.min.js", false],
    ["*", "*.js", false],
    ["*_test.*", "*.go", false],
    ["lib/**", "*.js", false],
    ["*.{js,ts}", "a.{ts,md}", false],
    ["package.json", "web/package.json", false],
    ["*.[ch]", "*.js", false],
  ])("[%s] and [%s]: %s", (a, b, expected) => {
    expect(compare(disjoint, a, b)).toBe(expected);
    expect(compare(disjoint, b, a)).toBe(expected);
  });
});
