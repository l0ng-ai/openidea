import { describe, expect, it, vi } from "vitest";
import type { CodeAction, WorkspaceEdit } from "@/bindings";
import { readyOrganizeImportsAction, unambiguousImport } from "./autoImport";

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

const organizeEdit = (): WorkspaceEdit => ({
  files: [
    {
      kind: "edit",
      path: "/p/Sample.java",
      edits: [
        {
          range: { start: { line: 3, col: 0 }, end: { line: 4, col: 0 } },
          new_text: "",
        },
      ],
    },
  ],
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

  it("recognizes java-analyzer's add-import fix in the Chinese UI", () => {
    const fix = action("导入 lombok.extern.slf4j.Slf4j");
    expect(unambiguousImport([fix, action("创建类 Slf4j")])).toBe(fix);
    expect(unambiguousImport([fix, action("导入 org.example.Slf4j")])).toBeNull();
    const traditional = action("匯入 lombok.extern.slf4j.Slf4j");
    expect(unambiguousImport([traditional, action("建立類別 Slf4j")])).toBe(traditional);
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

describe("readyOrganizeImportsAction", () => {
  const organize = (over: Partial<CodeAction> = {}) =>
    action("Organize imports", { kind: "source.organizeImports", ...over });

  it("resolves a lazy organize-imports action that has data but no edit", async () => {
    const lazy = organize({ data: '{"id":"organize_imports"}' });
    const resolved = { ...lazy, edit: organizeEdit() };
    const resolve = vi.fn(async (a: CodeAction) => {
      expect(a).toBe(lazy);
      return resolved;
    });
    await expect(readyOrganizeImportsAction([lazy], resolve)).resolves.toBe(resolved);
    expect(resolve).toHaveBeenCalledOnce();
  });

  it("uses an action that already has an edit without resolving", async () => {
    const ready = organize({ edit: organizeEdit() });
    const resolve = vi.fn(async (a: CodeAction) => a);
    await expect(readyOrganizeImportsAction([ready], resolve)).resolves.toBe(ready);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("skips disabled actions and lazy actions that cannot be resolved to an edit", async () => {
    const resolve = vi.fn(async (a: CodeAction) => a);
    await expect(
      readyOrganizeImportsAction(
        [
          organize({ disabledReason: "unavailable", edit: organizeEdit() }),
          organize(),
          action("Import 'HashMap' (java.util)", { data: "{}" }),
        ],
        resolve,
      ),
    ).resolves.toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();

    const lazy = organize({ data: '{"id":"organize_imports"}' });
    const unresolved = vi.fn(async (a: CodeAction) => a);
    await expect(readyOrganizeImportsAction([lazy], unresolved)).resolves.toBeUndefined();
    expect(unresolved).toHaveBeenCalledOnce();
  });
});
