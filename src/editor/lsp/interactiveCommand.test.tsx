import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CodeAction, CommandForm } from "@/bindings";

const { resolve, resolveEnum, resolveAction, execute, cancel, openFile, choose } = vi.hoisted(() => ({
  resolve: vi.fn(),
  resolveEnum: vi.fn(),
  resolveAction: vi.fn(),
  execute: vi.fn(),
  cancel: vi.fn(async () => {}),
  openFile: vi.fn(async () => {}),
  choose: vi.fn(async (): Promise<string | null> => null),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      lspResolveCommand: resolve,
      lspResolveEnum: resolveEnum,
      lspResolveCodeAction: resolveAction,
      lspExecuteCodeAction: execute,
      cancelRequest: cancel,
    },
  };
});
vi.mock("@/platform/choosePath", async (orig) => ({
  ...(await orig<typeof import("@/platform/choosePath")>()),
  choosePath: choose,
}));
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openFile }),
}));
import { runInteractiveCodeAction } from "./interactiveCommand";
import { InputDialogsHost } from "@/workbench/inputDialogs";

const action: CodeAction = {
  title: "Add methods to T to implement an interface...",
  kind: "refactor.rewrite.implementInterface",
  server: 1,
  isPreferred: false,
  disabledReason: null,
  edit: null,
  data: null,
  command: { title: "Implement", command: "gopls.implement_interface", arguments: [] },
};
const form = (error: string | null = null): CommandForm => ({
  command: action.command!,
  formAnswers: [],
  formFields: [
    {
      id: "interface",
      description: "Enter interface name",
      required: true,
      type: { kind: "string" },
      default: null,
      error,
    },
  ],
});
const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const submit = async (value: string) => {
  fireEvent.change(screen.getByRole("textbox"), { target: { value } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "OK" })));
};
function press(target: Element, key: string, code: string) {
  fireEvent.keyDown(target, { key, code });
}
const pickFirst = async () => {
  const field = screen.getByRole("textbox");
  await act(async () => press(field, "Enter", "Enter"));
};

beforeEach(() => {
  vi.clearAllMocks();
  resolve.mockResolvedValue(ok(form()));
  execute.mockResolvedValue(ok([]));
  render(<InputDialogsHost />);
});
afterEach(cleanup);

