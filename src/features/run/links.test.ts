// @vitest-environment node
import { describe, expect, it } from "vitest";
import { findJvmLoggerLinks, findOutputLinks, joinPath, type OutputLink } from "./links";

function files(text: string) {
  return findOutputLinks(text)
    .filter((l): l is Extract<OutputLink, { kind: "file" }> => l.kind === "file")
    .map((l) => ({ ...l.target, text: text.slice(l.start, l.end) }));
}

describe("findOutputLinks", () => {
  it.each([":10", ":10:2"])(
    "keeps the narrow path when a message looks like a directory with spaces (%s)",
    (suffix) => {
      expect(files("Compiling /proj/lib in src/foo.rs" + suffix)).toMatchObject([
        { path: "/proj/lib in src/foo.rs", fallbackPath: "src/foo.rs", line: 10 },
      ]);
    },
  );

  it.each([
    ["error in ", "/workspace/Shipping App/tests/Shipping/TariffTableTest.php", ":15", undefined],
    ["at ", "C:\\Shipping App\\src\\Order Test.cs", "(15,3)", 3],
    ["at file://", "/workspace/Shipping App/main.js", ":15:3", 3],
    ["[ERROR] ", "./Shipping App/src/Main.java", ":[15,3]", 3],
    ["  --> ", "../Shipping App/src/main.rs", ":15:3", 3],
    ["in ", "~/Shipping App/main.go", ":15", undefined],
  ] as const)("keeps spaces in %s%s%s", (prefix, path, suffix, col) => {
    const location = path + suffix;
    expect(files(prefix + location + "\r\n")).toEqual([
      {
        path,
        fallbackPath: path.split(" ").at(-1),
        line: 15,
        col,
        resolve: "path",
        text: (prefix.endsWith("file://") ? "file://" : "") + location,
      },
    ]);
  });

  it.each([
    ["  at tests/Shipping Rates/OrderTest.php:15", "tests/Shipping Rates/OrderTest.php"],
    ["src/Shipping Rates/Order Test.go:15", "src/Shipping Rates/Order Test.go"],
    ["at run (src\\Shipping Rates\\order.ts:15:2)", "src\\Shipping Rates\\order.ts"],
  ])("recognizes a relative path in %s", (text, path) => {
    expect(files(text)).toMatchObject([{ path, line: 15, resolve: "path" }]);
  });

  it("keeps prose and earlier links out of the next path", () => {
    const text = "https://example.org/log at tests/Shipping Rates/OrderTest.php:15 then src/main.ts:2:3";
    expect(findOutputLinks(text).map(({ start, end }) => text.slice(start, end))).toEqual([
      "https://example.org/log",
      "tests/Shipping Rates/OrderTest.php:15",
      "src/main.ts:2:3",
    ]);
    expect(files("/usr/bin/tool failed at src/main.rs:12")).toMatchObject([{ path: "src/main.rs" }]);
    expect(files("warning in Shipping Rates/OrderTest.php:15")).toMatchObject([{ path: "Rates/OrderTest.php" }]);
  });

  it("keeps the file URL and a directory containing ordinary words", () => {
    expect(files("file:///Users/Shipping App/tests/foo.php:15")).toEqual([
      {
        path: "/Users/Shipping App/tests/foo.php",
        fallbackPath: "App/tests/foo.php",
        text: "file:///Users/Shipping App/tests/foo.php:15",
        resolve: "path",
        line: 15,
      },
    ]);
    expect(files("/Users/Work in Progress/test.php:15")).toMatchObject([{ path: "/Users/Work in Progress/test.php" }]);
  });

  it.each([
    ["/Users/me/My%20Project/index.mjs", "/Users/me/My Project/index.mjs"],
    ["/w/%5Bx%5D%20(%C3%A9)%25/index.mjs", "/w/[x] (é)%/index.mjs"],
    ["/C:/Users/me/My%20Project/index.mjs", "C:/Users/me/My Project/index.mjs"],
    ["/w/app/[id]/page.mjs", "/w/app/[id]/page.mjs"],
    ["/w/my%20app/server", "/w/my app/server"],
  ])("decodes the file URL file://%s", (encoded, path) => {
    const url = `file://${encoded}`;
    const at = { path, line: 3, col: 9, resolve: "path", text: `${url}:3:9` };
    expect(files(`    at ${url}:3:9`)).toEqual([at]);
    expect(files(`    at async run (${url}:3:9)`)).toEqual([at]);
    expect(files(`${url}:3`)).toEqual([{ path, line: 3, col: undefined, resolve: "path", text: `${url}:3` }]);
  });

  it("finds every encoded file URL in a line, but not one inside a web address", () => {
    expect(files("file:///a%20b/x.mjs:1:2 file:///a%20b/y.mjs:3:4 src/z.ts:5:6")).toMatchObject([
      { path: "/a b/x.mjs", line: 1 },
      { path: "/a b/y.mjs", line: 3 },
      { path: "src/z.ts", line: 5 },
    ]);
    expect(files("https://example.org/?u=file:///a%20b/x.mjs:1:2")).toEqual([]);
    expect(files("see file:///a%20b/x.mjs")).toEqual([]);
  });

  it("does not link a file URL cut short or run into the next path", () => {
    expect(files("file:///w/10:30/x.mjs:3:9")).toMatchObject([{ path: "30/x.mjs", line: 3 }]);
    expect(files("file:///w/a.mjs?t=170:3:9")).toEqual([]);
    expect(files("见file:///w/a.ts，src/c.ts:3")).toMatchObject([{ path: "src/c.ts", line: 3 }]);
    expect(files("e: file:///w/a%20b.kt:3:5: error")).toMatchObject([{ path: "/w/a b.kt", line: 3, col: 5 }]);
  });

  it("does not decode a file URL with a broken escape", () => {
    expect(files("file:///w/100%/a.mjs:1:2")).toMatchObject([{ path: "/a.mjs" }]);
  });

  it("stops at earlier file names and URLs without coordinates", () => {
    expect(files("MyApp/src/main.ts failed on test.ts:10")).toMatchObject([{ path: "test.ts" }]);
    expect(files("https://example.org/log failed on test.ts:10")).toMatchObject([{ path: "test.ts" }]);
  });

  it.each([":3", ":3:4"])("keeps a diagnostic prefix out of a POSIX path with %s", (suffix) => {
    expect(files("Error:/srv/my app/x.php" + suffix)).toMatchObject([{ path: "/srv/my app/x.php" }]);
  });

  it.each([":5", ":5:2"])("keeps a file link after a URL containing a path with %s", (suffix) => {
    const url = "https://example.org/api?key=/tmp/first";
    expect(findOutputLinks(url + " next.ts" + suffix)).toMatchObject([
      { kind: "url", url },
      { kind: "file", target: { path: "next.ts" } },
    ]);
  });

  it("distinguishes a dotted directory from an earlier file in a message", () => {
    expect(files("/Users/Next.js App/src/x.ts:1:2")).toMatchObject([{ path: "/Users/Next.js App/src/x.ts" }]);
    expect(files("/tmp/build.log failed on test.ts:10")).toMatchObject([{ path: "test.ts" }]);
  });

  it("keeps a stack frame or diagnostic separate from an earlier command", () => {
    expect(files("/usr/bin/node error src/index.ts:42:2")).toMatchObject([{ path: "src/index.ts" }]);
    expect(files("got /dev/null while reading src/lib.rs:9:2")).toMatchObject([{ path: "src/lib.rs" }]);
    expect(files("/Users/Look at This/x.php:15")).toMatchObject([{ path: "This/x.php" }]);
  });

  it("keeps the console line limit for long spaced paths", () => {
    const text = "/src/" + "a ".repeat(1994) + "x.go:12";
    expect(text).toHaveLength(4000);
    expect(files(text)).toMatchObject([{ text }]);
    expect(findOutputLinks(text + " ")).toEqual([]);
  });

  it("rust diagnostics and panics", () => {
    expect(files("  --> src/main.rs:10:5")).toEqual([
      { path: "src/main.rs", line: 10, col: 5, resolve: "path", text: "src/main.rs:10:5" },
    ]);
    expect(files("thread 'main' panicked at crates/app/src/lib.rs:42:9:")[0]).toMatchObject({
      path: "crates/app/src/lib.rs",
      line: 42,
      col: 9,
    });
  });

  it("node / v8 stack frames", () => {
    expect(files("    at foo (src/server.ts:3:7)")).toEqual([
      { path: "src/server.ts", line: 3, col: 7, resolve: "path", text: "src/server.ts:3:7" },
    ]);
    expect(files("    at file:///Users/me/app/index.mjs:12:1")[0]).toMatchObject({
      path: "/Users/me/app/index.mjs",
      line: 12,
    });
    expect(files("    at Object.<anonymous> (/abs/dir/x.js:1:2)")[0]).toMatchObject({ path: "/abs/dir/x.js" });
  });

  it("xcodebuild diagnostics", () => {
    expect(files("/p/Demo/Warn.swift:9:5: error: switch must be exhaustive")).toEqual([
      { path: "/p/Demo/Warn.swift", line: 9, col: 5, resolve: "path", text: "/p/Demo/Warn.swift:9:5" },
    ]);
    expect(files("/p/Demo/Legacy.m:3:6: note: previous definition is here")[0]).toMatchObject({
      path: "/p/Demo/Legacy.m",
      line: 3,
      col: 6,
    });
  });

  it("Unity stack frames", () => {
    expect(files("at Foo.Bar () [0x00000] in /path/File.cs:12")).toEqual([
      { path: "/path/File.cs", line: 12, resolve: "path", text: "/path/File.cs:12" },
    ]);
    expect(files("Player.Update () (at Assets/Scripts/Player.cs:25)")).toEqual([
      { path: "Assets/Scripts/Player.cs", line: 25, resolve: "path", text: "Assets/Scripts/Player.cs:25" },
    ]);
  });

  it("python tracebacks", () => {
    const [link] = files('  File "app/main.py", line 3, in <module>');
    expect(link).toEqual({ path: "app/main.py", line: 3, resolve: "path", text: 'File "app/main.py", line 3' });
  });

  it("java / kotlin frames resolve by fully qualified class name", () => {
    const [link] = files("\tat com.acme.orders.OrderController.list(OrderController.kt:22)");
    expect(link).toEqual({
      path: "com/acme/orders/OrderController.kt",
      line: 22,
      resolve: "name",
      className: "com.acme.orders.OrderController",
      text: "OrderController.kt:22",
    });
    // Nested classes and lambdas live in the outer class's file; JDK module prefixes are skipped.
    expect(files("\tat com.acme.Outer$Inner.lambda$run$0(Outer.java:7)")[0]).toMatchObject({
      path: "com/acme/Outer.java",
      className: "com.acme.Outer$Inner",
    });
    expect(files("\tat java.base/java.util.ArrayList.get(ArrayList.java:427)")[0]).toMatchObject({
      path: "java/util/ArrayList.java",
      className: "java.util.ArrayList",
    });
    // The default package, and a bare `(File.java:3)` without a frame.
    expect(files("\tat Main.main(Main.java:3)")[0]).toMatchObject({ path: "Main.java", className: "Main" });
    expect(files("(Main.java:3)")[0]).toEqual({ path: "Main.java", line: 3, resolve: "name", text: "Main.java:3" });
  });

  it("go and generic path:line", () => {
    expect(files("    math_test.go:12: expected 1")[0]).toMatchObject({ path: "math_test.go", line: 12 });
    expect(files("./cmd/server/main.go:8:2: undefined: x")[0]).toMatchObject({
      path: "./cmd/server/main.go",
      line: 8,
      col: 2,
    });
    expect(files("src/App.tsx(14,3): error TS2322")[0]).toMatchObject({ path: "src/App.tsx", line: 14, col: 3 });
    // Go module cache paths with @version and stack frames
    expect(files("        /Users/user/go/pkg/mod/github.com/spf13/cobra@v1.10.2/command.go:1071")[0]).toMatchObject({
      path: "/Users/user/go/pkg/mod/github.com/spf13/cobra@v1.10.2/command.go",
      line: 1071,
    });
    // Go stack frames with trailing colon
    expect(files("        /Users/user/projects/demo/pkg/api/server.go:42:")[0]).toMatchObject({
      path: "/Users/user/projects/demo/pkg/api/server.go",
      line: 42,
    });
    // Relative paths in loggers (e.g. zap/zerolog/slog)
    expect(files("2026-01-01T12:00:00.000+0000\tDEBUG\tpkg/store/db.go:15\tfailed to connect")[0]).toMatchObject({
      path: "pkg/store/db.go",
      line: 15,
    });
  });

  it.each([
    ["error at ", "src/组件/App.tsx", ":12:5", 12, 5],
    ["", "/home/me/проект/main.go", ":3", 3, undefined],
    ["    at ", "C:\\Users\\José\\app\\index.js", ":7:1", 7, 1],
    ["in ", "~/项目/a.py", ":3", 3, undefined],
    ["", "docs/说明.md", ":8", 8, undefined],
    ["", "src/コンポーネント/Button.tsx", "(4,2)", 4, 2],
    ["", "/srv/हिंदी/main.go", ":1", 1, undefined],
    ["", "src/𠮷野家/a.ts", ":1:1", 1, 1],
    ["错误：", "src/组件/App.tsx", ":3", 3, undefined],
  ] as const)("keeps non-ASCII names after a separator: %s%s%s", (prefix, path, suffix, line, col) => {
    expect(files(prefix + path + suffix + " failed")).toMatchObject([{ path, line, col, text: path + suffix }]);
  });

  it.each([
    "./app/[id]/page.tsx",
    "app/(shop)/cart/page.tsx",
    "/w/app/[[...slug]]/page.tsx",
    "src/app/@modal/(..)(..)photo/[id]/page.tsx",
    "src/routes/[year=integer]-[slug]/+page.ts",
    "app/(home,search)/[user].tsx",
    "pages/posts/[...slug].vue",
    "app\\(shop)\\[id]\\page.tsx",
    "C:\\w\\app\\[id]\\page.tsx",
    "app/[编号]/page.tsx",
  ])("keeps brackets in the folder and file names of %s", (path) => {
    expect(files(`${path}:3:5`)).toMatchObject([{ path, line: 3, col: 5, resolve: "path" }]);
    expect(files(`    at Page (${path}:3:5)`)).toMatchObject([{ path, line: 3, col: 5, resolve: "path" }]);
    expect(files(`${path}(3,5): error TS2322: no`)).toMatchObject([{ path, line: 3, col: 5, resolve: "path" }]);
  });

  it("keeps brackets around or against a path out of it", () => {
    const link = { path: "src/a.ts", line: 1, col: 2, resolve: "path" };
    for (const text of [
      "(src/a.ts:1:2)",
      "[src/a.ts:1:2]",
      "[vite]src/a.ts:1:2",
      "x(src/a.ts:1:2)",
      "(see) src/a.ts:1:2",
    ]) {
      expect(files(text)).toMatchObject([link]);
    }
    for (const text of ["[ERROR]/w/a.ts:1:2", "at x (/w/a.ts:1:2)", "ok)/w/a.ts:1:2", "a/b(/w/a.ts:1:2"]) {
      expect(files(text)).toMatchObject([{ ...link, path: "/w/a.ts" }]);
    }
    for (const label of ["turbopack:///[project]", "webpack-internal:///(rsc)", "webpack://(rsc)"]) {
      expect(files(`    at Page (${label}/app/[id]/page.tsx:1:2)`)).toMatchObject([
        { ...link, path: "/app/[id]/page.tsx" },
      ]);
    }
    expect(files("a/(b]/w/a.ts:1:2")).toMatchObject([{ ...link, path: "/w/a.ts" }]);
  });

  it("keeps CJK text written against a relative path out of it", () => {
    expect(files("在src/a.ts:3行")).toMatchObject([{ path: "src/a.ts", line: 3 }]);
    expect(files("ファイルsrc/main.ts:10でエラー")).toMatchObject([{ path: "src/main.ts", line: 10 }]);
    expect(files("见src/组件/App.tsx(2,1)")).toMatchObject([{ path: "src/组件/App.tsx", line: 2, col: 1 }]);
  });

  it("resolves JVM frames of classes with non-ASCII names", () => {
    expect(files("\tat com.acme.订单.OrderService.run(OrderService.java:5)")).toEqual([
      {
        path: "com/acme/订单/OrderService.java",
        line: 5,
        resolve: "name",
        className: "com.acme.订单.OrderService",
        text: "OrderService.java:5",
      },
    ]);
    expect(files("错误在com.acme.Foo.bar(Foo.java:3)")[0]).toMatchObject({
      path: "com/acme/Foo.java",
      className: "com.acme.Foo",
    });
    expect(files("\tat com.acme.Заказ.оформить(Заказ.kt:9)")).toEqual([
      { path: "com/acme/Заказ.kt", line: 9, resolve: "name", className: "com.acme.Заказ", text: "Заказ.kt:9" },
    ]);
  });

  it("maven diagnostics [ERROR] path:[line,col]", () => {
    expect(files("[ERROR] /p/src/main/java/a/A.java:[12,5] cannot find symbol")[0]).toEqual({
      path: "/p/src/main/java/a/A.java",
      line: 12,
      col: 5,
      resolve: "path",
      text: "/p/src/main/java/a/A.java:[12,5]",
    });
    expect(files("[WARNING] src/main/java/B.java:[3,8] [deprecation] old() has been deprecated")[0]).toMatchObject({
      path: "src/main/java/B.java",
      line: 3,
      col: 8,
    });
    expect(files("[ERROR] C:\\proj\\A.java:[7,1] error: x")[0]).toMatchObject({
      path: "C:\\proj\\A.java",
      line: 7,
      col: 1,
    });
  });

  it("URLs, trimming trailing punctuation", () => {
    const links = findOutputLinks("Listening on http://localhost:8080/api. (see https://x.dev/a_(b))");
    expect(links.filter((l) => l.kind === "url").map((l) => (l.kind === "url" ? l.url : ""))).toEqual([
      "http://localhost:8080/api",
      "https://x.dev/a_(b)",
    ]);
  });

  it("leaves a bracket around a URL out of the link", () => {
    const urls = (text: string) => findOutputLinks(text).map((l) => (l.kind === "url" ? l.url : l.target.path));
    expect(urls("Adding new peer nodes [http://localhost:8761/eureka/]")).toEqual(["http://localhost:8761/eureka/"]);
    expect(urls("nodes=[http://10.0.0.1:9200, http://10.0.0.2:9200].")).toEqual([
      "http://10.0.0.1:9200",
      "http://10.0.0.2:9200",
    ]);
    expect(urls("([http://localhost:8080/a_(b)])")).toEqual(["http://localhost:8080/a_(b)"]);
    expect(urls("[http://[::1]:5173] http://[::1] http://localhost/list?ids[]")).toEqual([
      "http://[::1]:5173",
      "http://[::1]",
      "http://localhost/list?ids[]",
    ]);
  });

  it("ends a URL at CJK punctuation, which text puts after it without a space", () => {
    const links = findOutputLinks(
      "服务已启动：http://localhost:8080/api，文档见（http://localhost:8080/文档/a.html）。",
    );
    expect(links.map((l) => (l.kind === "url" ? l.url : l.target.path))).toEqual([
      "http://localhost:8080/api",
      "http://localhost:8080/文档/a.html",
    ]);
  });

  it("doesn't link URL ports or versions as files", () => {
    expect(files("Started at http://127.0.0.1:3000")).toEqual([]);
    expect(files("version 1.2.3:4")).toEqual([]);
    expect(files("plain text 12:30")).toEqual([]);
  });

  it("returns links sorted and non-overlapping", () => {
    const links = findOutputLinks("a.rs:1 then b.ts:2:3");
    expect(links.map((l) => l.start)).toEqual([0, 12]);
  });

  it("detects links at start, middle and end of a line just under the 4,000-character limit", () => {
    const pad = (n: number) => "x".repeat(n);
    const midJvm = "at com.acme.Service.run(Service.kt:99)";
    const midPy = 'File "app/worker.py", line 17';
    const midUrl = "https://example.dev/docs(v2)";
    const tail = "end/file.go:88";

    let line = "target.txt:1:1 ";
    line += pad(1900 - line.length) + " " + midJvm + " " + midPy + " " + midUrl + " ";
    line += pad(3999 - tail.length - 1 - line.length) + " " + tail;

    expect(line.length).toBe(3_999);
    const links = findOutputLinks(line);
    expect(
      links.map((l) => (l.kind === "url" ? l.url : `${l.target.path}:${l.target.line}:${l.target.col ?? ""}`)),
    ).toEqual([
      "target.txt:1:1",
      "com/acme/Service.kt:99:",
      "app/worker.py:17:",
      "https://example.dev/docs(v2)",
      "end/file.go:88:",
    ]);
  });

  it("scans long lines without links in linear time", () => {
    const t0 = performance.now();
    for (const s of ["x".repeat(3_999), "a.b.".repeat(999), "a/b/".repeat(999), "x:".repeat(1_999)]) {
      expect(findOutputLinks(s)).toEqual([]);
    }
    // The backtracking patterns took over 150 ms for the first four lines alone; a linear scan takes well under 1 ms.
    expect(performance.now() - t0).toBeLessThan(50);
  });
});

