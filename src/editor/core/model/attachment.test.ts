import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { history, undo, undoDepth } from "@codemirror/commands";
import { editorsFor, restoredChange } from "@/editor/api";
import type { Settings } from "@/bindings";
import { createMemoryBackend } from "../backend";
import { _resetLanguages } from "../cm/languages";
import { attachDocument } from "./attachment";
import { DocumentManager, useDocMeta, useOutline } from "./document";
import { EditorSlot, type SlotHost } from "./slot";

const host: SlotHost = {
  onFocus: () => {},
  onBlur: () => {},
  onSelection: () => {},
  onUserEdit: () => {},
  onContextMenu: () => {},
};

async function settle() {
  // oxlint-disable-next-line no-await-in-loop -- each tick flushes work scheduled during the previous tick
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
}

function setup(files: Record<string, string>, settings: Settings = {}) {
  _resetLanguages();
  const backend = createMemoryBackend(files);
  const scheduled: Array<() => void> = [];
  const manager = new DocumentManager(backend, { settings: () => settings, notify: vi.fn() }, (fn) =>
    scheduled.push(fn),
  );
  manager.start();
  const frame = async () => {
    scheduled.splice(0).forEach((f) => f());
    await settle();
  };
  return { backend, manager, frame };
}

afterEach(() => useDocMeta.setState({}, true));

