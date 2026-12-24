import type { EditorView } from "@codemirror/view";
import { StateEffect } from "@codemirror/state";
import { expect, it, onTestFinished, vi } from "vitest";
import type { WorkbenchEvent } from "@/bindings";
import { transientChange, transientEditorText } from "@/editor/api";
import { createMemoryBackend } from "@/editor/core/backend";
import { EditorController, useTabs } from "@/editor/core/controller";
import { initialTabsState } from "@/editor/core/model/tabs";
import { useProject } from "@/platform/project";
import { createMemoryPluginsBackend, setPluginsBackend } from "./backend";
import { startRuntimeUi } from "./runtimeUi";

const path = "/work/main.ts";
const source = 'let count = 1; // note\nconst label = "tag";\n';
const code = source.indexOf("count") + 2;
const comment = source.indexOf("\n"); // Inserting before the newline extends the line comment.
const string = source.indexOf("tag") + 2;
const afterQuote = source.indexOf('";') + 1;
const nextTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

type Snapshot = { path: string; context: string; language: string; documentVersion: number; text: string };
async function editorAt(from: number, initial: string) {
  const project = useProject.getState().project;
  useProject.setState({ project: { root: "/work", trusted: true } as NonNullable<typeof project> });
  const mount = document.createElement("div");
  document.body.appendChild(mount);
  let view: EditorView | undefined;
  const batches: (Snapshot | null)[][] = [];
  let hold: Promise<void> | undefined;
  let release: (() => void) | undefined;
  setPluginsBackend({
    ...createMemoryPluginsBackend(),
    eventKinds: async () => ["editor-context-changed"],
    postEvents: async (events: WorkbenchEvent[]) => {
      const batch = events.flatMap((e) =>
        e.kind === "editorContextChanged"
          ? [e.value ? { ...e.value, text: view?.state.doc.toString() ?? "" } : null]
          : [],
      );
      if (batch.length) {
        batches.push(batch);
        await hold;
      }
    },
  });
  const controller = new EditorController(createMemoryBackend({ [path]: source }));
  const stopRuntime = startRuntimeUi();
  onTestFinished(() => {
    release?.();
    stopRuntime();
    controller.stop();
    mount.remove();
    setPluginsBackend(null);
    useTabs.setState(initialTabsState(), true);
    useProject.setState({ project });
  });
  controller.start();
  await controller.openFile(path, { focus: false });
  const slot = controller.activeSlot!;
  await slot.model.loadLanguage();
  view = slot.mount(mount);
  controller.onMounted(slot);
  view.focus();
  view.dispatch({ selection: { anchor: from } });
  // Only setup waits for the initial focus snapshot AND completion of its asynchronous transport.
  await vi.waitFor(() => expect(batches.flat().at(-1)?.context).toBe(initial));
  await nextTurn();
  batches.length = 0;
  return {
    slot,
    view,
    batches,
    blockTransport() {
      hold = new Promise<void>((r) => {
        release = r;
      });
      return () => {
        hold = undefined;
        release?.();
      };
    },
  };
}

it.each([
  { from: code, to: comment, initial: "code", next: "comment" },
  { from: comment, to: code, initial: "comment", next: "code" },
  { from: code, to: string, initial: "code", next: "string" },
  { from: string, to: afterQuote, initial: "string", next: "code" },
])("queues $initial → $next at offset $to before the next text transaction", async ({ from, to, initial, next }) => {
  const { view, slot, batches } = await editorAt(from, initial);
  const version = slot.model.changeCounter;
  // All transactions below run on one stack: no animation frame, timer or intervening microtask.
  // A local edit changes the frontend revision before the backend can acknowledge it.
  view.dispatch({ changes: { from: source.length, insert: " " }, userEvent: "input.type" });
  view.dispatch({ selection: { anchor: from - 1 } }); // move within the same context
  expect(batches).toEqual([]);
  view.dispatch({ selection: { anchor: to } });
  view.dispatch({ ...view.state.replaceSelection("x"), userEvent: "input.type" });

  const beforeTyping = source + " ";
  expect(batches).toEqual([
    [{ context: next, language: "typescript", path, documentVersion: version + 1, text: beforeTyping }],
  ]);
  expect(view.state.doc.toString()).toBe(beforeTyping.slice(0, to) + "x" + beforeTyping.slice(to));
  expect(slot.model.changeCounter).toBe(version + 2);
});

