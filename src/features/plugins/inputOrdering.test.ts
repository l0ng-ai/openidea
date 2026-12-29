import { describe, expect, it, vi } from "vitest";
import type { EditorView } from "@codemirror/view";
import type { FocusedEditorContext } from "@/editor/focusedContext";
import type { WorkbenchEvent } from "@/bindings";
import { InputOrdering } from "./inputOrdering";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const ordinary = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./backend", () => ({ pluginsBackend: () => ({ postEvents: ordinary }) }));

async function setup() {
  const contentDOM = document.createElement("div");
  const viewState = { contentDOM, hasFocus: true, compositionStarted: false };
  const view = viewState as unknown as EditorView;
  const scene: FocusedEditorContext = {
    view,
    doc: 1,
    path: "/project/sample",
    language: "text",
    context: "code",
    documentVersion: 1,
  };
  let resolveRecipients!: (ids: string[]) => void;
  const bridge = {
    eligible: vi.fn(async () => true),
    arm: vi.fn(async () => {}),
    prepare: vi.fn(async () => {}),
    post: vi.fn(
      (_events: WorkbenchEvent[], _nav: string) =>
        new Promise<string[]>((resolve) => {
          resolveRecipients = resolve;
        }),
    ),
    complete: vi.fn(async () => {}),
  };
  let focused = true;
  const ordering = new InputOrdering(bridge, () => focused);
  ordering.observe(scene);
  ordering.refresh(true);
  await tick();
  const sendArrow = (target: EventTarget = contentDOM) => {
    ordering.arrow({
      isTrusted: true,
      key: "ArrowDown",
      isComposing: false,
      repeat: false,
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      target,
    });
  };
  const arrow = (id: string, target: EventTarget = contentDOM) => {
    ordering.prepare(id);
    sendArrow(target);
  };
  const context = (name: "comment" | "string" | "code") => ({ ...scene, context: name });
  const events: WorkbenchEvent[] = [
    {
      kind: "editorContextChanged",
      value: {
        path: scene.path,
        context: "comment",
        language: scene.language,
        documentVersion: 1,
      },
    },
  ];
  return {
    bridge,
    ordering,
    arrow,
    sendArrow,
    context,
    events,
    setViewFocused: (value: boolean) => {
      viewState.hasFocus = value;
    },
    setComposing: (value: boolean) => {
      viewState.compositionStarted = value;
    },
    setFocused: (value: boolean) => {
      focused = value;
    },
    resolveRecipients: (ids: string[]) => resolveRecipients(ids),
  };
}

