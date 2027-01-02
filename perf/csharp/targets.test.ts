// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateLargeTemplate } from "./targets.ts";

describe("generated large C# solution", () => {
  it("creates a deterministic multi-project solution with Unity GUID assets", () => {
    const work = mkdtempSync(join(tmpdir(), "openidea-csharp-targets-"));
    try {
      const target = generateLargeTemplate(work, 2, 3);
      expect(target.name).toBe("large");
      expect(target.entryFile).toBe("Assets/Generated/Project00/Entry.cs");
      expect(target.description).toMatchObject({
        kind: "generated",
        projects: 2,
        filesPerProject: 3,
        projectsTotal: 3,
      });
      for (const relative of [
        "generated-benchmark.slnx",
        "Projects/Core/Core.csproj",
        "Projects/Project00/Project00.csproj",
        "Projects/Project01/Project01.csproj",
        "Assets/Generated/Core/Shared.cs",
        "Assets/Generated/Core/Shared.cs.meta",
        "Assets/Generated/Project00/Entry.cs",
        "Assets/Generated/Project00/File00.cs.meta",
        "Assets/Generated/Project01/File02.cs.meta",
        "Assets/BenchmarkGUID.prefab",
      ]) {
        expect(existsSync(join(target.templateDir, relative)), relative).toBe(true);
      }
      const slnx = readFileSync(join(target.templateDir, "generated-benchmark.slnx"), "utf8");
      expect(slnx.match(/<Project /g)).toHaveLength(3);
      expect(target.guid.expectedFile).toBe("Assets/Generated/Core/Shared.cs");
      const prefab = readFileSync(join(target.templateDir, target.guid.docFile), "utf8");
      const lines = prefab.split("\n");
      expect(lines[target.guid.position.line]).toContain("guid:");
      const entry = readFileSync(join(target.templateDir, target.entryFile), "utf8").split("\n");
      expect(entry[target.firstCompletion.position.line]).toContain("private SharedService service;");
      expect(target.firstCompletion.expectedLabel).toBe("SharedService");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