describe("interactive code actions", () => {
  it("waits for a lazy plugin action to finish prompting before applying its resolved edit", async () => {
    let finish!: (value: ReturnType<typeof ok<CodeAction>>) => void;
    resolveAction.mockImplementationOnce(
      () =>
        new Promise((r) => {
          finish = r;
        }),
    );
    const lazy: CodeAction = { ...action, server: 0, command: null, data: "input" };
    const result = runInteractiveCodeAction(7, lazy);
    await waitFor(() => expect(resolveAction).toHaveBeenCalledWith(7, lazy));
    expect(execute).not.toHaveBeenCalled();
    const full: CodeAction = { ...lazy, edit: { files: [] } };
    await act(async () => finish(ok(full)));
    expect(await result).toBe(true);
    expect(execute.mock.calls[0]!.slice(1)).toEqual([7, full, []]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("does not execute an action whose plugin prompt was dismissed", async () => {
    resolveAction.mockResolvedValueOnce({ status: "error", error: { kind: "cancelled", message: "cancelled" } });
    await expect(runInteractiveCodeAction(7, { ...action, server: 0, command: null })).rejects.toMatchObject({
      kind: "cancelled",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps server errors in the prompt, retries, and executes only validated answers", async () => {
    resolve
      .mockResolvedValueOnce(ok(form()))
      .mockResolvedValueOnce(ok(form("Unknown interface")))
      .mockResolvedValueOnce(ok({ ...form(), formFields: [], formAnswers: [{ id: "interface", value: "pkg.I" }] }));
    const result = runInteractiveCodeAction(7, action);
    await screen.findByRole("textbox", { name: "Enter interface name" });
    const dialog = screen.getByRole("dialog");
    await submit("bad");
    expect(screen.getByText("Unknown interface")).toBeTruthy();
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(execute).not.toHaveBeenCalled();
    await submit("pkg.I");
    expect(await result).toBe(true);
    expect(resolve.mock.calls[1]!.slice(1)).toEqual([7, 1, action.command, [{ id: "interface", value: "bad" }]]);
    expect(execute.mock.calls[0]!.slice(1)).toEqual([7, action, [{ id: "interface", value: "pkg.I" }]]);
  });

  it("Cancel executes nothing", async () => {
    const result = runInteractiveCodeAction(7, action);
    await screen.findByRole("textbox");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(await result).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it("cancels pending validation and ignores its late response", async () => {
    let finish!: (v: ReturnType<typeof ok<CommandForm>>) => void;
    resolve.mockResolvedValueOnce(ok(form())).mockImplementationOnce(
      () =>
        new Promise((r) => {
          finish = r;
        }),
    );
    const result = runInteractiveCodeAction(7, action);
    await screen.findByRole("textbox");
    await submit("pkg.I");
    expect(screen.getByRole("button", { name: "OK" }).hasAttribute("disabled")).toBe(true);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(await result).toBe(false);
    expect(cancel).toHaveBeenCalledWith(resolve.mock.calls[1]![0]);
    await act(async () => finish(ok({ ...form(), formFields: [] })));
    expect(execute).not.toHaveBeenCalled();
  });

  it("opens the created test returned by the applied edit", async () => {
    resolve.mockResolvedValue(ok(null));
    execute.mockResolvedValue(ok(["/p/probe_test.go"]));
    expect(await runInteractiveCodeAction(7, { ...action, kind: "source.addTest" })).toBe(true);
    expect(openFile).toHaveBeenCalledWith("/p/probe_test.go");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("resolves a lazy action's edit even when it carries a follow-up command", async () => {
    // vtsls' Extract to constant: no edit, resolve data, and a command its client runs after the edit.
    const followUp = { title: "", command: "_typescript.didApplyRefactoring", arguments: [] };
    const lazy: CodeAction = { ...action, command: followUp, data: '{"cacheId":1}' };
    const full: CodeAction = { ...lazy, edit: { files: [] } };
    resolveAction.mockResolvedValueOnce(ok(full));
    resolve.mockResolvedValue(ok(null));
    expect(await runInteractiveCodeAction(7, lazy)).toBe(true);
    expect(resolveAction).toHaveBeenCalledWith(7, lazy);
    expect(execute.mock.calls[0]!.slice(1)).toEqual([7, full, []]);
  });

  it("executes other servers without a prompt or form answers", async () => {
    resolve.mockResolvedValue(ok(null));
    expect(await runInteractiveCodeAction(7, action)).toBe(true);
    expect(execute.mock.calls[0]!.slice(1)).toEqual([7, action, []]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("answers an enum field with the picked entry's value", async () => {
    // gopls' modify_tags asks the naming convention as an enum of fixed entries.
    const field = {
      id: "transform",
      description: "Naming convention",
      required: true,
      type: {
        kind: "enum" as const,
        entries: [
          { value: "snakecase", description: "snake_case" },
          { value: "camelcase", description: "camelCase" },
        ],
      },
      default: null,
      error: null,
    };
    const asked: CommandForm = { command: action.command!, formAnswers: [], formFields: [field] };
    const answer = { id: "transform", value: "snakecase" };
    resolve
      .mockResolvedValueOnce(ok(asked))
      .mockResolvedValueOnce(ok({ ...asked, formFields: [], formAnswers: [answer] }));
    const result = runInteractiveCodeAction(7, action);
    await screen.findByRole("listbox");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["snake_case", "camelCase"]);
    await pickFirst();
    expect(await result).toBe(true);
    expect(resolve.mock.calls[1]!.slice(1)).toEqual([7, 1, action.command, [answer]]);
    expect(execute.mock.calls[0]!.slice(1)).toEqual([7, action, [answer]]);
  });

  it("answers a lazyEnum field with entries the server lists for the query", async () => {
    // implement_interface searches interfaces through interactive/listEnum as the user types.
    const field = {
      id: "interface",
      description: "Interface to implement",
      required: true,
      type: { kind: "lazyEnum" as const, source: "workspaceSymbol", config: '{"kinds":[11]}' },
      default: null,
      error: null,
    };
    const asked: CommandForm = { command: action.command!, formAnswers: [], formFields: [field] };
    const answer = { id: "interface", value: "io.Reader" };
    resolve
      .mockResolvedValueOnce(ok(asked))
      .mockResolvedValueOnce(ok({ ...asked, formFields: [], formAnswers: [answer] }));
    resolveEnum.mockImplementation(async (_id, _doc, _server, q: { query: string }) =>
      ok(q.query ? [{ value: "io.Reader", description: "interface io.Reader" }] : []),
    );
    const result = runInteractiveCodeAction(7, action);
    const filter = await screen.findByRole("textbox");
    fireEvent.change(filter, { target: { value: "read" } });
    await waitFor(() => expect(screen.getByText("interface io.Reader")).toBeTruthy());
    expect(resolveEnum).toHaveBeenCalledWith(expect.any(Number), 7, 1, {
      source: "workspaceSymbol",
      config: '{"kinds":[11]}',
      query: "read",
    });
    await act(async () => press(filter, "Enter", "Enter"));
    expect(await result).toBe(true);
    expect(execute.mock.calls[0]!.slice(1)).toEqual([7, action, [answer]]);
  });

  it("answers a file field with the picked path as a document URI", async () => {
    // moveDeclaration asks where the declarations move to as a file URI.
    choose.mockResolvedValue("C:\\proj\\other file.go");
    const field = {
      id: "destination",
      description: "Destination file",
      required: true,
      type: { kind: "file" as const, existence: 3, type: 1, filters: ["go"] },
      default: null,
      error: null,
    };
    const asked: CommandForm = { command: action.command!, formAnswers: [], formFields: [field] };
    const answer = { id: "destination", value: "file:///C:/proj/other%20file.go" };
    resolve
      .mockResolvedValueOnce(ok(asked))
      .mockResolvedValueOnce(ok({ ...asked, formFields: [], formAnswers: [answer] }));
    expect(await runInteractiveCodeAction(7, action)).toBe(true);
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({ directory: false }));
    expect(resolve.mock.calls[1]!.slice(1)).toEqual([7, 1, action.command, [answer]]);
    expect(execute.mock.calls[0]!.slice(1)).toEqual([7, action, [answer]]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("corrects a rejected file answer as text the user can edit", async () => {
    choose.mockResolvedValue("/proj/other.go");
    const fileField = {
      id: "destination",
      description: "Destination file",
      required: true,
      type: { kind: "file" as const, existence: 3, type: 1, filters: [] },
      default: null,
      error: null,
    };
    const asked: CommandForm = { command: action.command!, formAnswers: [], formFields: [fileField] };
    const rejected: CommandForm = {
      command: action.command!,
      formAnswers: [],
      formFields: [{ ...fileField, error: "file exists" }],
    };
    const answer = { id: "destination", value: "file:///proj/new.go" };
    resolve
      .mockResolvedValueOnce(ok(asked))
      .mockResolvedValueOnce(ok(rejected))
      .mockResolvedValueOnce(ok({ ...asked, formFields: [], formAnswers: [answer] }));
    const result = runInteractiveCodeAction(7, action);
    // The picker cannot show the server's error: the correction round asks it as text, pre-filled
    // with the rejected answer.
    const input = (await screen.findByRole("textbox")) as HTMLInputElement;
    expect(input.value).toBe("file:///proj/other.go");
    expect(screen.getByText("file exists")).toBeTruthy();
    fireEvent.change(input, { target: { value: "file:///proj/new.go" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "OK" })));
    expect(await result).toBe(true);
    expect(execute.mock.calls[0]!.slice(1)).toEqual([7, action, [answer]]);
  });

  it("Cancel on a picker field executes nothing", async () => {
    const field = {
      id: "transform",
      description: "Naming convention",
      required: true,
      type: { kind: "enum" as const, entries: [{ value: "snakecase", description: "snake_case" }] },
      default: null,
      error: null,
    };
    resolve.mockResolvedValueOnce(ok({ command: action.command!, formAnswers: [], formFields: [field] }));
    const result = runInteractiveCodeAction(7, action);
    await screen.findByRole("listbox");
    await act(async () => press(screen.getByRole("dialog"), "Escape", "Escape"));
    expect(await result).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });
});
