import { afterEach, describe, expect, it, vi } from "vitest";
import { createFromTemplate, packageFor } from "../files/create";
import { renderFileTemplate, type FileTemplate } from "../files/model";
import { BUILTIN_FILE_TEMPLATES } from "../files/builtins";
import { activate as activateTemplates } from "../index";
import { executeAction, getAction } from "@/platform/actions";
import { menuGroupItems } from "@/workbench/contributions";
import { useProject } from "@/platform/project";

const files = vi.hoisted(() => new Map<string, string>());
const calls = vi.hoisted(() => ({
  bytes: vi.fn(),
  empty: vi.fn(),
  openFile: vi.fn(),
  notify: vi.fn(),
  resolve: vi.fn(),
  rollback: vi.fn(),
  choose: vi.fn(),
  apply: vi.fn(),
  docOpen: vi.fn(async (path: string) => ({ id: 1, text: files.get(path), version: 3, large: false })),
  outline: vi.fn(async () => [] as { kind: string; name: string }[]),
  close: vi.fn(),
}));

const view = vi.hoisted(() => ({
  state: { doc: { length: 0, toString: (): string => "" }, selection: { main: { head: 0 } } },
  dispatch: vi.fn(),
  focus: vi.fn(),
}));

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  call: (result: unknown) => result,
  commands: {
    fsCreateFileBytes: (path: string, data: string) => {
      calls.bytes(path);
      files.set(path, new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0))));
      return Promise.resolve(null);
    },
    fsCreateFile: (path: string) => {
      calls.empty(path);
      files.set(path, "");
      return Promise.resolve(null);
    },
    fsReadDir: async (dir: string) =>
      [...files.keys()]
        .filter((path) => path.slice(0, path.lastIndexOf("/")) === dir)
        .map((path) => ({ kind: "file", name: path.slice(dir.length + 1), path })),
    fsReadText: async (path: string) => {
      if (files.get(path) === "unreadable") throw new Error(path);
      return files.get(path);
    },
    fsEntryKind: async (path: string) => {
      if (files.has(path)) return "file";
      throw Object.assign(new Error(path), { kind: "notFound" });
    },
    docOpen: calls.docOpen,
    docClose: calls.close,
    docOutline: calls.outline,
    applyWorkspaceEdit: calls.apply,
  },
}));

vi.mock("@/workbench/inputDialogs", () => ({ chooseItem: calls.choose }));

vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "C:\\Users\\ann\\" }));

vi.mock("@/editor/api", async (original) => ({
  ...(await original<typeof import("@/editor/api")>()),
  editorsFor: (path: string) => (/\.(?:py|rs|asmdef|asmref)$/.test(path) ? [{ view }] : []),
  activeEditor: () => null,
}));

vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: vi.fn(async () => true),
}));

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({
    openFile: async (path: string) => void calls.openFile(path),
    saveAll: async () => {},
  }),
  maybeEditorService: () => ({ activePath: () => null }),
  notifications: () => ({ notify: calls.notify }),
  resolveFileEditor: (path: string) => {
    calls.resolve(path);
    // A notebook: its own editor kind, no CodeMirror view.
    return Promise.resolve(
      /\.ipynb$/.test(path)
        ? { input: { kind: "notebook", key: `notebook:${path}` }, admit: () => {}, rollback: calls.rollback }
        : null,
    );
  },
}));

const NOTEBOOK_BODY = `{
 "cells": [
  {
   "cell_type": "markdown",
   "metadata": {},
   "source": ["# $NAME$"]
  }
 ],
 "metadata": {},
 "nbformat": 4,
 "nbformat_minor": 5
}
`;

const notebook: FileTemplate = {
  id: "user.jupyter",
  name: "Jupyter Notebook",
  icon: "file-jupyter",
  extension: "ipynb",
  nameStyle: "asis",
  kinds: [{ id: "notebook", label: "Notebook", body: NOTEBOOK_BODY }],
};

afterEach(() => {
  files.clear();
  vi.clearAllMocks();
  useProject.setState({ project: null });
});