describe("joinPath", () => {
  it("joins and normalises", () => {
    expect(joinPath("/p/app", "src/main.rs")).toBe("/p/app/src/main.rs");
    expect(joinPath("/p/app", "./a/../b.ts")).toBe("/p/app/b.ts");
    expect(joinPath("/p/app", "/abs/x.py")).toBe("/abs/x.py");
    expect(joinPath("/p/app/", "file:///abs/y.js")).toBe("/abs/y.js");
  });

  // The host hands out a share's paths as `//?/UNC/server/share/…`, the dialogs as `//server/share/…`.
  it.each(["//nas/work", "//?/UNC/nas/work"])("keeps the share of a project on %s", (share) => {
    const base = `${share}/app`;
    expect(joinPath(base, "src/main.rs")).toBe(`${share}/app/src/main.rs`);
    expect(joinPath(base, "../lib/./a.rs")).toBe(`${share}/lib/a.rs`);
    expect(joinPath(base, "")).toBe(base);
    expect(joinPath(share, "a.rs")).toBe(`${share}/a.rs`);
    // `..` stops at the share.
    expect(joinPath(base, "../../../evil/share/a.rs")).toBe(`${share}/evil/share/a.rs`);
    // An absolute path of the same share, however it is spelled, gets the project's spelling.
    for (const path of [String.raw`\\nas\work\lib\a.rs`, "//NAS/Work/lib/a.rs", "//?/UNC/nas/work/lib/a.rs"])
      expect(joinPath(base, path), path).toBe(`${share}/lib/a.rs`);
    expect(joinPath(base, "C:/lib/a.rs")).toBe("C:/lib/a.rs");
  });

  // On Windows, opening `//server/share` signs in to that server with the user's credentials.
  it("leads to no share but the base's own", () => {
    for (const base of ["/p/app", "C:/p/app", "//nas/work/app", "//?/UNC/nas/work/app"]) {
      for (const path of [
        "//evil/share/a.rs",
        String.raw`\\evil\share\a.rs`,
        "file:////evil/share/a.rs",
        "//?/UNC/evil/share/a.rs",
        "//nas/private/../../evil/share/a.rs",
      ])
        expect(joinPath(base, path), `${path} from ${base}`).toMatch(/^\/[^/]/);
    }
  });
});

