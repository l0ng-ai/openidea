import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryBackend } from "./backend";
import { EditorController, useTabs } from "./controller";
import { initialTabsState } from "./model/tabs";

let controller: EditorController | undefined;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  controller?.stop();
  controller = undefined;
  useTabs.setState(initialTabsState(), true);
});

async function mounted() {
  const ctrl = (controller = new EditorController(createMemoryBackend({ "/p/a.ts": "a", "/p/b.ts": "b" })));
  ctrl.start();
  await ctrl.openFile("/p/a.ts");
  const slot = ctrl.activeSlot!;
  expect(slot.wantsFocus).toBe(true);
  slot.mount(document.body);
  const focus = vi.spyOn(slot, "focus").mockImplementation(() => {});
  // Hidden windows suspend frames. Keep cancelled callbacks available to simulate late delivery.
  const queue: FrameRequestCallback[] = [];
  const cancel = vi.fn();
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => queue.push(fn) - 1);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  ctrl.onMounted(slot);
  expect(queue).toHaveLength(1);
  return { ctrl, slot, focus, queue, cancel };
}

describe("focus on editor mount", () => {
  it("cancels handle zero on close and ignores a late frame", async () => {
    const { ctrl, slot, queue, cancel, focus } = await mounted();
    await ctrl.closePath("/p/a.ts");
    expect(slot.disposed).toBe(true);
    expect(cancel).toHaveBeenCalledWith(0);
    queue[0]!(0);
    expect(focus).not.toHaveBeenCalled();
  });

  it("transfers a pending request only to a fresh mount of the same active tab", async () => {
    const { ctrl, slot, queue, cancel, focus } = await mounted();
    slot.unmount();
    expect(cancel).toHaveBeenCalledWith(0);
    expect(slot.wantsFocus).toBe(true);
    slot.mount(document.body);
    ctrl.onMounted(slot);
    const newer = queue.at(-1)!;
    expect(newer).not.toBe(queue[0]);
    queue[0]!(0);
    expect(focus).not.toHaveBeenCalled();
    newer(1);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("does not re-arm focus when another tab is active", async () => {
    const { ctrl, slot, queue, cancel, focus } = await mounted();
    await ctrl.openFile("/p/b.ts", { focus: false });
    slot.unmount();
    expect(cancel).toHaveBeenCalledWith(0);
    expect(slot.wantsFocus).toBe(false);
    queue[0]!(0);
    expect(focus).not.toHaveBeenCalled();
  });

  it("leaves focus in a field that took it while the frame was pending", async () => {
    const { slot, queue, focus } = await mounted();
    focus.mockRestore();
    const input = document.body.appendChild(document.createElement("input"));
    try {
      input.focus();
      queue[0]!(0);
      expect(document.activeElement).toBe(input);
      expect(slot.view!.hasFocus).toBe(false);
    } finally {
      input.remove();
    }
  });

  it("does not transfer focus back from a field on a remount", async () => {
    const { slot } = await mounted();
    const input = document.body.appendChild(document.createElement("input"));
    try {
      input.focus();
      slot.unmount();
      expect(slot.wantsFocus).toBe(false);
    } finally {
      input.remove();
    }
  });

  it("keeps the original focus guard across the gap between mounts", async () => {
    const { ctrl, slot, queue, focus } = await mounted();
    slot.unmount();
    const input = document.body.appendChild(document.createElement("input"));
    try {
      input.focus();
      slot.mount(document.body);
      ctrl.onMounted(slot);
      for (const run of [...queue]) run(1);
      expect(focus).not.toHaveBeenCalled();
      expect(slot.wantsFocus).toBe(false);
    } finally {
      input.remove();
    }
  });

  it("honours a newer explicit focus request while still using just one frame", async () => {
    const { ctrl, slot, queue, focus } = await mounted();
    const input = document.body.appendChild(document.createElement("input"));
    try {
      input.focus();
      slot.wantsFocus = true;
      ctrl.onMounted(slot);
      expect(queue).toHaveLength(1);
      queue[0]!(0);
      expect(focus).toHaveBeenCalledOnce();
    } finally {
      input.remove();
    }
  });

  it("coalesces duplicate requests and clears the handle before executing focus", async () => {
    const { ctrl, slot, queue, cancel, focus } = await mounted();
    slot.wantsFocus = true;
    ctrl.onMounted(slot);
    expect(queue).toHaveLength(1);
    focus.mockImplementationOnce(() => {
      slot.wantsFocus = true;
      ctrl.onMounted(slot);
    });
    queue[0]!(0);
    expect(queue).toHaveLength(2);
    slot.dispose();
    expect(cancel).toHaveBeenCalledWith(1);
    expect(cancel).not.toHaveBeenCalledWith(0);
    queue[1]!(1);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("focuses a live active view once and never cancels the completed frame", async () => {
    const { slot, queue, cancel, focus } = await mounted();
    focus.mockRestore();
    queue[0]!(0);
    expect(document.activeElement).toBe(slot.view!.contentDOM);
    slot.dispose();
    expect(cancel).not.toHaveBeenCalledWith(0);
  });
});
