import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeEditor, contextEditor, openEditorPaths, useEditorRegistry } from "@/editor/api";
import { useProject } from "@/platform/project";
import { registerEditorKind, type EditorInput } from "@/workbench/contributions";
import { createMemoryBackend } from "./backend";
import { EditorController, fileKey, useTabs } from "./controller";
import { activateTab, closeTab, findTab, initialTabsState, openTab, setActivePane, splitPane } from "./model/tabs";

const chat: EditorInput = { kind: "chat-test", key: "chat:1" };
let ctrl: EditorController;
let unregister: () => void;
let hosts: HTMLElement[] = [];

beforeEach(() => {
  useTabs.setState(initialTabsState(), true);
  unregister = registerEditorKind({ kind: "chat-test", component: () => null, title: (i) => i.key });
  ctrl = new EditorController(createMemoryBackend());
  ctrl.start();
});
afterEach(() => {
  ctrl.stop();
  unregister();
  for (const host of hosts) host.remove();
  hosts = [];
});

/** Opens `path` and mounts its view, as the pane showing the tab does. */
async function openMounted(path: string) {
  await ctrl.openFile(path, { focus: false, preview: false });
  const slot = ctrl.slotFor(findTab(useTabs.getState(), fileKey(path))!.tab.id)!;
  const host = document.createElement("div");
  document.body.appendChild(host);
  hosts.push(host);
  slot.mount(host);
  return slot;
}

function show(key: string) {
  const s = useTabs.getState();
  const loc = findTab(s, key)!;
  useTabs.setState(activateTab(s, loc.paneId, loc.tab.id), true);
}

