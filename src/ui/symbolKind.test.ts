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
  it("leaves members and other kinds of a Kotlin file alone", () => {
    expect(badgeKind("method", "/p/Foo.kt")).toBe("method");
    expect(badgeKind("enumMember", "/p/Foo.kt")).toBe("constant");
    expect(badgeKind("typeAlias", "/p/Foo.kt")).toBe("type");
  });
});