describe("createFromTemplate", () => {
  it("writes the rendered body before a notebook editor takes the file", async () => {
    useProject.setState({ project: { root: "/p", name: "p" } as never });
    const path = await createFromTemplate(notebook, notebook.kinds[0]!, "/p", "analysis");

    expect(path).toBe("/p/analysis.ipynb");
    expect(files.get(path)).toBe(NOTEBOOK_BODY.replace("$NAME$", "analysis"));
    expect(JSON.parse(files.get(path)!)).toMatchObject({
      nbformat: 4,
      cells: [{ cell_type: "markdown", source: ["# analysis"] }],
    });
    expect(calls.empty).not.toHaveBeenCalled();
    // The kind owns the document, so there is no "could not insert" warning.
    expect(calls.notify).not.toHaveBeenCalled();
    expect(calls.resolve).toHaveBeenCalledWith(path);
    // The probe's acquisitions (the notebook backend session) are released.
    expect(calls.rollback).toHaveBeenCalledTimes(1);
    expect(calls.openFile).toHaveBeenCalledWith(path);
    // The body is on disk before the editor reads it.
    expect(calls.bytes.mock.invocationCallOrder[0]!).toBeLessThan(calls.openFile.mock.invocationCallOrder[0]!);
  });

  it("inserts a text template into the editor view, caret at $END$", async () => {
    const py: FileTemplate = {
      ...notebook,
      id: "user.py",
      extension: "py",
      kinds: [{ id: "script", label: "Script", body: "print(1)\n$END$" }],
    };
    const path = await createFromTemplate(py, py.kinds[0]!, "/p", "main");

    expect(calls.bytes).not.toHaveBeenCalled();
    expect(calls.empty).toHaveBeenCalledWith(path);
    expect(view.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ changes: { from: 0, insert: "print(1)\n" }, userEvent: "input" }),
    );
    expect(calls.notify).not.toHaveBeenCalled();
  });

  it("fills $USER$ with the OS account, not a name parsed from the project path", async () => {
    useProject.setState({ project: { root: "D:/work/p", name: "p" } as never });
    const header: FileTemplate = { ...notebook, kinds: [{ id: "by", label: "By", body: "// by $USER$\n" }] };
    const path = await createFromTemplate(header, header.kinds[0]!, "D:/work/p", "by");

    expect(files.get(path)).toBe("// by ann\n");
  });

  it("creates an empty file when the template renders nothing", async () => {
    const empty: FileTemplate = { ...notebook, kinds: [{ id: "blank", label: "Empty", body: "" }] };
    const path = await createFromTemplate(empty, empty.kinds[0]!, "/p", "blank");

    expect(calls.empty).toHaveBeenCalledWith(path);
    expect(files.get(path)).toBe("");
    expect(calls.bytes).not.toHaveBeenCalled();
    expect(calls.notify).not.toHaveBeenCalled();
  });

  it("renders the notebook body a text template would have got", () => {
    const { text } = renderFileTemplate(NOTEBOOK_BODY, { name: "report", fileName: "report.ipynb" });
    expect(JSON.parse(text)).toMatchObject({
      nbformat: 4,
      cells: [{ cell_type: "markdown", source: ["# report"] }],
    });
  });
});

