import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAction, getAction } from "@/platform/actions";
import { resolveActionId } from "@/features/vim/rc";
import { _setFocusedCellEditor } from "@/editor/api";
import type { EditorView } from "@codemirror/view";
import { useContextKeys } from "@/platform/context";
import { provideNotificationService } from "@/workbench/contributions";
import { registerEditorActions } from "./actions";
import { editorController, useTabs } from "./controller";
import { setLineSeparators } from "./fileAttributes";
import { initialTabsState } from "./model/tabs";

const ctrl = editorController();
let dispose: () => void;
beforeAll(() => {
  dispose = registerEditorActions();
  ctrl.start();
});
afterAll(() => {
  ctrl.stop();
  dispose();
});
const notify = vi.fn();
beforeEach(() => {
  provideNotificationService({ notify });
  useContextKeys.setState({ textEditorActive: true }, true);
});
afterEach(async () => {
  notify.mockClear();
  useContextKeys.setState({}, true);
  vi.restoreAllMocks();
  _setFocusedCellEditor(null);
  await ctrl.closeEverything();
  useTabs.setState(initialTabsState(), true);
});

async function open(path: string) {
  await ctrl.openFile(path);
  const model = ctrl.manager.get(path)!;
  model.setMeta({ dirty: false });
  // No view is mounted here: say a text editor is active, as the mounted tab would.
  useContextKeys.setState({ textEditorActive: true });
  return model;
}

describe("File › File Properties › Line Separators", () => {
  it("are IDEA's ConvertTo…LineSeparators actions", () => {
    expect(getAction("file.lineSeparators.crLf")).toMatchObject({ title: "CRLF - Windows (\\r\\n)", category: "File" });
    expect(getAction("file.lineSeparators.lf")).toMatchObject({ title: "LF - Unix and macOS (\\n)", category: "File" });
    expect(getAction("file.lineSeparators.cr")).toMatchObject({ title: "CR - Classic Mac OS (\\r)", category: "File" });
    expect(resolveActionId("ConvertToWindowsLineSeparators")).toBe("file.lineSeparators.crLf");
    expect(resolveActionId("ConvertToUnixLineSeparators")).toBe("file.lineSeparators.lf");
    expect(resolveActionId("ConvertToMacLineSeparators")).toBe("file.lineSeparators.cr");
  });

  it("converts the active file and marks it modified, then back", async () => {
    const model = await open("/Order.ts");
    const setLineEnding = vi.spyOn(ctrl.manager.backend, "setLineEnding");
    expect(model.getMeta().lineEnding).toBe("lf");

    expect(await executeAction("file.lineSeparators.crLf")).toBe(true);
    await vi.waitFor(() => expect(model.getMeta()).toMatchObject({ lineEnding: "crLf", dirty: true }));
    expect(setLineEnding).toHaveBeenLastCalledWith(model.doc, "crLf");

    expect(await executeAction("file.lineSeparators.cr")).toBe(true);
    await vi.waitFor(() => expect(model.getMeta().lineEnding).toBe("cr"));
    expect(await executeAction("file.lineSeparators.lf")).toBe(true);
    await vi.waitFor(() => expect(model.getMeta().lineEnding).toBe("lf"));
    expect(setLineEnding).toHaveBeenCalledTimes(3);
  });

  it("leaves a file that already has the separator unmodified", async () => {
    const model = await open("/Order.ts");
    const setLineEnding = vi.spyOn(ctrl.manager.backend, "setLineEnding");
    expect(await executeAction("file.lineSeparators.lf")).toBe(true);
    expect(setLineEnding).not.toHaveBeenCalled();
    expect(model.getMeta()).toMatchObject({ lineEnding: "lf", dirty: false });
  });

  it("is disabled for a read-only file", async () => {
    const model = await open("/Order.ts");
    model.setReadOnly(true);
    const setLineEnding = vi.spyOn(ctrl.manager.backend, "setLineEnding");
    expect(await executeAction("file.lineSeparators.crLf")).toBe(false);
    expect(setLineEnding).not.toHaveBeenCalled();
    expect(model.getMeta().lineEnding).toBe("lf");
  });

  it("leaves the last text tab alone while a notebook cell has focus", async () => {
    const model = await open("/Order.ts");
    const setLineEnding = vi.spyOn(ctrl.manager.backend, "setLineEnding");
    _setFocusedCellEditor({} as EditorView);
    await executeAction("file.lineSeparators.crLf");
    expect(setLineEnding).not.toHaveBeenCalled();
    expect(model.getMeta().lineEnding).toBe("lf");
  });

  it("is disabled with no file open", async () => {
    expect(await executeAction("file.lineSeparators.crLf")).toBe(false);
  });

  it("reports a failed conversion and keeps the old separator", async () => {
    const model = await open("/Order.ts");
    vi.spyOn(ctrl.manager.backend, "setLineEnding").mockRejectedValue(new Error("document closed"));
    await setLineSeparators(model, "crLf");
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Cannot change line separators", body: "document closed" }),
    );
    expect(model.getMeta()).toMatchObject({ lineEnding: "lf", dirty: false });
  });
});
