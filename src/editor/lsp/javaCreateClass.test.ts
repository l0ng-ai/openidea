import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { CodeAction, FileEntry, WorkspaceEdit } from "@/bindings";
import type { ProjectInfo } from "@/platform/ipc";

const fsReadDir = vi.hoisted(() => vi.fn());
const lspResolveCodeAction = vi.hoisted(() => vi.fn());
const applyWorkspaceEdit = vi.hoisted(() => vi.fn());
const openFile = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      fsReadDir,
      lspResolveCodeAction,
      applyWorkspaceEdit,
    },
  };
});
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<object>()),
  editorService: () => ({ openFile }),
}));

const { useProject } = await import("@/platform/project");
const { useProjectRoots } = await import("@/platform/projectRoots");
const {
  adaptCreateTypeEdit,
  applyCreateTypeQuickFix,
  collectJavaPackages,
  createTypeInfo,
  importEdit,
  javaPackageOf,
  javaPackageProblem,
  rewritePackage,
  synthesizeCreateTypeEdit,
  targetJavaFile,
} = await import("./javaCreateClass");
const { useJavaCreateClassDialog } = await import("./javaCreateClassStore");

const ok = <T>(data: T) => ({ status: "ok" as const, data });
const fileEntry = (name: string, kind: "file" | "dir" = "file") => ({ name, kind }) as FileEntry;

const action = (over: Partial<CodeAction> = {}): CodeAction =>
  ({
    title: "Create class `Widget`",
    kind: "quickfix",
    isPreferred: false,
    disabledReason: null,
    edit: null,
    command: null,
    data: { id: "create_class", label: "Create class `Widget`" },
    server: 1,
    ...over,
  }) as CodeAction;