describe("Go package of a new file", () => {
  const go = BUILTIN_FILE_TEMPLATES.find((t) => t.id === "go")!;
  const gen = "//go:build ignore\n\npackage main\n";

  it.each<[string, Record<string, string>, string]>([
    ["skips a generator the build ignores", { "gen.go": gen, "store.go": "package storage\n" }, "storage"],
    [
      "skips a generator with the old constraint form",
      { "gen.go": "// +build ignore\n\npackage main\n", "store.go": "package storage\n" },
      "storage",
    ],
    [
      "skips a tools file of a main package",
      { "deps.go": "//go:build tools\n\npackage tools\n", "main.go": "package main\n" },
      "main",
    ],
    [
      "uses a platform file next to a generator",
      { "gen.go": gen, "store_unix.go": "//go:build unix\n\npackage storage\n" },
      "storage",
    ],
    [
      "uses the platform files of a command next to a tools file",
      {
        "main_linux.go": "//go:build linux\n\npackage main\n",
        "tools.go": "//go:build tools\n\npackage tools\n",
      },
      "main",
    ],
    [
      "skips a magefile of a library",
      { "magefile.go": "//go:build mage\n\npackage main\n", "store.go": "package storage\n" },
      "storage",
    ],
    [
      "keeps a file built without the tools tag",
      {
        "store.go": "//go:build !tools\n\npackage storage\n",
        "zz_mage.go": "//go:build mage\n\npackage main\n",
      },
      "storage",
    ],
    ["uses a test file next to a generator", { "gen.go": gen, "store_test.go": "package storage_test\n" }, "storage"],
    ["keeps the package of a folder of scripts", { "a.go": gen, "b.go": gen }, "main"],
    ["passes over an empty file", { "a.go": "", "store.go": "package storage\n" }, "storage"],
    ["passes over an unreadable file", { "a.go": "unreadable", "store.go": "package storage\n" }, "storage"],
    [
      "ignores a constraint quoted after the package clause",
      { "a.go": "package storage\n\n//go:build ignore\n", "b.go": "package other\n" },
      "storage",
    ],
    ["prefers a regular file to a test", { "a_test.go": "package x_test\n", "b.go": "package storage\n" }, "storage"],
    [
      "passes over a package line in a block comment",
      { "doc.go": "/*\nStore implements the\npackage used by servers.\n*/\npackage storage\n" },
      "storage",
    ],
    [
      "reads the clause after a one-line block comment",
      { "a.go": "// Copyright\r\n/* a **/ /* b */ package storage\r\n" },
      "storage",
    ],
    [
      "passes over a file without a clause",
      { "a.go": "/* open\npackage broken\n", "b.go": "package storage\n" },
      "storage",
    ],
    ["falls back to the folder name", { "README.md": "package docs\n" }, "store"],
  ])("%s", async (_, siblings, expected) => {
    useProject.setState({ project: { root: "/p", name: "p" } as never });
    for (const [name, text] of Object.entries(siblings)) files.set(`/p/store/${name}`, text);
    expect(await packageFor(go, "/p/store")).toBe(expected);
  });

  it("names a folder inside a command after itself", async () => {
    useProject.setState({ project: { root: "/p", name: "p" } as never });
    files.set("/p/cmd/app/main.go", "package main\n");
    files.set("/p/cmd/root.go", "package cmd\n");
    expect(await packageFor(go, "/p/cmd/app/config")).toBe("config");
    expect(await packageFor(go, "/p/cmd/app/config/yaml")).toBe("yaml");
    expect(await packageFor(go, "/p/cmd/app")).toBe("main");
    expect(await packageFor(go, "/p/cmd/server")).toBe("main");
    // A script the build ignores doesn't make `tools` a command.
    files.set("/p/cmd/tools/gen.go", gen);
    expect(await packageFor(go, "/p/cmd/tools/lint")).toBe("main");
    files.set("/p/cmd/app/plugins/a/a.go", "package main\n");
    expect(await packageFor(go, "/p/cmd/app/plugins/a")).toBe("main");
  });

  it("infers a Go package in a project opened at the file system root", async () => {
    useProject.setState({ project: { root: "/", name: "/" } as never });
    files.set("/cmd/app/main.go", "package main\n");
    expect(await packageFor(go, "/srv/store")).toBe("store");
    expect(await packageFor(go, "/cmd/app/config")).toBe("config");
    expect(await packageFor(go, "/cmd/app")).toBe("main");
  });

  it("reads the module of a major version folder", async () => {
    files.set("/p/store/v3/go.mod", "module example.com/store/v3\n");
    expect(await packageFor(go, "/p/store/v3")).toBe("store");
    files.set("/p/store/v3/db.go", "package storage\n");
    expect(await packageFor(go, "/p/store/v3")).toBe("storage");
    expect(await packageFor(go, "/p/api/v3")).toBe("v3");
  });
});

