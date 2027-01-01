import { describe, expect, it } from "vitest";
import {
  displayEnvValue,
  entriesFromRunParam,
  environmentChanges,
  isSensitiveEnvKey,
  mergeRunConfigEnvironment,
  SECRET_MASK,
  validateEnvironment,
} from "./containerEnv";

describe("container environment helpers", () => {
  it("hides common credential keys without hiding ordinary runtime settings", () => {
    for (const key of ["PASSWORD", "POSTGRES_PASSWORD", "API_TOKEN", "AWS_SECRET_ACCESS_KEY", "DATABASE_URL"]) {
      expect(isSensitiveEnvKey(key), key).toBe(true);
      expect(displayEnvValue(key, "top-secret"), key).toBe(SECRET_MASK);
    }
    for (const key of ["PATH", "MODE", "NODE_ENV", "LANG"]) {
      expect(isSensitiveEnvKey(key), key).toBe(false);
      expect(displayEnvValue(key, "visible"), key).toBe("visible");
    }
  });

  it("validates names, duplicates, and NUL values", () => {
    expect(validateEnvironment([{ key: "MODE", value: "dev" }])).toBeNull();
    expect(validateEnvironment([{ key: " ", value: "x" }])).toMatch(/empty/);
    expect(validateEnvironment([{ key: "A=B", value: "x" }])).toMatch(/contain/);
    expect(
      validateEnvironment([
        { key: "A", value: "1" },
        { key: "A", value: "2" },
      ]),
    ).toMatch(/Duplicate/);
    expect(validateEnvironment([{ key: "A", value: "1\0" }])).toMatch(/NUL/);
  });

  it("shows only real value changes", () => {
    const changes = environmentChanges(
      [
        { key: "MODE", value: "old" },
        { key: "API_TOKEN", value: "old-secret" },
        { key: "GONE", value: "1" },
      ],
      [
        { key: "API_TOKEN", value: "new-secret" },
        { key: "MODE", value: "new" },
        { key: "ADDED", value: "1" },
      ],
    );
    expect(changes).toEqual([
      { key: "ADDED", kind: "added", newValue: "1" },
      { key: "API_TOKEN", kind: "changed", oldValue: "old-secret", newValue: "new-secret" },
      { key: "GONE", kind: "removed", oldValue: "1" },
      { key: "MODE", kind: "changed", oldValue: "old", newValue: "new" },
    ]);
    expect(environmentChanges([{ key: "MODE", value: "dev" }], [{ key: "MODE", value: "dev" }])).toEqual([]);
  });

  it("applies run configuration overrides over the existing container environment", () => {
    expect(entriesFromRunParam("MODE=old; EMPTY=; NO_EQUALS")).toEqual([
      { key: "MODE", value: "old" },
      { key: "EMPTY", value: "" },
      { key: "NO_EQUALS", value: "" },
    ]);
    expect(
      mergeRunConfigEnvironment(
        [
          { key: "PATH", value: "/usr/bin" },
          { key: "MODE", value: "old" },
        ],
        "MODE=new; ADDED=yes",
      ),
    ).toEqual([
      { key: "PATH", value: "/usr/bin" },
      { key: "MODE", value: "new" },
      { key: "ADDED", value: "yes" },
    ]);
  });
});