describe("private input navigation association", () => {
  it("retires a non-arrow callback before a new native arrow is delivered", async () => {
    const { ordering, bridge, context, events, resolveRecipients } = await setup();
    const id = ordering.observe(context("comment"));
    expect(id).toMatch(/^context-/);
    const posting = ordering.post(events, id);
    resolveRecipients(["subscriber"]);
    await posting;
    expect(await ordering.command(id!, "subscriber")).toEqual({});
    ordering.prepare("2");
    expect(await ordering.command(id!, "subscriber")).toBe(false);
    ordering.finished(id!, "subscriber");
    expect(bridge.complete).not.toHaveBeenCalled();
    ordering.dispose();
  });

  it("keeps the sole late switch after a drained arrow stays in the same context", async () => {
    const { ordering, bridge, arrow, sendArrow, context, events, resolveRecipients } = await setup();
    arrow("1");
    const posting = ordering.post(events, ordering.observe(context("comment")));
    resolveRecipients(["subscriber"]);
    await posting;
    sendArrow();
    await tick();
    expect(await ordering.command("1", "subscriber")).toEqual({ navigation: "1" });
    expect(await ordering.command("1", "subscriber")).toBe(false);
    expect(bridge.complete).not.toHaveBeenCalled();
    ordering.dispose();
  });

  it("reclaims native focus without a new semantic sample only for the focused editor", async () => {
    const { ordering, bridge, setFocused } = await setup();
    bridge.arm.mockClear();
    setFocused(false);
    ordering.focusRestored();
    expect(bridge.arm).not.toHaveBeenCalled();
    setFocused(true);
    ordering.focusRestored();
    expect(bridge.arm).toHaveBeenCalledExactlyOnceWith(true, false);
    ordering.dispose();
  });

  it("declines a stale native prepare and returns the held original arrow to its owner", async () => {
    const { bridge, ordering, setFocused } = await setup();
    setFocused(false);
    ordering.prepare("expired");
    expect(bridge.prepare).not.toHaveBeenCalled();
    expect(bridge.arm).toHaveBeenLastCalledWith(false, true);
    ordering.dispose();
  });
  it("releases an acknowledged arrow outside the editor without waiting for expiry", async () => {
    const { bridge, ordering, arrow } = await setup();
    arrow("1", document.createElement("div"));
    expect(bridge.complete).toHaveBeenCalledExactlyOnceWith("1");
    ordering.dispose();
  });

  it.each([false, true])("disarms before the arrow when eligibility changes (same owner: %s)", async (sameOwner) => {
    const { bridge, ordering, sendArrow, setFocused, setViewFocused } = await setup();
    ordering.prepare("1");
    setFocused(false);
    setViewFocused(sameOwner);
    sendArrow();
    expect(bridge.complete).not.toHaveBeenCalled();
    expect(bridge.arm).toHaveBeenLastCalledWith(false, sameOwner);
    ordering.dispose();
  });

  it("does not hold an arrow when CodeMirror is still composing", async () => {
    const { bridge, ordering, arrow, setComposing } = await setup();
    setComposing(true);
    arrow("1");
    expect(bridge.complete).toHaveBeenCalledExactlyOnceWith("1");
    ordering.dispose();
  });

  it("releases an ordinary same-context arrow without a plugin request", async () => {
    const { bridge, ordering, arrow } = await setup();
    arrow("1");
    await tick();
    expect(bridge.complete).toHaveBeenCalledExactlyOnceWith("1");
    ordering.dispose();
  });

  it("waits for the actual admitted callback rather than the post IPC", async () => {
    const { bridge, ordering, arrow, context, events, resolveRecipients } = await setup();
    arrow("1");
    const navigation = ordering.observe(context("comment"));
    expect(navigation).toBe("1");
    const posting = ordering.post(events, navigation);
    resolveRecipients(["subscriber"]);
    await posting;
    await tick();
    expect(bridge.complete).not.toHaveBeenCalled();
    ordering.finished("1", "unrelated");
    await tick();
    expect(bridge.complete).not.toHaveBeenCalled();
    ordering.finished("1", "subscriber");
    await tick();
    expect(bridge.complete).toHaveBeenCalledExactlyOnceWith("1");
    ordering.dispose();
  });

  it("does not consume an arrow on another sample of the same semantic context", async () => {
    const { bridge, ordering, arrow, context, events, resolveRecipients } = await setup();
    arrow("1");
    expect(ordering.observe({ ...context("code"), documentVersion: 2 })).toBeUndefined();
    expect(ordering.observe(context("comment"))).toBe("1");
    const posting = ordering.post(events, "1");
    const command = ordering.command("1", "subscriber");
    expect(ordering.observe({ ...context("comment"), documentVersion: 3 })).toBeUndefined();
    expect(bridge.complete).not.toHaveBeenCalled();
    resolveRecipients(["subscriber"]);
    await posting;
    expect(await command).toEqual({ navigation: "1" });
    ordering.dispose();
  });

  it("releases the navigation and rejects its late action when the same editor changes context again", async () => {
    const { bridge, ordering, arrow, context, events, resolveRecipients } = await setup();
    arrow("1");
    const posting = ordering.post(events, ordering.observe(context("comment")));
    const command = ordering.command("1", "subscriber");
    expect(ordering.observe(context("code"))).toMatch(/^context-/);
    expect(bridge.complete).toHaveBeenCalledExactlyOnceWith("1");
    resolveRecipients(["subscriber"]);
    await posting;
    expect(await command).toBe(false);
    ordering.dispose();
  });

  it("associates only an admitted plugin action and does not send a second completion", async () => {
    const { bridge, ordering, arrow, context, events, resolveRecipients } = await setup();
    arrow("2");
    const posting = ordering.post(events, ordering.observe(context("comment")));
    const action = ordering.command("2", "subscriber");
    resolveRecipients(["subscriber"]);
    await posting;
    expect(await action).toEqual({ navigation: "2" });
    expect(await ordering.command("2", "subscriber")).toBe(false);
    ordering.finished("2", "subscriber");
    await tick();
    expect(bridge.complete).not.toHaveBeenCalled();
    ordering.dispose();
  });

  it("does not relabel an old command/finish as the next native navigation", async () => {
    const { bridge, ordering, arrow, context, events, resolveRecipients } = await setup();
    arrow("1");
    const posting = ordering.post(events, ordering.observe(context("comment")));
    const old = ordering.command("1", "subscriber");
    arrow("2");
    const next = ordering.observe(context("string"));
    expect(next).toBe("2");
    resolveRecipients(["subscriber"]);
    await posting;
    expect(await old).toBe(false);
    ordering.finished("1", "subscriber");
    await tick();
    expect(bridge.complete).not.toHaveBeenCalled();
    ordering.dispose();
  });

  it("does not request a duplicate decision after the preceding switch completed", async () => {
    const { bridge, ordering, arrow, context, events, resolveRecipients } = await setup();
    arrow("1");
    const posting = ordering.post(events, ordering.observe(context("comment")));
    resolveRecipients(["subscriber"]);
    await posting;
    expect(await ordering.command("1", "subscriber")).toEqual({ navigation: "1" });
    arrow("2");
    ordering.finished("1", "subscriber");
    expect(ordering.observe(context("comment"))).toBeUndefined();
    await tick();
    expect(bridge.post).toHaveBeenCalledTimes(1);
    expect(bridge.complete).toHaveBeenCalledExactlyOnceWith("2");
    ordering.dispose();
  });

  it("keeps a delayed semantic event tagged after its navigation expired", async () => {
    const { bridge, ordering, arrow, context, events, resolveRecipients } = await setup();
    arrow("1");
    const id = ordering.observe(context("comment"));
    arrow("2");
    const delayed = ordering.post(events, id);
    expect(ordinary).not.toHaveBeenCalledWith(events);
    expect(bridge.post).toHaveBeenCalledWith(events, "1");
    resolveRecipients(["subscriber"]);
    await delayed;
    expect(await ordering.command("1", "subscriber")).toBe(false);
    await tick();
    expect(bridge.complete).toHaveBeenCalledExactlyOnceWith("2");
    ordering.dispose();
  });

  it("finishes immediately when there was no eligible recipient", async () => {
    const { bridge, ordering, arrow, context, events, resolveRecipients } = await setup();
    arrow("3");
    const post = ordering.post(events, ordering.observe(context("comment")));
    resolveRecipients([]);
    await post;
    await tick();
    expect(bridge.complete).toHaveBeenCalledExactlyOnceWith("3");
    ordering.dispose();
  });
});