describe("attached document views (editable diff side)", () => {
  it("edits and saves through an attachment before it mounts a view", async () => {
    const { backend, manager } = setup({ "/p/a.txt": "one\ntwo\n" });
    const att = await attachDocument(manager, "/p/a.txt");
    const observer = await attachDocument(manager, "/p/a.txt");
    const view = new EditorView({ doc: observer.text(), extensions: [observer.extension] });
    try {
      att.edit({ from: 4, to: 7, insert: "three" }, "revert");
      expect(att.text()).toBe("one\nthree\n");
      expect(view.state.doc.toString()).toBe("one\nthree\n");
      await att.save({ exact: true });
      expect(backend.docs.get(att.doc)?.saved).toBe("one\nthree\n");
    } finally {
      view.destroy();
      observer.release();
      att.release();
      manager.stop();
    }
  });

  it("marks another view's rollback and a reload from disk as restored text, not edits", async () => {
    const { backend, manager } = setup({ "/p/a.txt": "one\n" });
    const att = await attachDocument(manager, "/p/a.txt");
    const observer = await attachDocument(manager, "/p/a.txt");
    const restored: boolean[] = [];
    const listener = EditorView.updateListener.of((u) => {
      for (const tr of u.transactions) if (tr.docChanged) restored.push(!!tr.annotation(restoredChange));
    });
    const view = new EditorView({ doc: observer.text(), extensions: [observer.extension, listener] });
    try {
      backend.patch(att.doc, [{ from: 0, to: 0, insert: "reloaded " }]);
      att.edit({ from: 0, to: 0, insert: "typed " }, "input.type");
      // Unsaved changes are never reloaded: this one is an edit made by the backend.
      backend.patch(att.doc, [{ from: 0, to: 0, insert: "tool " }]);
      await settle();
      att.edit({ from: 0, to: 5 }, "revert");
      expect(restored).toEqual([true, false, false, true]);
    } finally {
      view.destroy();
      observer.release();
      att.release();
      manager.stop();
    }
  });

  it.each([
    { autoSave: true, tabOpen: false, ensureFinalNewline: false },
    { autoSave: false, tabOpen: false, ensureFinalNewline: false },
    { autoSave: true, tabOpen: true, ensureFinalNewline: false },
    { autoSave: true, tabOpen: true, ensureFinalNewline: true },
  ])(
    "saves reverted diff edits on blur respecting $autoSave / $tabOpen / $ensureFinalNewline",
    async ({ autoSave, tabOpen, ensureFinalNewline }) => {
      const { backend, manager, frame } = setup(
        { "/p/a.txt": "original\n" },
        { files: { autoSave, ensureFinalNewline } },
      );
      const att = await attachDocument(manager, "/p/a.txt");
      const tab = tabOpen ? new EditorSlot(manager.get("/p/a.txt")!, "t1", host) : null;
      const parent = document.createElement("div");
      const elsewhere = document.createElement("button");
      document.body.append(parent, elsewhere);
      const view = new EditorView({ parent, doc: att.text(), extensions: [att.extension] });
      try {
        view.focus();
        view.dispatch({ changes: { from: 8, to: 9 }, userEvent: "delete.backward" });
        elsewhere.focus();
        await frame();
        expect(backend.docs.get(att.doc)?.saved).toBe(autoSave && !ensureFinalNewline ? "original" : "original\n");
        expect(att.dirty()).toBe(!autoSave);
        if (!autoSave) {
          await att.save();
          expect(backend.docs.get(att.doc)?.saved).toBe("original");
        }
      } finally {
        view.destroy();
        att.release();
        tab?.dispose();
        manager.stop();
        parent.remove();
        elsewhere.remove();
      }
    },
  );

  it("cancels popup-delayed autosave when an attached view is destroyed", async () => {
    const { backend, manager, frame } = setup({ "/p/a.txt": "original\n" });
    const att = await attachDocument(manager, "/p/a.txt");
    const parent = document.createElement("div");
    const popup = document.createElement("button");
    popup.setAttribute("data-popup", "");
    const elsewhere = document.createElement("button");
    document.body.append(parent, popup, elsewhere);
    const view = new EditorView({ parent, doc: att.text(), extensions: [att.extension] });
    try {
      view.focus();
      view.dispatch({ changes: { from: 8, to: 9 } });
      popup.focus();
      await frame();
      view.destroy();
      elsewhere.focus();
      await frame();
      expect(backend.docs.get(att.doc)?.saved).toBe("original\n");
    } finally {
      view.destroy();
      att.release();
      manager.stop();
      parent.remove();
      popup.remove();
      elsewhere.remove();
    }
  });

  it("waits until focus leaves an editor popup before autosaving a diff", async () => {
    const { backend, manager, frame } = setup({ "/p/a.txt": "original\n" });
    const att = await attachDocument(manager, "/p/a.txt");
    const parent = document.createElement("div");
    const popup = document.createElement("div");
    popup.setAttribute("data-popup", "");
    const item = document.createElement("button");
    popup.append(item);
    const elsewhere = document.createElement("button");
    document.body.append(parent, popup, elsewhere);
    const view = new EditorView({ parent, doc: att.text(), extensions: [att.extension] });
    try {
      view.focus();
      view.dispatch({ changes: { from: 8, to: 9 } });
      item.focus();
      await frame();
      expect(backend.docs.get(att.doc)?.saved).toBe("original\n");
      view.focus();
      await frame();
      expect(att.dirty()).toBe(true);
      item.focus();
      await frame();
      elsewhere.focus();
      await frame();
      expect(backend.docs.get(att.doc)?.saved).toBe("original");
      expect(att.dirty()).toBe(false);
    } finally {
      view.destroy();
      att.release();
      manager.stop();
      parent.remove();
      popup.remove();
      elsewhere.remove();
    }
  });

  it("does not save another view's edits when leaving a read-only preview", async () => {
    const { backend, manager, frame } = setup({ "/p/a.txt": "original\n" });
    const model = await manager.acquire("/p/a.txt");
    const tab = new EditorSlot(model, "t1", host);
    const att = await attachDocument(manager, "/p/a.txt");
    const parent = document.createElement("div");
    const elsewhere = document.createElement("button");
    document.body.append(parent, elsewhere);
    const view = new EditorView({
      parent,
      doc: att.text(),
      extensions: [att.extension, EditorState.readOnly.of(true)],
    });
    try {
      tab.dispatchLocal({ changes: { from: 8, to: 9 } });
      view.focus();
      elsewhere.focus();
      await frame();
      expect(backend.docs.get(att.doc)?.saved).toBe("original\n");
      expect(att.dirty()).toBe(true);
    } finally {
      view.destroy();
      att.release();
      tab.dispose();
      manager.stop();
      parent.remove();
      elsewhere.remove();
    }
  });

  it("can save a confirmed merge result without trimming or adding a final newline", async () => {
    const { backend, manager } = setup({ "/p/merge.txt": "old\n" });
    const att = await attachDocument(manager, "/p/merge.txt");
    const view = new EditorView({ doc: att.text(), extensions: [att.extension] });
    const model = manager.get("/p/merge.txt")!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "标题😀  \nexact result  " } });
    await att.save({ exact: true });
    expect(view.state.doc.toString()).toBe("标题😀  \nexact result  ");
    expect(backend.docs.get(model.doc)?.text).toBe("标题😀  \nexact result  ");
    expect(useDocMeta.getState()["/p/merge.txt"]?.dirty).toBe(false);
    view.destroy();
    att.release();
  });

  it("shares the document with editor tabs both ways and syncs to the backend", async () => {
    const { backend, manager, frame } = setup({ "/p/a.txt": "one\ntwo\n" });
    const model = await manager.acquire("/p/a.txt");
    const tab = new EditorSlot(model, "t1", host);
    const att = await attachDocument(manager, "/p/a.txt");
    expect(att.readOnly).toBe(false);
    const view = new EditorView({ doc: att.text(), extensions: [att.extension, history()] });
    expect(editorsFor("/p/a.txt").some((h) => h.view === view)).toBe(true);

    // Typing in the diff reaches the tab and the backend.
    view.dispatch({ changes: { from: 0, insert: ">" }, userEvent: "input.type" });
    expect(tab.currentState().doc.toString()).toBe(">one\ntwo\n");
    await frame();
    expect(backend.docs.get(model.doc)?.text).toBe(">one\ntwo\n");
    expect(useDocMeta.getState()["/p/a.txt"]?.dirty).toBe(true);

    // Typing in the tab is mirrored into the diff, without entering its undo history.
    tab.dispatchLocal({ changes: { from: 4, insert: "!" } });
    expect(view.state.doc.toString()).toBe(">one!\ntwo\n");
    undo(view);
    expect(view.state.doc.toString()).toBe("one!\ntwo\n");
    expect(tab.currentState().doc.toString()).toBe("one!\ntwo\n");

    // Save goes through the document (Save All saves it too).
    await att.save();
    expect(useDocMeta.getState()["/p/a.txt"]?.dirty).toBe(false);
    view.destroy();
    att.release();
    tab.dispose();
  });

  it("routes Cyrillic Undo and Redo in a shared editor to the file tab's history", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
    const { manager } = setup({ "/p/a.txt": "one" });
    const model = await manager.acquire("/p/a.txt");
    const tab = new EditorSlot(model, "t1", host);
    const att = await attachDocument(manager, "/p/a.txt", { sharedHistory: true });
    const view = new EditorView({ doc: att.text(), extensions: att.extension, parent: document.body });
    try {
      tab.dispatchLocal({ changes: { from: 3, insert: "!" }, userEvent: "input.type" });
      view.focus();
      const press = (shiftKey: boolean) =>
        view.contentDOM.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: shiftKey ? "Я" : "я",
            code: "KeyZ",
            ctrlKey: true,
            shiftKey,
            bubbles: true,
            cancelable: true,
          }),
        );
      expect(press(false)).toBe(false);
      expect(tab.currentState().doc.toString()).toBe("one");
      expect(view.state.doc.toString()).toBe("one");
      expect(press(true)).toBe(false);
      expect(tab.currentState().doc.toString()).toBe("one!");
      expect(view.state.doc.toString()).toBe("one!");
    } finally {
      view.destroy();
      att.release();
      tab.dispose();
      vi.restoreAllMocks();
    }
  });

  it("keeps the document open while attached and makes backend patches undoable without tabs", async () => {
    const { backend, manager } = setup({ "/p/b.txt": "abc" });
    const att = await attachDocument(manager, "/p/b.txt");
    const view = new EditorView({ doc: att.text(), extensions: [att.extension, history()] });
    const model = manager.get("/p/b.txt")!;
    backend.patch(model.doc, [{ from: 0, to: 1, insert: "X" }]);
    expect(view.state.doc.toString()).toBe("Xbc");
    undo(view);
    expect(view.state.doc.toString()).toBe("abc");
    view.destroy();
    att.release();
    await settle();
    expect(manager.get("/p/b.txt")).toBeUndefined();
  });

  it("catches up when the document changed before the view was created", async () => {
    const { manager } = setup({ "/p/c.txt": "old" });
    const model = await manager.acquire("/p/c.txt");
    const tab = new EditorSlot(model, "t1", host);
    const att = await attachDocument(manager, "/p/c.txt");
    const stale = att.text();
    tab.dispatchLocal({ changes: { from: 0, to: 3, insert: "new" } });
    const view = new EditorView({ doc: stale, extensions: [att.extension] });
    await settle();
    expect(view.state.doc.toString()).toBe("new");
    view.destroy();
    att.release();
    tab.dispose();
  });

  it("undoes backend edits in the document's history: the text tab's when one is open (custom editors)", async () => {
    const { backend, manager, frame } = setup({ "/p/c.csv": "a,b\n" });
    const att = await attachDocument(manager, "/p/c.csv");
    const view = new EditorView({ doc: att.text(), extensions: [att.extension, history()] });
    const model = manager.get("/p/c.csv")!;
    expect(att.doc).toBe(model.doc);

    // No tab: the attachment holds the history.
    backend.patch(model.doc, [{ from: 0, to: 1, insert: "X" }]);
    expect(att.undo()).toBe(true);
    expect(view.state.doc.toString()).toBe("a,b\n");
    expect(att.redo()).toBe(true);
    expect(view.state.doc.toString()).toBe("X,b\n");
    await frame();
    await att.synced();
    expect(backend.docs.get(model.doc)?.text).toBe("X,b\n");

    // With a text tab, backend edits are recorded there: undo from the custom editor reaches it.
    const tab = new EditorSlot(model, "t1", host);
    backend.patch(model.doc, [{ from: 2, to: 3, insert: "Y" }]);
    expect(tab.currentState().doc.toString()).toBe("X,Y\n");
    expect(att.undo()).toBe(true);
    expect(tab.currentState().doc.toString()).toBe("X,b\n");
    expect(view.state.doc.toString()).toBe("X,b\n");
    view.destroy();
    att.release();
    tab.dispose();
  });

  it("records an attachment's own edits in the document's history: the text tab's when one is open", async () => {
    const { manager } = setup({ "/p/d.excalidraw": "{}" });
    const att = await attachDocument(manager, "/p/d.excalidraw");
    const view = new EditorView({ doc: att.text(), extensions: [att.extension, history()] });
    const model = manager.get("/p/d.excalidraw")!;

    // No tab: the view's own history.
    att.edit({ from: 1, insert: "a" });
    expect(view.state.doc.toString()).toBe("{a}");
    expect(att.undo()).toBe(true);
    expect(view.state.doc.toString()).toBe("{}");

    // With a text tab: the edit is the tab's, so Undo there reverts it, and the view follows.
    const tab = new EditorSlot(model, "t1", host);
    att.edit({ from: 1, insert: "b" }, "input.plugin");
    expect(tab.currentState().doc.toString()).toBe("{b}");
    expect(view.state.doc.toString()).toBe("{b}");
    // `undo` runs where the history is: the tab's (what ⌘Z in the text editor runs).
    expect(att.undo()).toBe(true);
    expect(tab.currentState().doc.toString()).toBe("{}");
    expect(view.state.doc.toString()).toBe("{}");
    // The view's own history never had it.
    expect(undo(view)).toBe(false);
    view.destroy();
    att.release();
    tab.dispose();
  });
});

