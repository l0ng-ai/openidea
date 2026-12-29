import { EditorView } from "@codemirror/view";
import { afterEach, expect, it, vi } from "vitest";
import {
  editorContributions,
  registerNavigationProvider,
  registerEditorContribution,
  useEditorRegistry,
  type EditorDocContext,
} from "@/editor/api";
import { activateForLanguages } from "./languageActivation";
import { contributedNavigation } from "./navigationProviders";
import { editorSupportReady } from "./pendingSupport";

const ctx = (language: string): EditorDocContext => ({
  doc: 1,
  path: `/p/a.${language}`,
  language,
  uiMode: null,
  readOnly: false,
});
const open = (language: string) => editorContributions().forEach((c) => c.extensions(ctx(language)));
const ids = () => editorContributions().map((c) => c.id);
let cleanup = () => {};
afterEach(() => cleanup());

it("activates once, with the first editor of a served language", async () => {
  const activate = vi.fn();
  const load = vi.fn(async () => ({ activate }));
  cleanup = activateForLanguages("test", ["python"], load);
  open("rust");
  expect(load).not.toHaveBeenCalled();
  open("python");
  open("python");
  await vi.waitFor(() => expect(activate).toHaveBeenCalledOnce());
  expect(load).toHaveBeenCalledOnce();
  expect(ids()).not.toContain("test.activation");
});

it("undoes what was activated, and activates nothing once disposed", async () => {
  const undo = vi.fn();
  const first = activateForLanguages("test", ["python"], async () => ({ activate: () => undo }));
  open("python");
  await vi.waitFor(() => expect(ids()).not.toContain("test.activation"));
  first();
  expect(undo).toHaveBeenCalledOnce();

  const activate = vi.fn();
  const second = activateForLanguages("test", ["python"], async () => ({ activate }));
  open("python");
  second();
  await new Promise((r) => setTimeout(r));
  expect(activate).not.toHaveBeenCalled();
});

it("tries again with the next editor after a failed load", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const activate = vi.fn();
  const load = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ activate });
  cleanup = activateForLanguages("test", ["python"], load);
  open("python");
  await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
  open("python");
  await vi.waitFor(() => expect(activate).toHaveBeenCalledOnce());
  vi.restoreAllMocks();
});

it("reconfigures the open editors once for everything a part registers", async () => {
  const activate = () => {
    registerEditorContribution({ id: "test.a", extensions: () => [] });
    registerEditorContribution({ id: "test.b", extensions: () => [] });
  };
  cleanup = activateForLanguages("test", ["python"], async () => ({ activate }));
  const changed = vi.fn();
  const stop = useEditorRegistry.subscribe(changed);
  open("python");
  await vi.waitFor(() => expect(ids()).toEqual(expect.arrayContaining(["test.a", "test.b"])));
  stop();
  expect(changed).toHaveBeenCalledOnce();
});

it("lets a lookup wait for what an editor that just opened asked for", async () => {
  let finish: ((part: { activate: () => () => void }) => void) | undefined;
  cleanup = activateForLanguages("test", ["python"], () => new Promise((resolve) => (finish = resolve)));
  open("python");
  const view = new EditorView({ doc: "name" });
  const target = { path: "/p/b.py", range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } } };
  const found = contributedNavigation(view, 1);
  await vi.waitFor(() => expect(finish).toBeDefined());
  finish!({
    activate: () => registerNavigationProvider(async () => ({ from: 0, to: 4, targets: [target] })),
  });
  expect((await found)?.targets).toEqual([target]);
  view.destroy();
});

it("reports a part that fails to activate and keeps nobody waiting", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanup = activateForLanguages("test", ["python"], async () => ({
    activate: () => {
      throw new Error("broken");
    },
  }));
  open("python");
  await editorSupportReady();
  expect(error).toHaveBeenCalledWith("could not activate test", expect.any(Error));
  error.mockRestore();
});
