import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useEditorRegistry } from "@/editor/api";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { menuGroupItems, provideEditorService, provideToolWindowService } from "@/workbench/contributions";
import { activate } from "./index";
import { executeFile } from "./store";

const store = vi.hoisted(() => ({
  execute: vi.fn(),
  executeFile: vi.fn(),
  clearOutput: vi.fn(),
  installConsole: () => () => {},
  toggleShowVariables: vi.fn(),
  useShowVariables: { getState: () => true },
}));
vi.mock("./store", () => store);

const show = vi.fn();
provideToolWindowService({ show } as never);
const saveAll = vi.fn(async () => expect(store.executeFile).not.toHaveBeenCalled());
provideEditorService({ saveAll } as never);

const editor = (path: string, language = "python", virtual = false) => ({ ctx: { path, language, virtual } }) as never;

let dispose: (() => void) | undefined;
beforeAll(() => {
  dispose = activate();
});
afterAll(() => {
  dispose?.();
  clearContext("editorLangId");
  useEditorRegistry.setState({ active: null });
});
beforeEach(() => {
  show.mockClear();
  store.executeFile.mockClear();
  useEditorRegistry.setState({ active: null });
  clearContext("editorLangId");
});
afterEach(() => {
  clearContext("editorLangId");
  useEditorRegistry.setState({ active: null });
});

describe("Run File in Python Console", () => {
  it("is a Tools action for Python editors", () => {
    expect(getAction("python.console.runFile")).toMatchObject({
      title: "Run File in Python Console",
      category: "Tools",
      when: "editorLangId == python",
      keyWhen: "editorTextFocus",
    });
    const action = getAction("python.console.runFile")!;
    expect(isActionEnabled(action, { editorLangId: "python" })).toBe(true);
    expect(isActionEnabled(action, { editorLangId: "typescript" })).toBe(false);
  });

  it("saves, shows the console and runs the active Python file", async () => {
    setContext("editorLangId", "python");
    useEditorRegistry.setState({ active: editor("/p/app.py") });
    await executeAction("python.console.runFile");
    expect(saveAll).toHaveBeenCalledOnce();
    expect(show).toHaveBeenCalledWith("pythonConsole", false);
    expect(executeFile).toHaveBeenCalledWith("/p/app.py");
  });

  it("does nothing without an active Python file", async () => {
    setContext("editorLangId", "python");
    await executeAction("python.console.runFile");
    useEditorRegistry.setState({ active: editor("/p/lib.pyi", "python", true) });
    await executeAction("python.console.runFile");
    useEditorRegistry.setState({ active: editor("/p/notes.txt", "plaintext") });
    await executeAction("python.console.runFile");
    expect(show).not.toHaveBeenCalled();
    expect(executeFile).not.toHaveBeenCalled();
  });

  it("is in the Python editor menu beside Execute Selection", () => {
    const actions = () =>
      menuGroupItems("editor", { paths: ["/p/app.py"] })
        .flatMap((item) => ("action" in item ? [item.action] : []))
        .filter((action) => action.startsWith("python.console."));
    setContext("editorLangId", "python");
    expect(actions()).toEqual(["python.console.executeSelection", "python.console.runFile"]);
    setContext("editorLangId", "typescript");
    expect(actions()).toEqual([]);
  });
});
