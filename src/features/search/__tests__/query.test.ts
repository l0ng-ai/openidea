import { describe, expect, it } from "vitest";
import { parseLocationQuery, selectionOf } from "../common/query";

describe("parseLocationQuery", () => {
  it("passes plain text through", () => {
    expect(parseLocationQuery("OrderController")).toEqual({ text: "OrderController", line: null, col: null });
  });

  it("parses :line and :line:col (1-based in, 0-based out)", () => {
    expect(parseLocationQuery("File.kt:42")).toEqual({ text: "File.kt", line: 41, col: null });
    expect(parseLocationQuery("File.kt:42:5")).toEqual({ text: "File.kt", line: 41, col: 4 });
    expect(parseLocationQuery("src/a.ts:10:")).toEqual({ text: "src/a.ts", line: 9, col: null });
  });

  it("parses stack-trace style (line) suffixes", () => {
    expect(parseLocationQuery("Main.java(12)")).toEqual({ text: "Main.java", line: 11, col: null });
    expect(parseLocationQuery("lib.rs(3,7)")).toEqual({ text: "lib.rs", line: 2, col: 6 });
  });

  it("parses the line of a repository link", () => {
    expect(parseLocationQuery("src/a.ts#L42")).toEqual({ text: "src/a.ts", line: 41, col: null });
    expect(parseLocationQuery("src/a.ts#L42C5")).toEqual({ text: "src/a.ts", line: 41, col: 4 });
    expect(parseLocationQuery("docs/README.md?plain=1#L42")).toEqual({ text: "docs/README.md", line: 41, col: null });
    expect(parseLocationQuery("build/Makefile#L7")).toEqual({ text: "build/Makefile", line: 6, col: null });
    expect(parseLocationQuery('"My File.ts"#L7')).toEqual({ text: "My File.ts", line: 6, col: null });
    expect(parseLocationQuery("file:///repo/My%20File.ts#L3", "/repo")).toEqual({
      text: "My File.ts",
      line: 2,
      col: null,
    });
  });

  it("opens the start of a linked range", () => {
    for (const range of ["#L42-L50", "#L42-50", "#L42C5-L50C9"])
      expect(parseLocationQuery(`src/a.ts${range}`)).toMatchObject({ text: "src/a.ts", line: 41 });
  });

  it("parses bracket, query and worded line suffixes", () => {
    expect(parseLocationQuery("Foo.kt[12]")).toEqual({ text: "Foo.kt", line: 11, col: null });
    expect(parseLocationQuery("Foo.kt[12,5]")).toEqual({ text: "Foo.kt", line: 11, col: 4 });
    expect(parseLocationQuery("foo.ts?l=5")).toEqual({ text: "foo.ts", line: 4, col: null });
    expect(parseLocationQuery("foo.py on line 3")).toEqual({ text: "foo.py", line: 2, col: null });
    expect(parseLocationQuery('"src/my foo.py" at line 3')).toEqual({ text: "src/my foo.py", line: 2, col: null });
  });

  it("keeps names that only look like a location", () => {
    for (const name of [
      "app/[id]/page.tsx",
      "[slug]",
      "[12]",
      "#L42",
      "data[1]",
      "app/[12]",
      "a.ts[0]",
      "CacheLevel#L2",
      "com.acme.CacheLevel#L2",
      "a.ts#L0",
      "Foo#Label",
      "a.ts#L4x",
      "a.ts#section",
      "?l=5",
      "draw on line",
      "online 3",
    ])
      expect(parseLocationQuery(name)).toEqual({ text: name, line: null, col: null });
  });

  it("accepts a location after the closing quote of a path", () => {
    expect(parseLocationQuery('"README.md":2:3')).toEqual({ text: "README.md", line: 1, col: 2 });
    expect(parseLocationQuery("'src/My File.ts'(12,5)")).toEqual({ text: "src/My File.ts", line: 11, col: 4 });
    expect(parseLocationQuery('"file:///C:/repo/My%20File.ts":7', "C:/repo")).toEqual({
      text: "My File.ts",
      line: 6,
      col: null,
    });
    expect(parseLocationQuery('"a.ts:3:4"')).toEqual({ text: "a.ts", line: 2, col: 3 });
    expect(parseLocationQuery('"a.ts:3').text).toBe('"a.ts');
  });

  it("ignores :0 and non-numeric suffixes", () => {
    expect(parseLocationQuery("File.kt:0").line).toBeNull();
    expect(parseLocationQuery("a:b").text).toBe("a:b");
  });

  it("strips the project root from pasted absolute paths", () => {
    expect(parseLocationQuery("/dev/acme/src/Order.kt:3", "/dev/acme")).toEqual({
      text: "src/Order.kt",
      line: 2,
      col: null,
    });
    expect(parseLocationQuery("/elsewhere/x.kt", "/dev/acme").text).toBe("/elsewhere/x.kt");
  });

  it("reduces a pasted Windows absolute path to the project-relative one", () => {
    expect(parseLocationQuery(String.raw`E:\work\sample\pkg\service\Config.go`, "E:/work/sample").text).toBe(
      "pkg/service/Config.go",
    );
    // A drive-letter path is case-insensitive on Windows, its drive letter included.
    expect(parseLocationQuery(String.raw`e:\work\sample\pkg\Config.go`, "E:/work/sample").text).toBe("pkg/Config.go");
    expect(parseLocationQuery(String.raw`E:\WORK\Sample\pkg\Config.go`, "e:/work/sample").text).toBe("pkg/Config.go");
    // Mixed separators and the `\\?\` verbatim prefix.
    expect(parseLocationQuery(String.raw`E:/work\sample\pkg/Config.go`, "E:/work/sample").text).toBe("pkg/Config.go");
    expect(parseLocationQuery(String.raw`\\?\E:\work\sample\pkg\Config.go`, "E:/work/sample").text).toBe(
      "pkg/Config.go",
    );
    expect(parseLocationQuery(String.raw`E:\work\sample\pkg\Config.go:12:3`, "E:/work/sample")).toEqual({
      text: "pkg/Config.go",
      line: 11,
      col: 2,
    });
  });

  it("keeps POSIX and out-of-project paths as they are", () => {
    // POSIX paths stay case-sensitive: `/Users/me/Src` is not `/Users/me/src`.
    expect(parseLocationQuery("/Users/me/src/a.ts", "/Users/me/src").text).toBe("a.ts");
    expect(parseLocationQuery("/Users/me/Src/a.ts", "/Users/me/src").text).toBe("/Users/me/Src/a.ts");
    expect(parseLocationQuery(String.raw`E:\elsewhere\x.go`, "E:/work/sample").text).toBe("E:/elsewhere/x.go");
  });

  it("treats localhost file URLs like local paths and preserves other hosts", () => {
    expect(parseLocationQuery("file://localhost/repo/src/a.ts:7", "/repo")).toEqual({
      text: "src/a.ts",
      line: 6,
      col: null,
    });
    expect(parseLocationQuery("file://LOCALHOST/C:/work/a%20b.ts#L3C2", "C:/work")).toEqual({
      text: "a b.ts",
      line: 2,
      col: 1,
    });
    expect(parseLocationQuery("file://localhost.example/share/a.ts").text).toBe("localhost.example/share/a.ts");
    expect(parseLocationQuery("file:///localhost/a.ts").text).toBe("/localhost/a.ts");
  });

  it("handles quotes, file:// URLs and Windows separators", () => {
    expect(parseLocationQuery('"src/a.ts"').text).toBe("src/a.ts");
    expect(parseLocationQuery("file:///dev/acme/My%20File.kt", "/dev/acme").text).toBe("My File.kt");
    expect(parseLocationQuery("src\\main\\App.kt").text).toBe("src/main/App.kt");
    expect(parseLocationQuery("src/main\\App.kt").text).toBe("src/main/App.kt");
    // Windows file URLs, with a space and an encoded `#` in the name (#4079).
    expect(parseLocationQuery("file:///C:/work/sample/src/a%20b%23c.txt", "C:/work/sample").text).toBe("src/a b#c.txt");
  });

  it("selectionOf maps to an editor selection", () => {
    expect(selectionOf({ line: null, col: null })).toBeUndefined();
    expect(selectionOf({ line: 4, col: null })).toEqual({ line: 4, col: 0 });
    expect(selectionOf({ line: 4, col: 2 })).toEqual({ line: 4, col: 2 });
  });
});