describe("Save As of an untitled buffer", () => {
  it("moves the buffer's path state to the file it was saved as", async () => {
    const { backend, manager } = setup({});
    const model = manager.adopt(await backend.openUntitled(null));
    const untitled = model.path;
    useOutline.setState({ [untitled]: [] });
    manager.retarget(model, await backend.saveAs(model.doc, "/p/new.ts"));
    expect(manager.get(untitled)).toBeUndefined();
    expect(manager.get("/p/new.ts")).toBe(model);
    expect(useDocMeta.getState()[untitled]).toBeUndefined();
    expect(useDocMeta.getState()["/p/new.ts"]?.path).toBe("/p/new.ts");
    expect(useOutline.getState()[untitled]).toBeUndefined();
    expect(useOutline.getState()["/p/new.ts"]).toEqual([]);
    manager.stop();
  });
});

describe("a file open under two path spellings (a symlink)", () => {
  const alias = "/tmp/project/a.txt";
  const canonical = "/private/tmp/project/a.txt";
  /** The host resolves both spellings to one document and returns its first-opened path. */
  function linked(files: Record<string, string>, settings?: Settings) {
    const env = setup(files, settings);
    const open = env.backend.open.bind(env.backend);
    vi.spyOn(env.backend, "open").mockImplementation((path) => open(path === canonical ? alias : path));
    return env;
  }

  it("keeps a file tab in sync when the same file is attached under another path spelling", async () => {
    const { backend, manager } = linked({ [alias]: "external update" });
    const tab = new EditorSlot(await manager.acquire(alias), "file", host);
    const diff = await attachDocument(manager, canonical);
    try {
      diff.edit({ from: 0, to: diff.text().length, insert: "original\n" }, "revert");
      await diff.save({ exact: true });
      expect(backend.files.get(alias)).toBe("original\n");
      expect(tab.state.doc.toString()).toBe("original\n");
    } finally {
      diff.release();
      tab.dispose();
      manager.stop();
    }
  });

  it("shares one model between concurrent first opens and forgets both spellings after the last view closes", async () => {
    const { backend, manager } = linked({ [alias]: "old" });
    const [file, other] = await Promise.all([attachDocument(manager, alias), attachDocument(manager, canonical)]);
    expect(manager.get(alias)).toBe(manager.get(canonical));
    expect(backend.docs.get(file.doc)?.refs).toBe(1);
    other.edit({ from: 0, to: 3, insert: "new" }, "revert");
    expect(file.text()).toBe("new");
    expect(useDocMeta.getState()[alias]?.dirty).toBe(true);
    expect(useDocMeta.getState()[canonical]?.dirty).toBe(true);
    await other.save({ exact: true });
    other.release();
    await settle();
    expect(backend.docs.get(file.doc)?.refs).toBe(1);
    file.release();
    await settle();
    expect(backend.docs.has(file.doc)).toBe(false);
    expect(manager.get(alias)).toBeUndefined();
    expect(manager.get(canonical)).toBeUndefined();
    expect(useDocMeta.getState()[alias]).toBeUndefined();
    expect(useDocMeta.getState()[canonical]).toBeUndefined();
    manager.stop();
  });

  it("reopens under the other spelling after the last view closes: the kept unsaved model, or a new one", async () => {
    const { backend, manager } = linked({ [alias]: "old" }, { files: { autoSave: false } });
    const first = new EditorSlot(await manager.acquire(alias), "first", host);
    const second = new EditorSlot(await manager.acquire(canonical), "second", host);
    expect(second.model).toBe(first.model);
    second.dispatchLocal({ changes: { from: 0, to: 3, insert: "new" }, userEvent: "input.type" });
    first.dispose();
    second.dispose();
    await settle();
    // Unsaved, it stays open without a tab, under both spellings.
    const kept = await manager.acquire(canonical);
    expect(kept).toBe(first.model);
    expect(kept.sync.localText.toString()).toBe("new");
    expect(manager.get(alias)).toBe(kept);
    const reopened = new EditorSlot(kept, "reopened", host);
    await kept.save("explicit");
    reopened.dispose();
    await settle();
    expect(backend.docs.size).toBe(0);
    expect(manager.byPath.size).toBe(0);
    expect(useDocMeta.getState()).toEqual({});
    // Saved and released: the other spelling opens a new model holding one reference.
    const fresh = new EditorSlot(await manager.acquire(canonical), "fresh", host);
    expect(fresh.model).not.toBe(kept);
    expect(fresh.state.doc.toString()).toBe("new");
    expect(backend.docs.get(fresh.model.doc)?.refs).toBe(1);
    fresh.dispose();
    manager.stop();
  });

  it.each([alias, canonical].flatMap((path) => Array.from({ length: 13 }, (_, ticks) => [path, ticks] as const)))(
    "opens %s while the last view of the document closes %i steps into the open",
    async (path, ticks) => {
      const { backend, manager } = linked({ [alias]: "old" });
      const first = new EditorSlot(await manager.acquire(alias), "first", host);
      const pending = attachDocument(manager, path);
      // oxlint-disable-next-line no-await-in-loop -- lets the open run that many steps before the view closes
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      first.dispose();
      const second = await pending;
      try {
        await settle();
        expect(manager.get(path)?.closed).toBe(false);
        expect(manager.get(path)).toBe(manager.get(alias));
        expect(backend.docs.get(second.doc)?.refs).toBe(1);
        second.edit({ from: 0, to: 3, insert: "new" }, "revert");
        await second.save({ exact: true });
        expect(backend.files.get(alias)).toBe("new");
      } finally {
        second.release();
        manager.stop();
      }
    },
  );

  it("closes the document when an open under the other spelling is never shown", async () => {
    const { backend, manager } = linked({ [alias]: "old" });
    const first = new EditorSlot(await manager.acquire(alias), "first", host);
    const model = await manager.acquire(canonical);
    first.dispose();
    await settle();
    expect(model.closed).toBe(true);
    expect(manager.get(canonical)).toBeUndefined();
    expect(backend.docs.get(model.doc)).toBeUndefined();
    manager.stop();
  });

  it("keeps protecting unsaved changes in the tab left after the other spelling's tab moved to another window", async () => {
    const { manager } = linked({ [alias]: "old" }, { files: { autoSave: false } });
    const moved = new EditorSlot(await manager.acquire(alias), "moved", host);
    const left = new EditorSlot(await manager.acquire(canonical), "left", host);
    moved.model.handoffRelease = true;
    moved.dispose();
    await settle();
    left.dispatchLocal({ changes: { from: 0, to: 3, insert: "new" }, userEvent: "input.type" });
    left.dispose();
    await settle();
    // Kept open without a tab for its unsaved changes, as any closed tab's, under its own path.
    expect(left.model.closed).toBe(false);
    expect(manager.byId.get(left.model.doc)?.getMeta().dirty).toBe(true);
    expect((await manager.acquire(canonical)) === left.model).toBe(true);
    manager.stop();
  });

  it.each([canonical, alias])("keeps an undo history per tab, as two tabs of one path do (%s)", async (path) => {
    const { manager } = linked({ [alias]: "old" });
    const first = new EditorSlot(await manager.acquire(alias), "first", host);
    const second = new EditorSlot(await manager.acquire(path), "second", host);
    expect(second.model).toBe(first.model);
    const view = first.mount(document.createElement("div"));
    view.dispatch({ changes: { from: 0, insert: "new " }, userEvent: "input.type" });
    expect(second.currentState().doc.toString()).toBe("new old");
    expect(undoDepth(second.currentState())).toBe(0);
    expect(undo(view)).toBe(true);
    expect(second.currentState().doc.toString()).toBe("old");
    view.dispatch({ changes: { from: 0, insert: "new " }, userEvent: "input.type" });
    first.dispose();
    // The closed tab's edits are not undoable in the tab left, as for a second tab of the same path.
    expect(undoDepth(second.currentState())).toBe(0);
    expect(second.currentState().doc.toString()).toBe("new old");
    second.dispose();
    manager.stop();
  });

  it("registers no spelling another document's model holds (an open answered after the project changed)", async () => {
    const { backend, manager } = setup({ "/shared/a.ts": "new project" });
    const current = await manager.acquire("/shared/a.ts");
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const open = backend.open.bind(backend);
    vi.spyOn(backend, "open").mockImplementation(async (path) => {
      if (path !== "/link/a.ts") return open(path);
      await answered;
      // The old project's document of the same file.
      return { ...(await open("/old/a.ts")), path: "/shared/a.ts" };
    });
    const stale = manager.acquire("/link/a.ts");
    answer();
    const model = await stale;
    expect(model).not.toBe(current);
    expect(manager.get("/shared/a.ts")).toBe(current);
    expect(useDocMeta.getState()["/shared/a.ts"]?.doc).toBe(current.doc);
    expect([...model.paths]).toEqual(["/link/a.ts"]);
    manager.stop();
  });

  it("drops a pending alias and its backend reference on project switch", async () => {
    const { backend, manager } = linked({ [alias]: "old" });
    const pending = manager.acquire(canonical);
    manager.releaseProjectDocuments();
    await expect(pending).rejects.toThrow("project changed");
    expect(manager.get(alias)).toBeUndefined();
    expect(manager.get(canonical)).toBeUndefined();
    expect(useDocMeta.getState()[alias]).toBeUndefined();
    expect(backend.docs.size).toBe(0);
    manager.stop();
  });

  it("drops every spelling when a tab hands the document over to another window", async () => {
    const { backend, manager } = linked({ [alias]: "old" }, { files: { autoSave: false } });
    const first = new EditorSlot(await manager.acquire(alias), "first", host);
    const second = new EditorSlot(await manager.acquire(canonical), "second", host);
    const model = first.model;
    second.dispatchLocal({ changes: { from: 0, to: 3, insert: "new" }, userEvent: "input.type" });
    await settle();
    // The other window took its own reference; this one lets go of its, unsaved changes included.
    const other = await backend.open(alias);
    first.dispose();
    model.handoffRelease = true;
    second.dispose();
    await settle();
    expect(model.closed).toBe(true);
    expect(backend.docs.get(other.id)?.refs).toBe(1);
    expect(manager.byPath.size).toBe(0);
    expect(manager.byId.size).toBe(0);
    expect(useDocMeta.getState()).toEqual({});
    manager.stop();
  });
});
