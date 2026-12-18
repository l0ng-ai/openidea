import { describe, expect, it } from "vitest";
import { pinnedModuleInfoTabIcon } from "./moduleInfoTabIcon";

const JAV_ANALYZER_STUB = "/Users/u/Library/Caches/java-analyzer/sources/stubs/0123456789abcdef/module-info.java";
const MAVEN_CACHE_SRC = "/Users/u/Library/Caches/java-analyzer/sources/src/0123456789abcdef/module-info.java";

describe("pinnedModuleInfoTabIcon", () => {
  it("pins a Maven stub module-info.java to the C icon before sourceOrigin resolves", () => {
    expect(pinnedModuleInfoTabIcon(JAV_ANALYZER_STUB, true)).toBe("class");
  });

  it("pins a Maven sources-jar module-info.java to the C icon", () => {
    expect(pinnedModuleInfoTabIcon(MAVEN_CACHE_SRC, true)).toBe("class");
  });

  it("pins a JDK src.zip module-info.java to the C icon", () => {
    expect(pinnedModuleInfoTabIcon("/jdk21/lib/src.zip!/java.base/module-info.java", true)).toBe("class");
  });

  it("recognizes module-info.class and Windows separators", () => {
    expect(pinnedModuleInfoTabIcon("C:\\repo\\lib.jar!\\module-info.class", true)).toBe("class");
    expect(pinnedModuleInfoTabIcon("C:\\repo\\lib.jar!\\module-info.java", true)).toBe("class");
  });

  it("keeps ordinary library classes and project files on the normal resolution path", () => {
    expect(pinnedModuleInfoTabIcon("/p/lib.jar!/x/String.class", true)).toBeUndefined();
    expect(pinnedModuleInfoTabIcon("/p/lib.jar!/x/List.java", true)).toBeUndefined();
    expect(pinnedModuleInfoTabIcon("/p/project/module-info.java", false)).toBeUndefined();
    expect(pinnedModuleInfoTabIcon(undefined, true)).toBeUndefined();
  });
});
