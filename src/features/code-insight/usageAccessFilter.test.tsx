import { afterEach, describe, expect, it } from "vitest";
import {
  filterUsageAccess,
  hasImportStatements,
  isImportStatement,
  loadAccessOptions,
  toggleUsageAccess,
  useUsageAccessOptions,
} from "./UsageAccessFilter";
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
});
