import { EditorView } from "@codemirror/view";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setReview, reviewField } from "./hunks";
import { reviewPanel } from "./panel";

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