describe("Rust modules", () => {
  const rust = BUILTIN_FILE_TEMPLATES.find((t) => t.id === "rust")!;
  const create = (input: string, id = "module") => createFromTemplate(rust, { ...rust.kinds[0]!, id }, "/p", input);

  it.each([
    ["module", "demo/src/test.rs"],
    ["module-dir", "demo/src/test/mod.rs"],
  ])("creates %s and declares it in the chosen crate root in one edit", async (kind, file) => {
    files.set("/p/demo/src/lib.rs", "");
    files.set("/p/demo/src/main.rs", "fn main() {}");
    calls.choose.mockResolvedValueOnce("main.rs");
    await create("demo/src/test", kind);
    expect(calls.choose).toHaveBeenCalledWith(expect.objectContaining({ items: ["lib.rs", "main.rs"] }));
    const end = { line: 0, col: 12 };
    expect(calls.apply.mock.calls[0]![0].files).toMatchObject([
      { kind: "create", path: `/p/${file}`, overwrite: false },
      { kind: "edit", path: `/p/${file}`, edits: [{ new_text: "\n" }] },
      {
        kind: "edit",
        path: "/p/demo/src/main.rs",
        version: 3,
        edits: [{ range: { start: end, end }, new_text: "\nmod test;\n" }],
      },
    ]);
    expect(calls.openFile).toHaveBeenCalledWith(`/p/${file}`);
    expect(calls.close).toHaveBeenCalledWith(1);
  });

  it.each(["test.rs", "test/mod.rs"])("declares a child in %s using its snake_case name", async (file) => {
    files.set(`/p/src/${file}`, "fn http_client() {}\n");
    calls.outline.mockResolvedValueOnce([{ kind: "function", name: "http_client" }]);
    await create("src/test/HttpClient");
    expect(calls.apply.mock.calls[0]![0].files.at(-1)).toMatchObject({
      path: `/p/src/${file}`,
      edits: [{ new_text: "mod http_client;\n" }],
    });
    expect(calls.choose).not.toHaveBeenCalled();
  });

  it.each(["test", "r#type", "测试"])("keeps an existing declaration for %s", async (name) => {
    files.set("/p/src/lib.rs", `pub mod ${name};`);
    calls.outline.mockResolvedValueOnce([{ kind: "module", name }]);
    const path = await create(`src/${name.replace(/^r#/, "")}`);
    expect(calls.apply.mock.calls[0]![0].files).toMatchObject([
      { kind: "create", path },
      { kind: "edit", path, edits: [{ new_text: "\n" }] },
    ]);
  });

  it("sets the caret without saving unrelated drafts when the workspace edit wrote the body", async () => {
    files.set("/p/src/lib.rs", "");
    const kind = { ...rust.kinds[0]!, body: "// $NAME$\n$END$\n" };
    const doc = view.state.doc;
    view.state.doc = { length: 9, toString: () => "// type\n\n" };
    try {
      await createFromTemplate(rust, kind, "/p/src", "type");
      expect(calls.apply.mock.calls[0]![0].files.at(-1).edits[0].new_text).toBe("mod r#type;\n");
      expect(view.dispatch.mock.calls[0]![0]).toMatchObject({ changes: undefined, selection: { head: 8 } });
      expect(executeAction).not.toHaveBeenCalledWith("file.save");
    } finally {
      view.state.doc = doc;
    }
  });

  it("does not register a new crate root or a plain file", async () => {
    files.set("/p/src/lib.rs", "");
    await create("src/main.rs");
    const plain = BUILTIN_FILE_TEMPLATES.find((t) => t.id === "file")!;
    await createFromTemplate(plain, plain.kinds[0]!, "/p/src", "plain.rs");
    expect(calls.apply).not.toHaveBeenCalled();
    expect(calls.empty).toHaveBeenCalledTimes(2);
  });

  it("rejects the other layout of an existing module without adding a declaration", async () => {
    files.set("/p/src/lib.rs", "");
    files.set("/p/src/test.rs", "");
    await expect(create("src/test", "module-dir")).rejects.toThrow(/test.rs/);
    expect(calls.apply).not.toHaveBeenCalled();
    expect(calls.empty).not.toHaveBeenCalled();
  });

  it("does not append a declaration when the parent is too large for an outline", async () => {
    files.set("/p/src/lib.rs", "mod test;");
    calls.docOpen.mockResolvedValueOnce({ id: 1, text: "mod test;", version: 3, large: true });
    await expect(create("src/test")).rejects.toThrow("File too large");
    expect(calls.apply).not.toHaveBeenCalled();
  });

  it("releases the parent without creating a file on a version conflict", async () => {
    files.set("/p/src/lib.rs", "");
    calls.apply.mockRejectedValueOnce(new Error("stale"));
    await expect(create("src/test")).rejects.toThrow("stale");
    expect(calls.close).toHaveBeenCalledWith(1);
    expect(calls.empty).not.toHaveBeenCalled();
    expect(calls.openFile).not.toHaveBeenCalled();
  });

  it("creates nothing when the parent choice is cancelled", async () => {
    files.set("/p/src/main.rs", "");
    files.set("/p/src/lib.rs", "");
    calls.choose.mockResolvedValueOnce(null);
    await create("src/test");
    expect(calls.empty).not.toHaveBeenCalled();
    expect(calls.apply).not.toHaveBeenCalled();
    expect(calls.openFile).not.toHaveBeenCalled();
  });
});

