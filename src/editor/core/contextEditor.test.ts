import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activeEditor, contextEditor } from "@/editor/api";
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
  const slot = [...ctrl["slots"].values()].find((s) => s.model.path === path)!;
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
    expect(contextEditor()?.ctx.path).toBe("/p/a.ts");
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
    expect(contextEditor()?.ctx.path).toBe("/p/a.ts");

    const now = useTabs.getState();
    useTabs.setState(closeTab(now, findTab(now, fileKey("/p/a.ts"))!.paneId, a.tabId), true);
    expect(contextEditor()?.ctx.path).toBe("/p/b.ts");
  });

  it("is empty when no text tab is left", async () => {
    const slot = await openMounted("/p/a.ts");
    ctrl.onMounted(slot);
    const s = useTabs.getState();
    useTabs.setState(openTab(s, s.activePane, chat).state, true);
    useTabs.setState(closeTab(useTabs.getState(), s.activePane, slot.tabId), true);
    expect(contextEditor()).toBeNull();
  });

  it("hands over to a neighbour that was hidden, once it mounts", async () => {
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
    expect(contextEditor()).toBeNull();
    const host = document.createElement("div");
    document.body.appendChild(host);
    hosts.push(host);
    b.mount(host);
    ctrl.onMounted(b);
    expect(contextEditor()?.ctx.path).toBe("/p/b.ts");
  });

  it("forgets the editor when the controller stops", async () => {
    const slot = await openMounted("/p/a.ts");
    ctrl.onMounted(slot);
    ctrl.stop();
    expect(contextEditor()).toBeNull();
  });
});