describe("context editor", () => {
  it("keeps the file when a chat tab becomes active", async () => {
    const slot = await openMounted("/p/a.ts");
    ctrl.onMounted(slot);
    const s = useTabs.getState();
    useTabs.setState(openTab(s, s.activePane, chat).state, true);
    expect(activeEditor()).toBeNull();
    expect(contextEditor()?.path).toBe("/p/a.ts");
  });

  it("takes the visible editor of another pane when the file's tab closes", async () => {
    const a = await openMounted("/p/a.ts");
    const split = splitPane(useTabs.getState(), useTabs.getState().activePane, "row");
    useTabs.setState(setActivePane(split.state, split.paneId), true);
    await openMounted("/p/b.ts");
    ctrl.onMounted(a);
    show(fileKey("/p/a.ts"));
    const s = useTabs.getState();
    useTabs.setState(openTab(s, findTab(s, fileKey("/p/a.ts"))!.paneId, chat).state, true);
    expect(activeEditor()).toBeNull();
    expect(contextEditor()?.path).toBe("/p/a.ts");

    const now = useTabs.getState();
    useTabs.setState(closeTab(now, findTab(now, fileKey("/p/a.ts"))!.paneId, a.tabId), true);
    expect(contextEditor()?.path).toBe("/p/b.ts");
  });

  it("is empty when no text tab is left", async () => {
    const slot = await openMounted("/p/a.ts");
    ctrl.onMounted(slot);
    const s = useTabs.getState();
    useTabs.setState(openTab(s, s.activePane, chat).state, true);
    useTabs.setState(closeTab(useTabs.getState(), s.activePane, slot.tabId), true);
    expect(contextEditor()).toBeNull();
  });

  it("hands over to a neighbour that was hidden, and shows it as visible once it mounts", async () => {
    const b = await openMounted("/p/b.ts");
    const a = await openMounted("/p/a.ts");
    b.unmount();
    const s = useTabs.getState();
    const split = splitPane(s, s.activePane, "row");
    useTabs.setState(openTab(setActivePane(split.state, split.paneId), split.paneId, chat).state, true);
    ctrl.onMounted(a);
    useTabs.setState(setActivePane(useTabs.getState(), s.activePane), true);
    ctrl.onMounted(a);
    useTabs.setState(setActivePane(useTabs.getState(), split.paneId), true);
    const now = useTabs.getState();
    useTabs.setState(closeTab(now, findTab(now, fileKey("/p/a.ts"))!.paneId, a.tabId), true);
    expect(contextEditor()).toMatchObject({ path: "/p/b.ts", visible: false });
    const host = document.createElement("div");
    document.body.appendChild(host);
    hosts.push(host);
    b.mount(host);
    ctrl.onMounted(b);
    expect(contextEditor()).toMatchObject({ path: "/p/b.ts", visible: true });
  });

  it("forgets the editor when the controller stops", async () => {
    const slot = await openMounted("/p/a.ts");
    ctrl.onMounted(slot);
    ctrl.stop();
    expect(contextEditor()).toBeNull();
  });

  describe("closing and remounting paths", () => {
    /** The context as the MCP report reads it. */
    function context() {
      const e = contextEditor();
      return e && { path: e.path, selection: e.state.selection.main, visible: e.visible };
    }
    async function withChat(path: string) {
      const slot = await openMounted(path);
      ctrl.onMounted(slot);
      const s = useTabs.getState();
      useTabs.setState(openTab(s, s.activePane, chat).state, true);
      expect(activeEditor()).toBeNull();
      return slot;
    }

    it("is visible again after the same slot remounts under an open chat tab", async () => {
      const slot = await withChat("/p/a.ts");
      slot.unmount();
      expect(context()?.visible).toBe(false);
      const host = document.createElement("div");
      document.body.appendChild(host);
      hosts.push(host);
      slot.mount(host);
      ctrl.onMounted(slot);
      expect(context()).toMatchObject({ path: "/p/a.ts", visible: true });
    });

    it("reports a selection set while the tab is hidden and its view was destroyed", async () => {
      const slot = await withChat("/p/a.ts");
      slot.unmount(false);
      slot.reveal({ anchor: 0, head: 0 });
      slot.currentState();
      const doc = slot.currentState().doc.length;
      slot.reveal({ anchor: doc, head: doc });
      expect(context()?.selection.head).toBe(doc);
    });

    it.each([
      ["closePath", () => ctrl.closePath("/p/a.ts")],
      ["closeInput", () => ctrl.closeInput(fileKey("/p/a.ts"))],
      [
        "closeOthers",
        () => {
          const s = useTabs.getState();
          return ctrl.closeOthers(s.activePane, findTab(s, chat.key)!.tab.id);
        },
      ],
      [
        "closeAll",
        () => {
          const s = useTabs.getState();
          return ctrl.closeAll(s.activePane);
        },
      ],
    ])("drops the context on %s of the last text tab", async (_name, close) => {
      await withChat("/p/a.ts");
      await close();
      expect(contextEditor()).toBeNull();
    });

    it("drops the context when the pane holding the file is closed", async () => {
      const a = await openMounted("/p/a.ts");
      ctrl.onMounted(a);
      const first = useTabs.getState().activePane;
      const split = splitPane(useTabs.getState(), first, "row");
      useTabs.setState(openTab(setActivePane(split.state, split.paneId), split.paneId, chat).state, true);
      expect(activeEditor()).toBeNull();
      await ctrl.unsplit(first);
      expect(contextEditor()).toBeNull();
    });

    it("drops the context when the project changes without stop()", async () => {
      await withChat("/p/a.ts");
      useProject.setState({ project: { root: "/next", name: "next", settings: {} } as never });
      try {
        expect(contextEditor()).toBeNull();
      } finally {
        useProject.setState({ project: null });
      }
    });

    it("reports the path the tab shows when it was opened under another spelling of a linked file", async () => {
      ctrl.stop();
      const backend = createMemoryBackend({ "/p/lib/a.ts": "one\n" });
      const open = backend.open.bind(backend);
      vi.spyOn(backend, "open").mockImplementation((path) => open(path === "/p/app/a.ts" ? "/p/lib/a.ts" : path));
      ctrl = new EditorController(backend);
      ctrl.start();
      const real = await openMounted("/p/lib/a.ts");
      const linked = await openMounted("/p/app/a.ts");
      ctrl.onMounted(linked);
      expect(real.model).toBe(linked.model);
      const s = useTabs.getState();
      useTabs.setState(openTab(s, s.activePane, chat).state, true);
      await ctrl.closeInput(fileKey("/p/lib/a.ts"));
      expect(openEditorPaths()).toEqual(["/p/app/a.ts"]);
      expect(context()?.path).toBe("/p/app/a.ts");
    });

    it("never offers the context of a slot that is already disposed while several tabs close", async () => {
      const a = await withChat("/p/a.ts");
      const b = await openMounted("/p/b.ts");
      ctrl.onMounted(b);
      const seen: string[] = [];
      const off = useEditorRegistry.subscribe(() => {
        const e = contextEditor();
        if (e && (a.disposed || b.disposed)) seen.push(e.path);
      });
      try {
        await ctrl.closeAll(useTabs.getState().activePane);
        expect(seen).toEqual([]);
        expect(contextEditor()).toBeNull();
      } finally {
        off();
      }
    });

    it("keeps reading the live state of a tab whose view the cache evicted", async () => {
      const others = [];
      // oxlint-disable-next-line no-await-in-loop -- each open must finish before the next
      for (let i = 0; i < 10; i++) others.push(await openMounted(`/p/x${i}.ts`));
      const a = await withChat("/p/a.ts");
      a.unmount();
      for (const other of others) other.unmount();
      a.reveal({ anchor: 3, head: 3 });
      expect(context()).toMatchObject({ path: "/p/a.ts", visible: false });
      expect(context()?.selection.head).toBe(3);
    });
  });
});
