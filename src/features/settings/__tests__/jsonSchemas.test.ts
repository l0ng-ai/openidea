import { describe, expect, it } from "vitest";
import { matchesEveryFile, validateJsonSchemas } from "../model/schema";

describe("JSON Schema Mappings", () => {
  it("keeps named mappings and their string fields", () => {
    expect(
      validateJsonSchemas([
        { name: "App", schema: "schemas/app.json", files: ["config/*.json", 3, " "] },
        { schema: "nameless.json" },
        "junk",
      ]),
    ).toEqual([{ name: "App", schema: "schemas/app.json", files: ["config/*.json"] }]);
    expect(validateJsonSchemas(undefined)).toEqual([]);
  });

  it("flags patterns that take every JSON or YAML file", () => {
    for (const p of ["*", "**/*", "*.json", "./**/*.yaml", "/*.yml", "**\\*.json"])
      expect(matchesEveryFile(p), p).toBe(true);
    for (const p of ["config/*.json", "package.json", "**/*.app.yaml", "!*.json"])
      expect(matchesEveryFile(p), p).toBe(false);
  });
});
