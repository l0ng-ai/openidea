import { afterEach, describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import {
  UsageAccessFilter,
  filterUsageAccess,
  hasImportStatements,
  isImportStatement,
  loadAccessOptions,
  loadFileSets,
  setUsageFileSet,
  toggleUsageAccess,
  useUsageAccessOptions,
  useUsageFileSets,
} from "./UsageAccessFilter";
import { setLibraryRoots } from "@/editor/api";
import type { RootFolder } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import type { Usage } from "./usages";
const rows: Usage[] = ["read", "write", "readWrite", "unknown", undefined].map((access, line) => ({
  path: "/Bean.java",
  line,
  col: 0,
  endCol: 1,
  text: "x",
  access: access as Usage["access"],
}));
const statement = (text: string): Usage => ({ path: "/Bean.java", line: 9, col: 7, endCol: 11, text });
afterEach(() => {
  localStorage.clear();
  useUsageFileSets.setState({}, true);
  useUsageAccessOptions.setState({ read: true, write: true, imports: true });
});
describe("read/write visibility", () => {
  it("matches all three reachable states and retains unknown/legacy rows", () => {
    expect(filterUsageAccess(rows, { read: true, write: true, imports: true })).toHaveLength(5);
    expect(filterUsageAccess(rows, { read: true, write: false, imports: true }).map((u) => u.line)).toEqual([
      0, 2, 3, 4,
    ]);
    expect(filterUsageAccess(rows, { read: false, write: true, imports: true }).map((u) => u.line)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(
      filterUsageAccess([{ ...rows[4]!, kind: "getter" }], { read: false, write: true, imports: true }),
    ).toHaveLength(1);
  });
  it("turns the other button on when the last visible access is turned off", () => {
    toggleUsageAccess("write");
    expect(useUsageAccessOptions.getState()).toEqual({ read: true, write: false, imports: true });
    toggleUsageAccess("read");
    expect(useUsageAccessOptions.getState()).toEqual({ read: false, write: true, imports: true });
    toggleUsageAccess("write");
    expect(useUsageAccessOptions.getState()).toEqual({ read: true, write: false, imports: true });
    expect(loadAccessOptions()).toEqual({ read: true, write: false, imports: true });
  });
  it("starts with everything on and repairs invalid persisted state", () => {
    expect(loadAccessOptions()).toEqual({ read: true, write: true, imports: true });
    localStorage.setItem("openidea.usages.accessFilter.v1", '{"read":false,"write":false}');
    expect(loadAccessOptions()).toEqual({ read: true, write: true, imports: true });
    // Settings saved before the import filter existed.
    localStorage.setItem("openidea.usages.accessFilter.v1", '{"read":true,"write":false}');
    expect(loadAccessOptions()).toEqual({ read: true, write: false, imports: true });
  });
});
describe("import statements", () => {
  it("recognises the lines that begin an import statement", () => {
    for (const text of [
      "import com.baomidou.mybatisplus.core.mapper.BaseMapper;",
      "  import static java.util.Objects.requireNonNull;",
      'import { Bean } from "./bean";',
      "from myapp.models import Bean",
      "import lombok.Data",
    ])
      expect(isImportStatement(statement(text))).toBe(true);
    for (const text of ["Bean bean = new Bean();", 'const m = await import("./mod");', "important(1)", ""])
      expect(isImportStatement(statement(text))).toBe(false);
    expect(hasImportStatements(rows)).toBe(false);
    expect(hasImportStatements([...rows, statement("import a.B;")])).toBe(true);
  });
  it("hides only import statements when turned off, whatever their access", () => {
    const items = [
      statement("import a.Bean;"),
      { ...statement("import a.Bean;"), kind: "field" as const, access: "read" as const },
      { ...statement("Bean b;"), kind: "field" as const, access: "read" as const },
      statement("Bean b;"),
    ];
    expect(filterUsageAccess(items, { read: true, write: true, imports: false })).toEqual([items[2], items[3]]);
    expect(filterUsageAccess(items, { read: false, write: true, imports: true })).toEqual([items[0], items[3]]);
    expect(filterUsageAccess(items, { read: false, write: true, imports: false })).toEqual([items[3]]);
  });
  it("toggles independently of the read/write buttons and persists", () => {
    toggleUsageAccess("imports");
    expect(useUsageAccessOptions.getState()).toEqual({ read: true, write: true, imports: false });
    expect(loadAccessOptions()).toEqual({ read: true, write: true, imports: false });
    toggleUsageAccess("imports");
    expect(useUsageAccessOptions.getState()).toEqual({ read: true, write: true, imports: true });
  });
  it("scans the usages only when the items array changes", () => {
    let reads = 0;
    const counted = (usages: Usage[]) =>
      new Proxy(usages, {
        get(target, prop, receiver) {
          if (prop === "0" || prop === "length") reads++;
          return Reflect.get(target, prop, receiver) as unknown;
        },
      });
    const items = counted([statement("import a.B;")]);
    const next = counted([statement("import a.B;")]);
    const view = render(<UsageAccessFilter items={items} />);
    expect(reads).toBeGreaterThan(0);
    const scanned = reads;
    view.rerender(<UsageAccessFilter items={items} />);
    expect(reads).toBe(scanned);
    view.rerender(<UsageAccessFilter items={next} />);
    expect(reads).toBeGreaterThan(scanned);
  });
});

describe("file set", () => {
  const roots: RootFolder[] = [
    { path: "src/main/java", kind: "source", detectedFrom: null },
    { path: "src/test/java", kind: "test", detectedFrom: null },
  ];
  const at = (path: string): Usage => ({ path, line: 0, col: 0, endCol: 1, text: "x" });
  const items = [at("/p/src/main/java/A.java"), at("/p/src/test/java/ATest.java"), at("/elsewhere/Lib.java")];
  const options = { read: true, write: true, imports: true };
  const kept = (set: "all" | "production" | "test") => filterUsageAccess(items, options, set, roots).map((u) => u.path);

  it("keeps production or test files of the project, and everything only under all", () => {
    useProject.setState({ project: { root: "/p" } as never });
    useProjectRoots.setState({ root: "/p", detected: roots });
    expect(kept("all")).toHaveLength(3);
    expect(kept("production")).toEqual(["/p/src/main/java/A.java"]);
    expect(kept("test")).toEqual(["/p/src/test/java/ATest.java"]);
  });

  it("counts the files of a module linked from outside the project", () => {
    const linked: RootFolder[] = [
      { path: "lib/src/main/java", kind: "source", detectedFrom: "/lib/pom.xml" },
      { path: "lib/src/test/java", kind: "test", detectedFrom: "/lib/pom.xml" },
      { path: "lib/target", kind: "excluded", detectedFrom: "/lib/pom.xml" },
    ];
    const files = [at("/lib/src/main/java/B.java"), at("/lib/src/test/java/BTest.java"), at("/lib/target/C.java")];
    const own = (set: "production" | "test") => filterUsageAccess(files, options, set, linked).map((u) => u.path);
    useProject.setState({ project: { root: "/p" } as never });
    useProjectRoots.setState({ root: "/p", librariesListed: true, detected: linked, linkedModules: ["/lib"] });
    expect(own("production")).toEqual(["/lib/src/main/java/B.java"]);
    expect(own("test")).toEqual(["/lib/src/test/java/BTest.java"]);
    // A library kept in the module is none of its code.
    const dispose = setLibraryRoots("test", ["/lib/src/main"]);
    expect(own("production")).toEqual([]);
    dispose();
    useProjectRoots.setState({ linkedModules: [] });
  });

  it("remembers the choice per project and falls back to all on bad storage", () => {
    setUsageFileSet("/p", "test");
    setUsageFileSet("/q", "production");
    expect(loadFileSets()).toEqual({ "/p": "test", "/q": "production" });
    localStorage.setItem("openidea.usages.fileSet.v1", '{"/p":"nonsense","/q":"test"}');
    expect(loadFileSets()).toEqual({ "/q": "test" });
    localStorage.setItem("openidea.usages.fileSet.v1", "{broken");
    expect(loadFileSets()).toEqual({});
    localStorage.setItem("openidea.usages.fileSet.v1", "7");
    expect(loadFileSets()).toEqual({});
  });
});
