import { describe, expect, it } from "vitest";
import { packageRoots, packageSegmentAt } from "./javaPackageNavigation";

// #9071: ⌘-click on a package segment selects the package in the Project view, as in IDEA.
describe("Java package segments", () => {
  const pkg = "package ruiseki.okcore.client.model.unbaked;";
  const imp = "import ruiseki.okcore.client.model.unbaked.CableModel;";

  it("names the package up to the clicked segment", () => {
    expect(packageSegmentAt(pkg, pkg.indexOf("unbaked") + 2)).toBe("ruiseki.okcore.client.model.unbaked");
    expect(packageSegmentAt(pkg, pkg.indexOf("okcore"))).toBe("ruiseki.okcore");
    expect(packageSegmentAt(imp, imp.indexOf("client") + 6)).toBe("ruiseki.okcore.client");
    expect(packageSegmentAt("import static a.b.Util.max;", 16)).toBe("a.b");
  });

  it("leaves types and other lines to the server", () => {
    expect(packageSegmentAt(imp, imp.indexOf("CableModel") + 1)).toBeNull();
    expect(packageSegmentAt("import java.util.*;", 13)).toBe("java.util");
    expect(packageSegmentAt("import static a.b.Util.max;", 20)).toBeNull();
    expect(packageSegmentAt("String unbaked = model;", 3)).toBeNull();
    expect(packageSegmentAt(pkg, 2)).toBeNull();
  });

  it("finds the source root from the file's package line, with the main / test counterpart", () => {
    const text = `${pkg}\nclass A {}`;
    expect(packageRoots("/p/src/main/java/ruiseki/okcore/client/model/unbaked/A.java", text)).toEqual([
      "/p/src/main/java",
      "/p/src/test/java",
    ]);
    expect(packageRoots("/p/src/A.java", "class A {}")).toEqual(["/p/src"]);
    expect(packageRoots("/p/elsewhere/A.java", text)).toEqual([]);
  });
});
