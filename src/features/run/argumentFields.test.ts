import { describe, expect, it } from "vitest";
import { BUILTIN_TYPES } from "./types";

describe("run configuration argument fields", () => {
  it("edit program and script arguments with the expandable one-per-line editor", () => {
    const plain = BUILTIN_TYPES.flatMap((type) =>
      (type.fields ?? [])
        .filter(
          (f) =>
            /^(Arguments|Program arguments|Script arguments|Application arguments)$/.test(f.label) &&
            f.control !== "arguments",
        )
        .map((f) => `${type.id}.${f.key}`),
    );
    expect(plain).toEqual([]);
  });
});
