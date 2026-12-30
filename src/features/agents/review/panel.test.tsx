import { EditorView } from "@codemirror/view";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentReviewFile } from "@/bindings";
import { setReview, reviewField } from "./hunks";
import { reviewPanel } from "./panel";
import { receiveReview, resetReview } from "./store";

vi.mock("@/platform/keymap", async (original) => ({
  ...(await original<typeof import("@/platform/keymap")>()),
  isMacHost: () => true,
  shortcutLabel: (id: string) => (id === "agents.review.keepFile" ? keys.keepFile : undefined),
}));
const keys = vi.hoisted(() => ({ keepFile: undefined as string | undefined }));
const nav = vi.hoisted(() => ({ goToFile: vi.fn() }));
vi.mock("./navigation", async (original) => ({
  ...(await original<typeof import("./navigation")>()),
  goToFile: (...args: unknown[]) => nav.goToFile(...args),
}));

const ctx = { doc: 3, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false };
const hunk = { kind: "modified" as const, start: 0, lines: 1, oldStart: 0, oldLines: 1, oldText: "one\n" };
const file = (path: string): AgentReviewFile => ({
  path,
  revision: 1,
  hunks: 1,
  newFile: false,
  pending: false,
  unconfirmed: false,
});
let view: EditorView;

afterEach(() => {
  view?.destroy();
  resetReview();
  nav.goToFile.mockReset();
  vi.useRealTimers();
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

describe("Next File bar in a clean file", () => {
  const clean = { ...ctx, path: "/p/c.ts" };

  async function mountClean() {
    vi.useFakeTimers();
    await act(async () => {
      view = new EditorView({ doc: "clean\n", extensions: [reviewField, reviewPanel(clean)], parent: document.body });
    });
    return view;
  }

  async function advance() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
  }

  it("shows Next File and the waiting count without Keep or Undo", async () => {
    const editor = await mountClean();
    await act(async () => receiveReview([file("/p/a.ts"), file("/p/b.ts")]));
    await advance();

    const bar = editor.dom.querySelector("[data-agent-review-next]")!;
    expect(bar).not.toBeNull();
    expect(bar.textContent).toContain("2 files to review");
    const button = [...bar.querySelectorAll("button")].find((b) => b.textContent === "Next File")!;
    expect(button).toBeTruthy();
    expect(bar.textContent).not.toContain("Keep");
    expect(bar.textContent).not.toContain("Undo");

    await act(async () => button.click());
    expect(nav.goToFile).toHaveBeenCalledWith(1, expect.objectContaining({ ctx: clean }));
  });

  it("comes and goes with the queue, and gives way to the full bar", async () => {
    const editor = await mountClean();
    expect(editor.dom.querySelector("[data-agent-review-bar]")).toBeNull();

    await act(async () => receiveReview([file("/p/a.ts")]));
    await advance();
    expect(editor.dom.querySelector("[data-agent-review-next]")?.textContent).toContain("1 file to review");

    await act(async () => {
      editor.dispatch({ effects: setReview.of({ revision: 1, hunks: [hunk] }) });
      receiveReview([file("/p/c.ts"), file("/p/a.ts")]);
    });
    await advance();
    expect(editor.dom.querySelector("[data-agent-review-next]")).toBeNull();
    expect(editor.dom.querySelector("[data-agent-review-bar]")?.textContent).toContain("Keep File");

    await act(async () => receiveReview([]));
    await act(async () => {
      editor.dispatch({ effects: setReview.of({ revision: 0, hunks: [] }) });
    });
    await advance();
    expect(editor.dom.querySelector("[data-agent-review-bar]")).toBeNull();
  });
});
