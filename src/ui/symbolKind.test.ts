import { describe, expect, it } from "vitest";
import { badgeKind } from "./symbolKind";

describe("badgeKind", () => {
  it("keeps the generic kinds without a path or in Java and other files", () => {
    expect(badgeKind("class")).toBe("class");
    expect(badgeKind("class", "/p/Foo.java")).toBe("class");
    expect(badgeKind("interface", "/p/foo.ts")).toBe("interface");
  });
  it.each(["class", "interface", "enum"])("gives a %s of a Kotlin file the Kotlin icon", (kind) => {
    expect(badgeKind(kind, "/p/Foo.kt")).toBe(`kotlin-${kind}`);
    expect(badgeKind(kind, "/p/build.gradle.kts")).toBe(`kotlin-${kind}`);
  });
  it.each([
    ["object", "kotlin-object"],
    ["annotation", "kotlin-annotation"],
    ["abstract", "kotlin-class-abstract"],
  ] as const)("gives a Kotlin %s its own icon", (flavor, icon) => {
    expect(badgeKind("class", "/p/Foo.kt", flavor)).toBe(icon);
  });
  it("ignores the flavor outside Kotlin files and for other kinds", () => {
    expect(badgeKind("class", "/p/Foo.java", "object")).toBe("class");
    expect(badgeKind("class", null, "object")).toBe("class");
    expect(badgeKind("interface", "/p/Foo.kt", "object")).toBe("kotlin-interface");
    expect(badgeKind("class", "/p/Foo.kt", null)).toBe("kotlin-class");
  });
  it("leaves members and other kinds of a Kotlin file alone", () => {
    expect(badgeKind("method", "/p/Foo.kt")).toBe("method");
    expect(badgeKind("enumMember", "/p/Foo.kt")).toBe("constant");
    expect(badgeKind("typeAlias", "/p/Foo.kt")).toBe("type");
  });
});