const baseEdit: WorkspaceEdit = {
  files: [
    { kind: "create", path: "/p/src/main/java/com/acme/app/Widget.java", overwrite: false },
    {
      kind: "edit",
      path: "/p/src/main/java/com/acme/app/Widget.java",
      edits: [
        {
          range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
          new_text: "package com.acme.app;\n\nimport java.util.List;\n\npublic class Widget {\n}\n",
        },
      ],
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  useProject.setState({ project: { root: "/p", name: "p" } as ProjectInfo });
  useProjectRoots.setState({
    root: "/p",
    detected: [
      { path: "src/main/java", kind: "source", detectedFrom: "pom.xml" },
      { path: "src/test/java", kind: "test", detectedFrom: "pom.xml" },
    ],
  });
  useJavaCreateClassDialog.setState({ request: null });
});

afterEach(() => {
  useProject.setState({ project: null });
  useProjectRoots.setState({ root: null, detected: [] });
  useJavaCreateClassDialog.setState({ request: null });
});

describe("Java create type quick fix helpers", () => {
  it("recognizes java-analyzer data ids and server titles of create-type quick fixes", () => {
    expect(createTypeInfo(action())).toEqual({ id: "create_class", name: "Widget", kind: "class" });
    expect(createTypeInfo(action({ title: "Create class 'Order'", data: null }))).toEqual({
      id: "create_class",
      name: "Order",
      kind: "class",
    });
    expect(createTypeInfo(action({ title: "新建接口 `Repo`", data: null }))).toEqual({
      id: "create_interface",
      name: "Repo",
      kind: "interface",
    });
    expect(createTypeInfo(action({ title: "Extract method", data: null }))).toBeNull();
    expect(createTypeInfo(action({ title: "Create class 'Order' in package 'com.acme.shop'", data: null }))).toEqual({
      id: "create_class",
      name: "Order",
      kind: "class",
      packageName: "com.acme.shop",
    });
  });

  it.each([
    "Create class 'Part' in type 'Order'",
    "Create member class 'Part'",
    "Create enum constant 'RED' in 'Color'",
    "Create record 'Part' in type 'Order'",
    "Create new class in package 'com.acme'",
  ])("leaves %s to the server", (title) => {
    expect(createTypeInfo(action({ title, data: null }))).toBeNull();
  });

  it("adds no import for a reference that names the package", () => {
    const target = {
      name: "Widget",
      kind: "class" as const,
      root: "/p/src/main/java",
      currentPath: "/p/src/main/java/com/acme/app/Main.java",
      currentText: "package com.acme.app;\n",
      currentPackage: "com.acme.app",
      qualifier: "com.acme.shop",
    };
    const edited = (packageName: string) =>
      adaptCreateTypeEdit(baseEdit, { ...target, packageName }).files.map((file) => ("path" in file ? file.path : ""));
    expect(edited("com.acme.shop")).not.toContain(target.currentPath);
    expect(edited("com.acme.util")).toContain(target.currentPath);
  });

  it("reads and validates packages and rewrites the package line", () => {
    expect(javaPackageOf("package com.acme.app;\nclass Main {}\n")).toBe("com.acme.app");
    expect(javaPackageOf("class Main {}\n")).toBe("");
    expect(javaPackageProblem("com.acme.app")).toBeNull();
    expect(javaPackageProblem("")).toBeNull();
    expect(javaPackageProblem("com..acme")).toBe("Package name is not valid");
    expect(rewritePackage("package com.acme.app;\n\npublic class Widget {}\n", "com.acme.util")).toBe(
      "package com.acme.util;\n\npublic class Widget {}\n",
    );
    expect(rewritePackage("package com.acme.app;\n\npublic class Widget {}\n", "")).toBe("public class Widget {}\n");
    expect(rewritePackage("public class Widget {}\n", "com.acme.util")).toBe(
      "package com.acme.util;\n\npublic class Widget {}\n",
    );
  });

  it("computes target file paths and import insertion points", () => {
    expect(targetJavaFile("/p/src/main/java", "com.acme.util", "Widget.java")).toBe(
      "/p/src/main/java/com/acme/util/Widget.java",
    );
    expect(targetJavaFile("/p/src/main/java", "", "Widget.java")).toBe("/p/src/main/java/Widget.java");
  });

  it.each([
    ["below the package line", "package a;\n\nclass Main {}\n", "package a;\n\nimport x.Y;\n\nclass Main {}\n"],
    ["with no blank line there", "package a;\nclass Main {}\n", "package a;\n\nimport x.Y;\n\nclass Main {}\n"],
    ["after the imports", "import a.B;\n\nclass Main {}\n", "import a.B;\nimport x.Y;\n\nclass Main {}\n"],
    [
      "before static imports",
      "package a;\n\nimport a.B;\n\nimport static a.C.d;\n\nclass Main {}\n",
      "package a;\n\nimport a.B;\nimport x.Y;\n\nimport static a.C.d;\n\nclass Main {}\n",
    ],
    [
      "not at a line of a text block",
      'package a;\n\nclass Main {\n  String s = """\nimport q.R;\n""";\n}\n',
      'package a;\n\nimport x.Y;\n\nclass Main {\n  String s = """\nimport q.R;\n""";\n}\n',
    ],
    ["without a package", "class Main {}\n", "import x.Y;\n\nclass Main {}\n"],
  ])("adds an import %s", (_, text, expected) => {
    const { range, new_text } = importEdit(text, "x.Y");
    const lines = text.split("\n");
    const at = lines.slice(0, range.start.line).join("\n").length + (range.start.line ? 1 : 0);
    expect(text.slice(0, at) + new_text + text.slice(at)).toBe(expected);
  });

  it("moves the created class to another package and adds its import to the current file", () => {
    const adapted = adaptCreateTypeEdit(baseEdit, {
      root: "/p/src/main/java",
      packageName: "com.acme.util",
      name: "Widget",
      kind: "class",
      currentPath: "/p/src/main/java/com/acme/app/Main.java",
      currentText: "package com.acme.app;\n\npublic class Main {\n    Widget widget;\n}\n",
      currentPackage: "com.acme.app",
    });
    const create = adapted.files.find((file) => file.kind === "create");
    expect(create).toMatchObject({ kind: "create", path: "/p/src/main/java/com/acme/util/Widget.java" });
    const createdEdit = adapted.files.find(
      (file) => file.kind === "edit" && file.path === "/p/src/main/java/com/acme/util/Widget.java",
    );
    expect(createdEdit?.kind === "edit" && createdEdit.edits[0]?.new_text).toBe(
      "package com.acme.util;\n\nimport java.util.List;\n\npublic class Widget {\n}\n",
    );
    const currentEdit = adapted.files.find(
      (file) => file.kind === "edit" && file.path === "/p/src/main/java/com/acme/app/Main.java",
    );
    expect(currentEdit).toMatchObject({
      kind: "edit",
      edits: [
        {
          range: { start: { line: 1, col: 0 }, end: { line: 1, col: 0 } },
          new_text: "\nimport com.acme.util.Widget;\n",
        },
      ],
    });
  });

  it("keeps the same-package class in place and adds no import", () => {
    const adapted = adaptCreateTypeEdit(baseEdit, {
      root: "/p/src/main/java",
      packageName: "com.acme.app",
      name: "Widget",
      kind: "class",
      currentPath: "/p/src/main/java/com/acme/app/Main.java",
      currentText: "package com.acme.app;\n\npublic class Main {}\n",
      currentPackage: "com.acme.app",
    });
    expect(adapted.files.find((file) => file.kind === "create")).toMatchObject({
      path: "/p/src/main/java/com/acme/app/Widget.java",
    });
    expect(adapted.files.filter((file) => file.kind === "edit")).toHaveLength(1);
    expect(
      adapted.files.some((file) => file.kind === "edit" && file.path === "/p/src/main/java/com/acme/app/Main.java"),
    ).toBe(false);
  });

  it("synthesizes a plain type when the server has no edit", () => {
    const edit = synthesizeCreateTypeEdit({
      root: "/p/src/main/java",
      packageName: "com.acme.util",
      name: "Widget",
      kind: "interface",
      currentPath: "/p/src/main/java/com/acme/app/Main.java",
      currentText: "package com.acme.app;\n\nclass Main {}\n",
      currentPackage: "com.acme.app",
    });
    expect(edit.files).toContainEqual({
      kind: "create",
      path: "/p/src/main/java/com/acme/util/Widget.java",
      overwrite: false,
    });
    const created = edit.files.find(
      (file) => file.kind === "edit" && file.path === "/p/src/main/java/com/acme/util/Widget.java",
    );
    expect(created?.kind === "edit" && created.edits[0]?.new_text).toBe(
      "package com.acme.util;\n\npublic interface Widget {\n}\n",
    );
  });

  it("lists project packages from Java folders under the source roots", async () => {
    const dirs: Record<string, FileEntry[]> = {
      "/p/src/main/java": [fileEntry("com", "dir"), fileEntry("README.md")],
      "/p/src/main/java/com": [fileEntry("acme", "dir")],
      "/p/src/main/java/com/acme": [fileEntry("Main.java"), fileEntry("app", "dir")],
      "/p/src/main/java/com/acme/app": [fileEntry("Main.java")],
      "/p/src/test/java": [fileEntry("com", "dir")],
      "/p/src/test/java/com": [fileEntry("acme", "dir")],
      "/p/src/test/java/com/acme": [fileEntry("app", "dir")],
      "/p/src/test/java/com/acme/app": [fileEntry("AppTest.java")],
    };
    fsReadDir.mockImplementation(async (path: string) => ok(dirs[path] ?? []));
    await expect(collectJavaPackages(["/p/src/main/java", "/p/src/test/java"])).resolves.toEqual([
      "com.acme",
      "com.acme.app",
    ]);
  });
});

describe("Java create type quick fix flow", () => {
  const openView = () =>
    new EditorView({
      state: EditorState.create({
        doc: "package com.acme.app;\n\npublic class Main {\n    Widget widget;\n}\n",
      }),
    });

  it("does nothing when the dialog is cancelled", async () => {
    const view = openView();
    const running = applyCreateTypeQuickFix(
      view,
      { doc: 1, path: "/p/src/main/java/com/acme/app/Main.java", language: "java", uiMode: null, readOnly: false },
      action(),
    );
    await vi.waitFor(() => expect(useJavaCreateClassDialog.getState().request).not.toBeNull());
    const request = useJavaCreateClassDialog.getState().request!;
    expect(request.currentPackage).toBe("com.acme.app");
    expect(request.roots).toEqual([
      { path: "/p/src/main/java", label: "src/main/java" },
      { path: "/p/src/test/java", label: "src/test/java" },
    ]);
    useJavaCreateClassDialog.setState({ request: null });
    request.resolve(null);
    expect(await running).toBe(true);
    expect(lspResolveCodeAction).not.toHaveBeenCalled();
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();
    view.destroy();
  });

  it("resolves the server edit, relocates the class and imports it in the current file", async () => {
    lspResolveCodeAction.mockResolvedValue(ok({ ...action(), edit: baseEdit }));
    applyWorkspaceEdit.mockResolvedValue(ok(null));
    const view = openView();
    const running = applyCreateTypeQuickFix(
      view,
      { doc: 1, path: "/p/src/main/java/com/acme/app/Main.java", language: "java", uiMode: null, readOnly: false },
      action(),
    );
    await vi.waitFor(() => expect(useJavaCreateClassDialog.getState().request).not.toBeNull());
    const request = useJavaCreateClassDialog.getState().request!;
    useJavaCreateClassDialog.setState({ request: null });
    request.resolve({ packageName: "com.acme.util", root: "/p/src/main/java" });
    expect(await running).toBe(true);
    expect(lspResolveCodeAction).toHaveBeenCalledOnce();
    const applied = applyWorkspaceEdit.mock.calls[0]![0] as WorkspaceEdit;
    expect(applied.files).toContainEqual({
      kind: "create",
      path: "/p/src/main/java/com/acme/util/Widget.java",
      overwrite: false,
    });
    const current = applied.files.find(
      (file) => file.kind === "edit" && file.path === "/p/src/main/java/com/acme/app/Main.java",
    );
    expect(current).toMatchObject({
      kind: "edit",
      edits: [{ new_text: "\nimport com.acme.util.Widget;\n" }],
    });
    view.destroy();
  });
});