it("reports typing a comment opener at the new text revision before the following character", async () => {
  const { view, batches } = await editorAt(code, "code");
  view.dispatch({ ...view.state.replaceSelection("/*"), userEvent: "input.type" });
  view.dispatch({ ...view.state.replaceSelection("x"), userEvent: "input.type" });
  expect(batches).toEqual([
    [
      {
        path,
        context: "comment",
        language: "typescript",
        documentVersion: 1,
        text: source.slice(0, code) + "/*" + source.slice(code),
      },
    ],
  ]);
  expect(view.state.doc.toString()).toBe(source.slice(0, code) + "/*x" + source.slice(code));
});

it("does not report a transient normal-mode preedit as document syntax, even on a subsequent selection", async () => {
  const { view, slot, batches } = await editorAt(code, "code");
  let transient = false;
  view.dispatch({ effects: StateEffect.appendConfig.of(transientEditorText.of(() => transient)) });
  transient = true;
  view.dispatch({ ...view.state.replaceSelection("/*"), annotations: transientChange.of(true) });
  view.dispatch({ selection: { anchor: code + 3 } });
  expect(slot.model.changeCounter).toBe(0);
  expect(batches).toEqual([]);
  transient = false;
  view.dispatch({ changes: { from: code, to: code + 2 }, annotations: transientChange.of(true) });
  expect(view.state.doc.toString()).toBe(source);
  expect(slot.model.changeCounter).toBe(0);
  view.dispatch({ selection: { anchor: comment } });
  view.dispatch({ ...view.state.replaceSelection("x"), userEvent: "input.type" });
  expect(batches).toEqual([[{ path, context: "comment", language: "typescript", documentVersion: 0, text: source }]]);
  expect(slot.model.changeCounter).toBe(1);
});

it("reports a file language override without a caret move or a text change", async () => {
  const { view, slot, batches } = await editorAt(code, "code");
  const before = view.state.selection.main.head;
  slot.model.setLanguage("python", "Python");
  // Loading a new parser can temporarily yield unknown, but the new language is known immediately.
  expect(batches.flat().at(-1)).toMatchObject({ language: "python", documentVersion: 0 });
  await slot.model.loadLanguage();
  await nextTurn();
  expect(batches.flat().at(-1)).toEqual({
    path,
    context: "code",
    language: "python",
    documentVersion: 0,
    text: source,
  });
  expect(view.state.selection.main.head).toBe(before);
});

it("coalesces rapid transitions behind busy IPC, invalidating the old focus before the newest context", async () => {
  const { view, batches, blockTransport } = await editorAt(code, "code");
  const release = blockTransport();
  view.dispatch({ selection: { anchor: comment } }); // this IPC is now in flight
  for (let i = 0; i < 100; i++) view.dispatch({ selection: { anchor: i % 2 ? string : code } });
  view.contentDOM.blur();
  expect(view.hasFocus).toBe(false);
  view.dispatch({ changes: { from: source.length, insert: " " }, userEvent: "input.type" });
  view.dispatch({ selection: { anchor: afterQuote } });
  view.focus();
  view.dispatch({ selection: { anchor: code } });
  const first = { path, context: "comment", language: "typescript", documentVersion: 0, text: source };
  expect(batches).toEqual([[first]]);
  release();
  await nextTurn();
  expect(batches).toEqual([
    [first],
    [null, { path, context: "code", language: "typescript", documentVersion: 1, text: source + " " }],
  ]);
});
