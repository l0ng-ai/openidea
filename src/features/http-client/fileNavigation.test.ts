import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { fileReferenceAt } from "./fileNavigation";

const doc = Text.of([
  "POST http://x/api",
  "",
  "< ./body.json",
  "> handler.js",
  "> {% client.test('ok', () => {}); %}",
  ">> out/result.json",
  "<> 2026-11-10T135253.200.json",
]);
const at = (line: number, col: number) => fileReferenceAt(doc, doc.line(line).from + col);

describe("fileReferenceAt", () => {
  it("finds the file a body, handler, redirect or saved-response line names", () => {
    expect(at(3, 4)).toMatchObject({ value: "./body.json", response: false });
    expect(at(4, 3)).toMatchObject({ value: "handler.js", response: false });
    expect(at(6, 5)).toMatchObject({ value: "out/result.json", response: false });
    expect(at(7, 10)).toMatchObject({ value: "2026-11-10T135253.200.json", response: true });
  });

  it("finds the file whose variables are substituted", () => {
    expect(fileReferenceAt(Text.of(["<@ ./body.json"]), 5)).toMatchObject({ value: "./body.json", from: 3, to: 14 });
    expect(fileReferenceAt(Text.of(["<@./body.json"]), 5)).toBeNull();
  });

  it("ignores inline handler scripts, the marker itself and other lines", () => {
    expect(at(5, 6)).toBeNull();
    expect(at(7, 0)).toBeNull();
    expect(at(1, 6)).toBeNull();
  });
});

const directives = Text.of(["import ./auth.http", "run ./orders.http", "run ./leaf.http (@host=x)", "run #login"]);
const directiveAt = (line: number, col: number) => fileReferenceAt(directives, directives.line(line).from + col);

describe("import and run paths", () => {
  it("path after import", () => {
    expect(directiveAt(1, 10)).toMatchObject({ value: "./auth.http", response: false });
  });

  it("path after run", () => {
    expect(directiveAt(2, 6)).toMatchObject({ value: "./orders.http", response: false });
  });

  it("path before (@…)", () => {
    const hit = directiveAt(3, 6);
    expect(hit).toMatchObject({ value: "./leaf.http", response: false });
    expect(hit?.value).not.toContain("@host");
    expect(directiveAt(3, "run ./leaf.http ".length)).toBeNull();
  });

  it("#name is not a path", () => {
    expect(directiveAt(4, 5)).toBeNull();
  });
});

describe("run path with spaces", () => {
  const runAt = (text: string, col: number) => {
    const d = Text.of([text]);
    return fileReferenceAt(d, col);
  };
  const target = (text: string) => {
    const hit = runAt(text, text.indexOf("./") + 2);
    return hit ? hit.value : null;
  };

  it("covers the whole path from any position, up to the overrides", () => {
    const line = "run ./api cases/login.http (@host=x.test)";
    const from = "run ".length;
    const to = from + "./api cases/login.http".length;
    for (const col of [from, from + 3, "run ./api".length, "run ./api ".length, to - 3, to]) {
      expect(runAt(line, col)).toMatchObject({ value: "./api cases/login.http", from, to, response: false });
    }
    expect(runAt(line, to + 1)).toBeNull();
    expect(runAt(line, line.indexOf("@host"))).toBeNull();
  });

  it("splits overrides by the rules of the run parser", () => {
    expect(target("run ./a b.http")).toBe("./a b.http");
    expect(target("run   ./a b.http   ")).toBe("./a b.http");
    expect(target("run ./a.http (@host=x, @t=1)")).toBe("./a.http");
    expect(target("run ./a.http   (@host=x)")).toBe("./a.http");
    expect(target("run ./a.http (@host)")).toBe("./a.http (@host)");
    expect(target("run ./a.http (@=x)")).toBe("./a.http (@=x)");
    expect(target("run ./a.http (@host=x")).toBe("./a.http (@host=x");
    expect(target("run ./a.http (@a=(b))")).toBe("./a.http");
    expect(target("run ./a.http (@a=1) (@b=2)")).toBe("./a.http (@a=1)");
    expect(target("run ./cases/a b.rest")).toBe("./cases/a b.rest");
  });

  it("has no link without a file target", () => {
    expect(runAt("run (@a=1)", 6)).toBeNull();
    expect(runAt("run #name", 6)).toBeNull();
    expect(runAt("run #name (@a=1)", 6)).toBeNull();
  });

  it("does not extend import to a path with spaces", () => {
    const d = Text.of(["import ./a b.http"]);
    expect(fileReferenceAt(d, 9)).toBeNull();
    expect(fileReferenceAt(d, 14)).toBeNull();
  });
});
