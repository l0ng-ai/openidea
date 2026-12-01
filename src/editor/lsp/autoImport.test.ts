import { describe, expect, it } from "vitest";
import type { CodeAction } from "@/bindings";
import { unambiguousImport } from "./autoImport";

const action = (title: string, over: Partial<CodeAction> = {}): CodeAction => ({
  title,
  kind: "quickfix",
  isPreferred: false,
  disabledReason: null,
  edit: null,
  command: null,
  data: null,
  server: 1,
  ...over,
});

describe("unambiguousImport", () => {
  it("applies the one import fix among other quick fixes", () => {
    const fix = action("Import 'ArrayList' (java.util)");
    expect(unambiguousImport([action("Create class 'ArrayList'"), fix])).toBe(fix);
  });

  it("recognizes C#'s add-using fix, titled with the directive", () => {
    // csharp-ls (Roslyn) for an unresolved `SceneManager`.
    const using = action("using UnityEngine.SceneManagement;", { isPreferred: true });
    const actions = [
      using,
      action("Generate field 'SceneManager' in 'Player'", { kind: null }),
      action("UnityEngine.SceneManagement.SceneManager", { kind: null }),
      action("Generate class 'SceneManager'", { kind: null }),
    ];
    expect(unambiguousImport(actions)).toBe(using);
    expect(unambiguousImport([action("using static System.Math;")])?.title).toBe("using static System.Math;");
  });

  it("leaves ambiguous, disabled and non-import fixes alone", () => {
    expect(unambiguousImport([action("using A.Scenes;"), action("using B.Scenes;")])).toBeNull();
    expect(
      unambiguousImport([action("using UnityEngine.SceneManagement;", { disabledReason: "unavailable" })]),
    ).toBeNull();
    expect(unambiguousImport([action("using UnityEngine.SceneManagement;", { kind: "refactor" })])).toBeNull();
    expect(unambiguousImport([action("Remove unnecessary usings")])).toBeNull();
    expect(unambiguousImport([action("UnityEngine.SceneManagement.SceneManager")])).toBeNull();
  });
});
