import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import { setInvokeRoute } from "@/platform/tauriCore";
import { hoverSource, requestHoverWithCommentDocs } from "./hover";
import { lspDoc } from "./lsp";

const native = { kind: "markdown", value: "Creates a widget." };
const merged = { kind: "markdown", value: "Creates a widget.\n\n---\n\nImmediate fixture content" };
const hover = { contents: merged, range: null };

let view: EditorView;
let destroy: (() => void) | undefined;
const invoke = vi.fn();
type Reply = string[];

function deferred() {
  let resolve!: (reply: Reply) => void;
  const promise = new Promise<Reply>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  invoke.mockReset();
  setInvokeRoute((cmd, args) => invoke(cmd, args));
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: "Widget widget;",
      extensions: [lspDoc.of({ doc: 7, path: "/fixture/Demo.java", language: "java", uiMode: "Java" } as never)],
    }),
  });
});

afterEach(() => {
  destroy?.();
  destroy = undefined;
  view.destroy();
  document.body.replaceChildren();
  setInvokeRoute(null);
  vi.restoreAllMocks();
});

function route(append: Promise<Reply>) {
  invoke.mockImplementation((cmd) => {
    if (cmd === "lsp_mouse_hover") return Promise.resolve([hover, [3, native]]);
    if (cmd === "lsp_hover_append") return append;
    if (cmd === "lsp_hover") return Promise.resolve(hover);
    return Promise.resolve(null);
  });
}

async function mount() {
  const tooltip = (await hoverSource(view, 3))!.create();
  document.body.appendChild(tooltip.dom);
  destroy = () => tooltip.destroy?.();
  tooltip.mount?.(view);
  return tooltip.dom;
}

describe("deferred mouse-hover documentation", () => {
  it("shows native and immediate provider content first, then updates the same popup", async () => {
    const pending = deferred();
    route(pending.promise);
    const dom = await mount();
    const original = dom.querySelector("[data-lsp-doc]");
    expect(original?.textContent).toContain("Creates a widget.");
    expect(original?.textContent).toContain("Immediate fixture content");
    expect(dom.querySelector(".cm-lsp-hover-append")).toBeNull();
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "lsp_hover_append",
        expect.objectContaining({
          doc: 7,
          revision: 3,
          markup: native,
        }),
      ),
    );
    pending.resolve(["异步翻译内容"]);
    await vi.waitFor(() => expect(dom.querySelector(".cm-lsp-hover-append")?.textContent?.trim()).toBe("异步翻译内容"));
    expect(dom.querySelector("[data-lsp-doc]")).toBe(original);
  });

  it.each(["close", "edit", "new hover"] as const)("drops a reply after %s", async (reason) => {
    const pending = deferred();
    route(pending.promise);
    const dom = await mount();
    await vi.waitFor(() => expect(invoke.mock.calls.some(([cmd]) => cmd === "lsp_hover_append")).toBe(true));
    let newHover: HTMLElement | undefined;
    if (reason === "edit") {
      view.dispatch({ changes: { from: 0, insert: " " } });
    } else {
      // The tooltip lifecycle disposes the old tooltip when the pointer moves
      // to another symbol; neither the old nor the new tip may show this reply.
      destroy?.();
      destroy = undefined;
      dom.remove();
      if (reason === "new hover") {
        route(new Promise(() => {}));
        newHover = await mount();
      }
      expect(invoke.mock.calls.some(([cmd]) => cmd === "cancel_request")).toBe(true);
    }
    pending.resolve(["Outdated"]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(dom.querySelector(".cm-lsp-hover-append")).toBeNull();
    expect(newHover?.querySelector(".cm-lsp-hover-append") ?? null).toBeNull();
  });

  it("keeps native documentation visible and cancels a slow append at the deadline", async () => {
    const pending = deferred();
    route(pending.promise);
    vi.useFakeTimers();
    try {
      const dom = await mount();
      await vi.advanceTimersByTimeAsync(0);
      expect(dom.textContent).toContain("Creates a widget.");
      expect(invoke.mock.calls.some(([cmd]) => cmd === "lsp_hover_append")).toBe(true);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(invoke.mock.calls.some(([cmd]) => cmd === "cancel_request")).toBe(true);
      pending.resolve(["Too late"]);
      await vi.advanceTimersByTimeAsync(0);
      expect(dom.textContent).toContain("Creates a widget.");
      expect(dom.querySelector(".cm-lsp-hover-append")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("F1 uses the existing command and does not ask for deferred contributions", async () => {
    route(new Promise(() => {}));
    await expect(requestHoverWithCommentDocs(view, 3)).resolves.toEqual(hover);
    expect(invoke).toHaveBeenCalledWith("lsp_hover", expect.objectContaining({ doc: 7 }));
    expect(invoke.mock.calls.some(([cmd]) => cmd === "lsp_hover_append" || cmd === "lsp_mouse_hover")).toBe(false);
  });

  it("keeps normal quick documentation on a backend without the new command", async () => {
    route(Promise.resolve([]));
    const normalInvoke = invoke.getMockImplementation()!;
    invoke.mockImplementation((cmd, args) =>
      cmd === "lsp_mouse_hover"
        ? Promise.reject({ kind: "internal", message: "command lsp_mouse_hover is not available remotely" })
        : normalInvoke(cmd, args),
    );
    const dom = await mount();
    expect(dom.textContent).toContain("Creates a widget.");
    expect(dom.querySelector(".cm-lsp-hover-append")).toBeNull();
  });

  it("leaves the original intact on failure", async () => {
    route(Promise.resolve([]));
    const normalInvoke = invoke.getMockImplementation()!;
    invoke.mockImplementation((cmd, args) =>
      cmd === "lsp_hover_append"
        ? Promise.reject({ kind: "internal", message: "fixture offline" })
        : normalInvoke(cmd, args),
    );
    const dom = await mount();
    expect(dom.textContent).toContain("Creates a widget.");
    expect(dom.querySelector(".cm-lsp-hover-append")).toBeNull();
  });
});
