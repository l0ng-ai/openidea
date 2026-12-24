import { beforeEach, describe, expect, it, vi } from "vitest";
import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
const ipc = vi.hoisted(() => ({ navDocumentFile: vi.fn(), pathCompletions: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    // The real `call` awaits the invocation; a command that throws synchronously must be caught
    // the same way, so the stub evaluates the promise it is given.
    call: (p: Promise<unknown>) => p,
    commands: { ...actual.commands, ...ipc },
  };
});

import { fileOf, pathCompletionSource, pathContext, pathLike } from "./fileReferences";
import { lspDoc } from "./lsp";

describe("path completion context", () => {
  it("completes URL attributes, url(), @import and Markdown links eagerly", () => {
    expect(pathContext('<link rel="stylesheet" href="css/', "html")).toEqual({ prefix: "css/", eager: true });
    expect(pathContext("<img src=", "html")).toEqual({ prefix: "", eager: true });
    expect(pathContext(".a { background: url(../img/lo", "css")).toEqual({ prefix: "../img/lo", eager: true });
    expect(pathContext('@import "the', "scss")).toEqual({ prefix: "the", eager: true });
    expect(pathContext("See [docs](guide/", "markdown")).toEqual({ prefix: "guide/", eager: true });
  });

  it("completes bare path lines in ignore files", () => {
    expect(pathContext("target/", "ignore")).toEqual({ prefix: "target/", eager: true });
    expect(pathContext("src/comp", "ignore")).toEqual({ prefix: "src/comp", eager: true });
    expect(pathContext("node_modules", "ignore")).toEqual({ prefix: "node_modules", eager: true });
    expect(pathContext("!node_modules", "ignore")).toEqual({ prefix: "node_modules", eager: true });
    expect(pathContext("/src-tauri/gen", "ignore")).toEqual({ prefix: "/src-tauri/gen", eager: true });
    expect(pathContext("  # a comment", "ignore")).toBeNull();
    expect(pathContext("*.log", "ignore")).toBeNull();
    expect(pathContext("src/*.ts", "ignore")).toBeNull();
  });

  it("completes a Terraform path from its module's folder", () => {
    const terraform = (before: string) => pathContext(before, "terraform");
    expect(terraform('user_data = templatefile("${path.module}/tpl/us')).toEqual({ prefix: "./tpl/us", eager: true });
    expect(terraform('src = "${ path.module }/')).toEqual({ prefix: "./", eager: true });
    expect(terraform('a = "${file("${path.module}/in')).toEqual({ prefix: "./in", eager: true });
    for (const before of ['file("${path.module}', 'file("$${path.module}/a', 'file("${path.module}/${var.env}/a'])
      expect(terraform(before)?.prefix.startsWith("./") ?? false).toBe(false);
    expect(terraform('file("${path.module}/a.sh")')).toBeNull();
  });

  it("completes string literals only once they look like paths", () => {
    expect(pathContext('open("data/x', "python")).toEqual({ prefix: "data/x", eager: false });
    expect(pathLike("data/x") && pathLike("./") && pathLike("../a")).toBe(true);
    expect(pathLike("hello")).toBe(false);
    // Closed strings and module specifiers (the language server's job) are left alone.
    expect(pathContext('log("done") + x', "python")).toBeNull();
    expect(pathContext('import { a } from "./ut', "typescript")).toBeNull();
    expect(pathContext('const m = await import("./m', "javascript")).toBeNull();
    expect(pathContext('fetch("./data/', "typescript")).toEqual({ prefix: "./data/", eager: false });
  });
});

describe("completing after ${path.module}", () => {
  const complete = (path: string) => {
    const doc = 'a = file("${path.module}/tpl/us';
    const context = { doc: 1, path, language: "terraform", uiMode: "Terraform", readOnly: false };
    const state = EditorState.create({ doc, extensions: lspDoc.of(context) });
    return pathCompletionSource(new CompletionContext(state, doc.length, false));
  };
  beforeEach(() => {
    ipc.navDocumentFile.mockResolvedValue(null as never);
    ipc.pathCompletions.mockReset().mockResolvedValue([{ name: "user.tftpl", dir: false }]);
  });

  it("offers the files of the module's folder", async () => {
    const result = await complete("/w/web/main.tf");
    expect(ipc.pathCompletions).toHaveBeenCalledWith("/w/web/main.tf", "./tpl/");
    expect(result).toMatchObject({ from: 29, options: [{ label: "user.tftpl" }] });
  });

  it("offers nothing in a test, whose module is in another folder", async () => {
    expect(await complete("/w/web/tests/main.tftest.hcl")).toBeNull();
    expect(ipc.pathCompletions).not.toHaveBeenCalled();
  });
});

describe("the file a path in a document resolves from", () => {
  beforeEach(() => ipc.navDocumentFile.mockReset());

  it("asks the backend, which answers a cell with its notebook", async () => {
    ipc.navDocumentFile.mockResolvedValue("/w/a.ipynb");
    // A cell's own path is its uri, which names no folder; the notebook's does.
    await expect(fileOf({ doc: 7, path: "vscode-notebook-cell:/w/a.ipynb#c1" })).resolves.toBe("/w/a.ipynb");
    expect(ipc.navDocumentFile).toHaveBeenCalledWith(7);
  });

  it("asks nothing without a document", async () => {
    await expect(fileOf({ doc: -1, path: "/w/a.py" })).resolves.toBeNull();
    expect(ipc.navDocumentFile).not.toHaveBeenCalled();
  });
});
