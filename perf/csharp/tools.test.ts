// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { findOnPath, relativePath, resolveRoslyn } from "./tools.ts";

describe("C# benchmark tool resolution", () => {
  it("finds executables on an explicit PATH and normalises relative paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "openidea-csharp-tools-"));
    try {
      const binary = join(dir, "roslyn-language-server");
      writeFileSync(binary, "");
      expect(findOnPath("roslyn-language-server", dir)).toBe(resolve(binary));
      expect(findOnPath("missing-tool", dir)).toBeNull();
      expect(relativePath("/work/project", "/work/project/Assets/Health.cs")).toBe("Assets/Health.cs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses an explicit Roslyn path and rejects a missing one", () => {
    const dir = mkdtempSync(join(tmpdir(), "openidea-csharp-tools-"));
    try {
      const binary = join(dir, "roslyn-language-server");
      writeFileSync(binary, "");
      const tool = resolveRoslyn({ explicit: binary, outDir: dir, dotnet: process.execPath });
      expect(tool).toEqual({ command: resolve(binary), version: "unknown" });
      expect(() => resolveRoslyn({ explicit: join(dir, "missing"), outDir: dir, dotnet: process.execPath })).toThrow(
        "--roslyn does not exist",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
