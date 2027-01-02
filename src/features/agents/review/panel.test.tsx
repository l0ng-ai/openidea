import { EditorView } from "@codemirror/view";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewContext } from "./context";
import { setElsewhere, setReview, reviewField } from "./hunks";
import { reviewPanel } from "./panel";
import { receiveReview, resetReview } from "./store";

vi.mock("@/platform/keymap", async (original) => ({
  ...(await original<typeof import("@/platform/keymap")>()),
  isMacHost: () => true,
  shortcutLabel: (id: string) => (id === "agents.review.keepFile" ? keys.keepFile : undefined),
}));
const keys = vi.hoisted(() => ({ keepFile: undefined as string | undefined }));

const ctx = { doc: 3, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false };
const hunk = { kind: "modified" as const, start: 0, lines: 1, oldStart: 0, oldLines: 1, oldText: "one\n" };
let view: EditorView;

afterEach(() => {
  view.destroy();
  resetReview();
});

async function keepFileButton() {
  await act(async () => {
    view = new EditorView({ doc: "agent\n", extensions: [reviewField, reviewPanel(ctx)], parent: document.body });
    view.dispatch({ effects: setReview.of({ revision: 1, hunks: [hunk] }) });
  });
  return [...view.dom.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Keep File"))!;
}

describe("Keep File on the bar", () => {
  it("has no empty shortcut where the keymap gives it none", async () => {
    keys.keepFile = undefined;
    const button = await keepFileButton();
    expect(button.textContent).toBe("Keep File");
    expect(button.querySelector("kbd")).toBeNull();
    expect(button.dataset.tooltip).toBe("Keep Agent Changes in File");
    expect(button.hasAttribute("data-tooltip-shortcut")).toBe(false);
  });

  it("names the key where there is one", async () => {
    keys.keepFile = "⌥⇧S";
    const button = await keepFileButton();
    expect(button.querySelector("kbd")?.textContent).toBe("⌥⇧S");
    expect(button.dataset.tooltipShortcut).toBe("⌥⇧S");
  });
});

const queued = (path: string, hunks = 1) => ({
  path,
  revision: 1,
  hunks,
  newFile: false,
  pending: false,
  unconfirmed: false,
});

describe("the bar of a file without changes", () => {
  async function open(...queue: ReturnType<typeof queued>[]) {
    receiveReview(queue);
    await act(async () => {
      const extensions = [reviewContext.of(ctx), reviewField, reviewPanel(ctx)];
      view = new EditorView({ doc: "mine\n", extensions, parent: document.body });
    });
    return view.dom.querySelector("[data-agent-review-bar]");
  }

  it("has the moves between files and the answers to the whole queue, and counts the files that wait", async () => {
    const bar = await open(queued("/p/b.ts", 2), queued("/p/c.ts"), queued("/p/empty.ts", 0));
    expect([...bar!.querySelectorAll("button")].map((b) => b.ariaLabel || b.textContent)).toEqual([
      "Previous File with Agent Changes",
      "Next File with Agent Changes",
      "Undo All",
      "Keep All",
      "More Agent Review Actions",
    ]);
    // No place in the queue, as this file has none.
    expect(bar!.textContent).toMatch(/^2 files(?! with)/);
  });

  it("keeps both moves for a single file that waits", async () => {
    const bar = await open(queued("/p/b.ts"));
    expect(bar!.textContent).toMatch(/^1 file(?!s)/);
    expect(bar!.querySelectorAll("button:disabled")).toHaveLength(0);
  });

  it("focuses a clicked button, as WebKit doesn't", async () => {
    const bar = await open(queued("/p/b.ts"));
    const more = bar!.querySelector<HTMLElement>("[aria-label='More Agent Review Actions']")!;
    more.firstElementChild!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(document.activeElement).toBe(more);
  });

  it("gives its focus to the editor when it goes", async () => {
    const bar = await open(queued("/p/b.ts"));
    [...bar!.querySelectorAll("button")].find((b) => b.textContent === "Keep All")!.focus();
    await act(async () => view.dispatch({ effects: setElsewhere.of(false) }));
    expect(view.dom.querySelector("[data-agent-review-bar]")).toBeNull();
    expect(document.activeElement).toBe(view.contentDOM);
  });

  it("holds back while the changes of this very file are on their way", async () => {
    expect((await open(queued("/p/b.ts")))!.innerHTML).not.toMatch(/late/);
    view.destroy();
    expect((await open(queued(ctx.path), queued("/p/b.ts")))!.innerHTML).toMatch(/late/);
  });

  it("is there from the first frame, and not when only this file or nothing waits", async () => {
    expect(await open()).toBeNull();
    view.destroy();
    expect(await open(queued(ctx.path))).toBeNull();
    view.destroy();
    receiveReview([queued("/p/b.ts")]);
    // Before anything is dispatched, so the text is not pushed down later.
    view = new EditorView({ extensions: [reviewContext.of(ctx), reviewField, reviewPanel(ctx)] });
    expect(view.dom.querySelector(".cm-panels-top")).not.toBeNull();
  });
});