describe("built-in Jupyter Notebook", () => {
  const builtin = BUILTIN_FILE_TEMPLATES.find((t) => t.id === "jupyter")!;

  it("writes the titled notebook body before the notebook editor takes the file", async () => {
    const titled = builtin.kinds.find((k) => k.id === "titled")!;
    const path = await createFromTemplate(builtin, titled, "/p", "analysis");

    expect(path).toBe("/p/analysis.ipynb");
    expect(JSON.parse(files.get(path)!)).toMatchObject({
      nbformat: 4,
      cells: [{ cell_type: "markdown", source: ["# analysis"] }],
    });
    expect(calls.notify).not.toHaveBeenCalled();
  });

  it("is listed in the New menu with its icon, without duplicating entries", () => {
    const dispose = activateTemplates();
    try {
      const items = menuGroupItems("new", { paths: ["/p"] });
      const actions = items.filter((i) => i.kind === "action");
      const row = actions.find((i) => i.kind === "action" && i.action === "templates.new.jupyter");
      expect(row).toMatchObject({ label: "Jupyter Notebook", icon: "file-jupyter" });
      const ids = actions.map((i) => i.action);
      expect(new Set(ids).size).toBe(ids.length);
    } finally {
      dispose();
    }
  });
});

describe("built-in Unity assembly templates", () => {
  it.each([
    ["asmdef", "Game.Core", "name"],
    ["asmref", "Game.Core", "reference"],
  ] as const)("creates .%s files from the New File action", async (id, name, field) => {
    const builtin = BUILTIN_FILE_TEMPLATES.find((t) => t.id === id)!;
    const path = await createFromTemplate(builtin, builtin.kinds[0]!, "/p/Assets/Core", name);

    expect(path).toBe(`/p/Assets/Core/${name}.${id}`);
    expect(calls.empty).toHaveBeenCalledWith(path);
    expect(calls.bytes).not.toHaveBeenCalled();
    expect(calls.notify).not.toHaveBeenCalled();
    const insert = (vi.mocked(view.dispatch).mock.calls.at(-1)?.[0] as { changes?: { insert?: string } } | undefined)
      ?.changes?.insert;
    expect(typeof insert).toBe("string");
    expect(JSON.parse(insert!)[field]).toBe(name);
  });

  it("lists both in the New menu with the JSON icon", () => {
    const dispose = activateTemplates();
    try {
      useProject.setState({ project: { root: "/p" } as never });
      for (const id of ["asmdef", "asmref"]) {
        expect(getAction(`templates.new.${id}`)).toBeUndefined();
        expect(menuGroupItems("new", { paths: ["/p"] })).not.toContainEqual(
          expect.objectContaining({ action: `templates.new.${id}` }),
        );
      }
      useProject.setState({ project: { root: "/p", unity: {} } as never });
      expect(getAction("templates.new.asmdef")).toBeDefined();
      expect(getAction("templates.new.asmref")).toBeDefined();
      const actions = menuGroupItems("new", { paths: ["/p"] }).filter((i) => i.kind === "action");
      for (const [id, label] of [
        ["asmdef", "Unity Assembly Definition"],
        ["asmref", "Unity Assembly Reference"],
      ] as const) {
        expect(actions.find((i) => i.kind === "action" && i.action === `templates.new.${id}`)).toMatchObject({
          label,
          icon: "file-json",
        });
      }
      const ids = actions.map((i) => i.action);
      expect(new Set(ids).size).toBe(ids.length);
    } finally {
      dispose();
    }
  });
});