describe("logger classes", () => {
  const classes = (text: string) => findJvmLoggerLinks(text).map((link) => text.slice(link.start, link.end));

  it.each([
    ["INFO com.acme.OrderService:42 - saved", 42],
    ["10:00:00 INFO c.a.OrderService.save:42 - saved", 42],
    ["10:00:00.123 [main] DEBUG c.a.M.selectOrders - [debug,143] - ==> Preparing", 143],
    ["INFO com.acme.OrderService [save:7] saved", 7],
    ["INFO com.acme.Shop:42 - saved", 42],
    ["INFO com.acme.OrderService : took 42 ms", undefined],
    ["INFO com.acme.OrderService - [main] 42", undefined],
    ["INFO com.acme.OrderService:10:42:07 started", undefined],
  ])("opens the line the layout prints: %s", (text, line) => {
    expect(findJvmLoggerLinks(text)).toMatchObject([{ target: { jvmClass: true, line } }]);
    expect(files(text)).toEqual([]);
  });

  it("still links files named after a class", () => {
    expect(files("ERROR in com.acme.Shop.java:42")).toMatchObject([{ path: "com.acme.Shop.java", line: 42 }]);
    expect(files("see com.acme.Shop:42")).toMatchObject([{ line: 42 }]);
  });

  it("reads the class name in the usual log layouts", () => {
    // Spring Boot, Logback's default, Log4j with the method and the line, and with the method alone.
    expect(classes("2026-01-02T10:00:00.1+08:00  INFO 7 --- [main] c.acme.shop.ShopApplication   : Started")).toEqual([
      "c.acme.shop.ShopApplication",
    ]);
    expect(classes("10:00:00.123 [main] DEBUG com.acme.OrderService$Item -- saved")).toEqual([
      "com.acme.OrderService$Item",
    ]);
    expect(classes("[WARN ] c.a.OrderService.save(OrderService.java:42) - slow")).toEqual(["c.a.OrderService"]);
    expect(classes("INFO c.t.c.m.m.M.selectDrawingFilesByMbNoList - [debug,143]")).toEqual(["c.t.c.m.m.M"]);
    expect(classes("INFO [com.acme.Заказы] открыт")).toEqual(["com.acme.Заказы"]);
  });

  it("takes the line from the link after the class", () => {
    const [link] = findJvmLoggerLinks("INFO com.acme.OrderService.save(OrderService.kt:42) - started");
    expect(link).toMatchObject({ target: { className: "com.acme.OrderService", line: 42 } });
  });

  it("leaves other dotted text and the pass over streaming output alone", () => {
    expect(classes("INFO https://a.example.com/x.Y config.yaml v1.2.Final /srv/app.Main 10.0.0.1")).toEqual([]);
    expect(findOutputLinks("INFO com.acme.OrderService - started")).toEqual([]);
  });

  it("reads a long line of dotted names in linear time", () => {
    const started = performance.now();
    findJvmLoggerLinks(`INFO ${"a.".repeat(1900)}`);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
