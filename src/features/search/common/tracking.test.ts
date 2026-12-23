// @vitest-environment node
import vm from "node:vm";
import v8 from "node:v8";
import { afterEach, describe, expect, it, vi } from "vitest";

v8.setFlagsFromString("--expose_gc");
const gc = vm.runInNewContext("gc") as () => void;

const h = vi.hoisted(() => ({
  active: null as { view: unknown; ctx: { doc: number; path: string } } | null,
  contribution: null as { extensions(ctx: { doc: number; path: string }): { listener?: (u: unknown) => void } } | null,
}));

vi.mock("@codemirror/view", () => ({
  EditorView: {
    updateListener: {
      of: (listener: (u: unknown) => void) => ({ listener }),
    },
  },
}));
vi.mock("@/editor/api", () => ({
  activeEditor: () => h.active,
  isExternalChange: () => false,
  onEditorEvent: () => () => {},
  registerEditorContribution: (contribution: typeof h.contribution) => {
    h.contribution = contribution;
    return () => {};
  },
  useEditorRegistry: {
    subscribe: () => () => {},
    getState: () => ({ editors: new Set() }),
  },
}));
vi.mock("@/platform/ipc", () => ({
  call: vi.fn(async () => undefined),
  commands: { markRecent: vi.fn() },
  onIdeEvent: vi.fn(() => () => {}),
}));

const { installTracking } = await import("./tracking");

describe("search location tracking", () => {
  let dispose = () => {};
  afterEach(() => {
    dispose();
    dispose = () => {};
    h.active = null;
  });

  it("does not keep a closed editor view alive while its location timer is pending", async () => {
    dispose = installTracking();
    const listener = h.contribution!.extensions({ doc: 1, path: "/p/a.ts" }).listener!;
    let view: {
      dom: { isConnected: boolean };
      state: {
        selection: { main: { head: number } };
        doc: {
          lines: number;
          lineAt: () => { number: number; from: number; text: string };
          line: () => { text: string };
        };
      };
    } | null = {
      dom: { isConnected: true },
      state: {
        selection: { main: { head: 0 } },
        doc: { lines: 1, lineAt: () => ({ number: 1, from: 0, text: "x" }), line: () => ({ text: "x" }) },
      },
    };
    h.active = { view, ctx: { doc: 1, path: "/p/a.ts" } };
    listener({
      view,
      docChanged: true,
      selectionSet: false,
      focusChanged: false,
      transactions: [{ isUserEvent: () => true }],
    });
    const ref = new WeakRef(view);
    h.active = null;
    view = null;
    for (let i = 0; i < 5; i++) {
      gc();
      // oxlint-disable-next-line no-await-in-loop -- each GC pass needs a new task turn to clear WeakRef targets
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(ref.deref()).toBeUndefined();
  });
});
