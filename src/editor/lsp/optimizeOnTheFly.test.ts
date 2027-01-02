import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import type { TransactionSpec } from "@codemirror/state";

const mocks = vi.hoisted(() => ({ codeActions: vi.fn(async () => []) }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<object>()),
  commands: { lspCodeActions: mocks.codeActions },
}));
vi.mock("@/platform/editorSettings", async (original) => ({
  ...(await original<object>()),
  editorPrefs: () => ({ autoImport: { addUnambiguous: false, optimizeOnTheFly: true } }),
}));
vi.mock("./lsp", async (original) => ({
  ...(await original<object>()),
  docOf: () => ({ doc: 1, path: "/p/Sample.java", readOnly: false }),
  lspRequest: (request: () => unknown) => request(),
}));
vi.mock("./diagnostics", async (original) => ({
  ...(await original<object>()),
  diagnosticsFor: () => [],
  subscribeDiagnostics: () => () => {},
}));

import { mirroredChange, remoteChange, restoredChange } from "@/editor/api";
import { autoImportExtension } from "./autoImport";

let view: EditorView;

beforeEach(() => {
  vi.useFakeTimers();
  mocks.codeActions.mockClear();
  view = new EditorView({
    doc: "import b.B;\nimport a.A;\n",
    extensions: autoImportExtension(),
    parent: document.body,
  });
  vi.spyOn(view, "hasFocus", "get").mockReturnValue(true);
});

afterEach(() => {
  view.destroy();
  vi.useRealTimers();
});

const change = (spec: TransactionSpec) => view.dispatch({ changes: { from: 0, insert: " " }, ...spec });
const idle = () => vi.advanceTimersByTimeAsync(2000);

it.each<[string, TransactionSpec]>([
  ["a reload from disk", { annotations: [remoteChange.of(true), restoredChange.of(true)] }],
  ["a rollback in another view", { annotations: [mirroredChange.of(true), restoredChange.of(true)] }],
  ["a gutter rollback", { userEvent: "input.rollback" }],
  ["a diff's revert arrow", { userEvent: "revert" }],
  ["undo", { userEvent: "undo" }],
])("leaves the imports alone after %s, until the next edit", async (_name, restore) => {
  change({ userEvent: "input.type" });
  change(restore);
  await idle();
  expect(mocks.codeActions).not.toHaveBeenCalled();

  change({ userEvent: "input.type" });
  await idle();
  expect(mocks.codeActions).toHaveBeenCalledOnce();
});

it("still optimizes after an import the backend added", async () => {
  change({ userEvent: "input.type" });
  change({ annotations: [remoteChange.of(true), restoredChange.of(false)] });
  await idle();
  expect(mocks.codeActions).toHaveBeenCalledOnce();
});
