import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { ExtractInterfaceInfo, ServerRefactored, WorkspaceEdit } from "@/bindings";

type Result = { status: "ok"; data: unknown } | { status: "error"; error: { kind: string; message: string } };
const ok = (data: unknown): Result => ({ status: "ok", data });

const lspExtractInterface = vi.fn<(...args: unknown[]) => Promise<Result>>();
const applyWorkspaceEdit = vi.fn(async () => ok(null));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      lspExtractInterface,
      applyWorkspaceEdit,
      cancelRequest: vi.fn(async () => undefined),
    },
  };
});
let answer = "continue";
const ask = vi.fn(async () => ({ button: answer }));
vi.mock("@/workbench/messages", () => ({ ask }));
const openFile = vi.fn(async () => undefined);
vi.mock("@/workbench/contributions", async (orig) => {
  const actual = await orig<typeof import("@/workbench/contributions")>();
  return { ...actual, editorService: () => ({ openFile }) };
});

const { extractInterface, interfaceProblem, memberLabel, packageChoices } = await import("./extractInterface");
const { lspDoc } = await import("@/editor/lsp/lsp");

const INFO: ExtractInterfaceInfo = {
  className: "MainImpl",
  members: [{ name: "hello", typeName: "void", parameters: [], handleIdentifier: "hello()" }],
  packages: [JSON.stringify({ displayName: "app", isParentOfSelectedFile: true })],
};
const EDIT: WorkspaceEdit = {
  files: [
    { kind: "create", path: "/w/src/app/Main.java", overwrite: false },
    {
      kind: "edit",
      path: "/w/src/app/Main.java",
      edits: [
        { range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } }, new_text: "public interface Main {}" },
      ],
      version: null,
    },
  ],
  preconditions: [],
};

let view: EditorView | null = null;
function makeRequest() {
  view = new EditorView({
    state: EditorState.create({
      doc: "package app;\npublic class MainImpl { public void hello() {} }\n",
      extensions: [
        lspDoc.of({ doc: 3, path: "/w/src/app/MainImpl.java", language: "java", uiMode: null, readOnly: false }),
      ],
    }),
  });
  const packages = packageChoices(INFO.packages);
  return {
    request: {
      seq: 1,
      view,
      doc: 3,
      pos: { line: 1, col: 13 },
      text: view.state.doc,
      info: INFO,
      packages,
    },
    pkg: packages[0]!,
  };
}

afterEach(() => {
  view?.destroy();
  view = null;
  answer = "continue";
  vi.clearAllMocks();
});

describe("extract interface", () => {
  it("labels methods with their parameter types and fields with their type", () => {
    const m = { name: "area", typeName: "double", parameters: ["int", "String"], handleIdentifier: "m" };
    expect(memberLabel(m)).toBe("area(int, String): double");
    expect(memberLabel({ ...m, parameters: [] })).toBe("area(): double");
    expect(memberLabel({ name: "UNIT", typeName: "int", parameters: null, handleIdentifier: "f" })).toBe("UNIT: int");
  });

  it("keeps each package's server JSON and marks the file's own package", () => {
    const json = [
      JSON.stringify({ displayName: "com.a", path: "src/com/a", isParentOfSelectedFile: true }),
      JSON.stringify({ displayName: "", path: "src" }),
    ];
    const [own, root] = packageChoices(json);
    expect(own).toMatchObject({ name: "com.a", current: true, json: json[0] });
    expect(root).toMatchObject({ name: "(default package)", current: false });
  });

  it("needs a valid name other than the class's and at least one member", () => {
    expect(interfaceProblem("", "Shape", 1)).toBe("No interface name specified");
    expect(interfaceProblem("1x", "Shape", 1)).toBe("Interface name is not a valid identifier");
    expect(interfaceProblem("Shape", "Shape", 1)).toBe("Interface name should differ from the class name");
    expect(interfaceProblem("HasArea", "Shape", 0)).toBe("Select the members to form the interface");
    expect(interfaceProblem("HasArea", "Shape", 2)).toBeNull();
    // Java identifiers take letters of any script.
    expect(interfaceProblem("处理器", "Shape", 1)).toBeNull();
    expect(interfaceProblem("Größe", "Shape", 1)).toBeNull();
    expect(interfaceProblem("a-b", "Shape", 1)).toBe("Interface name is not a valid identifier");
  });

  it("surfaces a stateless blocking error without a confirmation token", async () => {
    const { request, pkg } = makeRequest();
    lspExtractInterface.mockResolvedValueOnce(
      ok({
        problems: [{ severity: "error", message: "`Main` already exists" }],
        edit: null,
        confirmation: null,
      } satisfies ServerRefactored),
    );
    const outcome = await extractInterface(request, "Main", pkg, ["hello()"], false);
    expect(outcome).toEqual({ status: "stay", error: "`Main` already exists" });
    expect(ask).not.toHaveBeenCalled();
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();
  });

  it("confirms stateless warnings returned with an edit before applying", async () => {
    const { request, pkg } = makeRequest();
    const withWarning: ServerRefactored = {
      problems: [{ severity: "warning", message: "Package-private type referenced" }],
      edit: EDIT,
      confirmation: null,
    };

    answer = "cancel";
    lspExtractInterface.mockResolvedValueOnce(ok(withWarning));
    expect(await extractInterface(request, "Main", pkg, ["hello()"], false)).toEqual({ status: "stay" });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(applyWorkspaceEdit).not.toHaveBeenCalled();

    answer = "continue";
    lspExtractInterface.mockResolvedValueOnce(ok(withWarning));
    expect(await extractInterface(request, "Main", pkg, ["hello()"], false)).toEqual({ status: "done" });
    expect(applyWorkspaceEdit).toHaveBeenCalledTimes(1);
    expect(openFile).toHaveBeenCalledWith("/w/src/app/Main.java", { focus: true });
  });

  it("runs the jdtls confirmation-token round-trip and stops on fatal errors", async () => {
    const { request, pkg } = makeRequest();
    lspExtractInterface.mockResolvedValueOnce(
      ok({
        problems: [{ severity: "fatal", message: "Cannot extract" }],
        edit: null,
        confirmation: null,
      } satisfies ServerRefactored),
    );
    expect(await extractInterface(request, "Main", pkg, ["hello()"], false)).toEqual({
      status: "stay",
      error: "Cannot extract",
    });

    lspExtractInterface
      .mockResolvedValueOnce(
        ok({
          problems: [{ severity: "warning", message: "Proceed anyway?" }],
          edit: null,
          confirmation: "tok-1",
        } satisfies ServerRefactored),
      )
      .mockResolvedValueOnce(
        ok({
          problems: [],
          edit: EDIT,
          confirmation: null,
        } satisfies ServerRefactored),
      );
    expect(await extractInterface(request, "Main", pkg, ["hello()"], false)).toEqual({ status: "done" });
    expect(lspExtractInterface).toHaveBeenLastCalledWith(
      expect.any(Number),
      3,
      { line: 1, col: 13 },
      ["hello()"],
      "Main",
      pkg.json,
      "tok-1",
    );
    expect(applyWorkspaceEdit).toHaveBeenCalledTimes(1);
  });
});
