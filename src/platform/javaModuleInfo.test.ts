import { describe, expect, it } from "vitest";
import {
  automaticModuleNameFromJarName,
  automaticModuleNameFromManifest,
  isMultiReleaseManifest,
  javaMajorFromVersion,
  moduleNameFromClass,
} from "./javaModuleInfo";

/**
 * Minimal `module-info.class`: the header, the constant pool entries (index 1..n), a `Module`
 * attribute's name behind them, and that attribute naming the module at index `module`.
 */
function classBytes(own: { tag: number; data: number[] }[], module: number): Uint8Array {
  const entries = [...own, utf8("Module")];
  const bytes: number[] = [0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 65];
  const count = 1 + entries.reduce((n, e) => n + (e.tag === 5 || e.tag === 6 ? 2 : 1), 0);
  bytes.push(count >> 8, count & 0xff);
  for (const entry of entries) bytes.push(entry.tag, ...entry.data);
  // access_flags, this_class, super_class, no interfaces / fields / methods, one attribute.
  bytes.push(0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1);
  bytes.push((count - 1) >> 8, (count - 1) & 0xff, 0, 0, 0, 2, 0, module);
  return new Uint8Array(bytes);
}
const utf8 = (text: string) => {
  const encoded = [...new TextEncoder().encode(text)];
  return { tag: 1, data: [encoded.length >> 8, encoded.length & 0xff, ...encoded] };
};

describe("moduleNameFromClass", () => {
  it("reads the declared module, not a required one that comes first", () => {
    const bytes = classBytes(
      [
        utf8("java.base"),
        { tag: 19, data: [0, 1] },
        utf8("com.google.guava"),
        { tag: 19, data: [0, 3] },
        utf8("com/google/common"),
        { tag: 20, data: [0, 5] },
      ],
      4,
    );
    expect(moduleNameFromClass(bytes)).toBe("com.google.guava");
  });

  it("accounts for two-slot Long / Double entries", () => {
    const bytes = classBytes(
      [utf8("java.annotation"), { tag: 5, data: [0, 0, 0, 0, 0, 0, 0, 1] }, { tag: 19, data: [0, 1] }],
      4,
    );
    expect(moduleNameFromClass(bytes)).toBe("java.annotation");
  });

  it("returns null for non-class or truncated bytes", () => {
    expect(moduleNameFromClass(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toBeNull();
    expect(
      moduleNameFromClass(classBytes([utf8("com.acme"), { tag: 19, data: [0, 1] }], 2).subarray(0, 12)),
    ).toBeNull();
  });
});

describe("automatic module name from MANIFEST.MF", () => {
  it("reads the header with its line number", () => {
    const manifest = "Manifest-Version: 1.0\nAutomatic-Module-Name: java.annotation\n\n";
    expect(automaticModuleNameFromManifest(manifest)).toEqual({ name: "java.annotation", line: 1 });
  });

  it("joins continuation lines and ignores an absent header", () => {
    const manifest = "Manifest-Version: 1.0\r\nAutomatic-Module-Name: com.acme.\r\n long.name\r\n";
    expect(automaticModuleNameFromManifest(manifest)).toEqual({ name: "com.acme.long.name", line: 1 });
    expect(automaticModuleNameFromManifest("Manifest-Version: 1.0\n")).toBeNull();
  });
});

describe("javaMajorFromVersion", () => {
  it.each([
    ["17.0.9+9", 17],
    ["21.0.1", 21],
    ["temurin-11", 11],
    ["1.8.0_392", 8],
  ])("reads the feature version of %s", (text, major) => {
    expect(javaMajorFromVersion(text)).toBe(major);
  });

  it("returns null when no version is present", () => {
    expect(javaMajorFromVersion("unknown")).toBeNull();
  });
});

describe("isMultiReleaseManifest", () => {
  it("accepts Multi-Release: true case-insensitively", () => {
    expect(isMultiReleaseManifest("Manifest-Version: 1.0\nMulti-Release: true\n")).toBe(true);
    expect(isMultiReleaseManifest("Manifest-Version: 1.0\r\nmulti-release: TRUE\r\n")).toBe(true);
    expect(isMultiReleaseManifest("Manifest-Version: 1.0\nMulti-Release: false\n")).toBe(false);
    expect(isMultiReleaseManifest("Manifest-Version: 1.0\n")).toBe(false);
  });
});

describe("automatic module name from JAR file name", () => {
  it.each([
    ["/m2/demo-core-1.0.jar", "demo.core"],
    ["/m2/javax.annotation-api-1.3.2.jar", "javax.annotation.api"],
    ["/m2/guava-32.1.3-jre.jar", "guava"],
    ["/m2/my.module.jar", "my.module"],
  ])("derives %s -> %s", (path, name) => {
    expect(automaticModuleNameFromJarName(path)).toBe(name);
  });
});
