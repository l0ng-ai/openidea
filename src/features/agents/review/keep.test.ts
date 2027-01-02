import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentReviewFile, AgentReviewKeep } from "@/bindings";
import type { ConfirmOptions } from "@/workbench/messages";
import { reviewContext } from "./context";
import { reviewField, setReview } from "./hunks";
import { keepAll } from "./keep";
import { receiveReview, resetReview } from "./store";

const mocks = vi.hoisted(() => ({
  agentReviewKeep: vi.fn<(targets: AgentReviewKeep[]) => Promise<string[]>>(),
  confirm: vi.fn<(options: ConfirmOptions) => Promise<boolean>>(),
  notify: vi.fn<(n: { title: string }) => void>(),
  active: null as unknown,
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  call: (result: Promise<unknown>) => result,
  commands: { agentReviewKeep: mocks.agentReviewKeep },
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify }),
}));
vi.mock("@/workbench/messages", async (original) => ({
  ...(await original<typeof import("@/workbench/messages")>()),
  confirm: mocks.confirm,
}));
vi.mock("@/editor/api", async (original) => ({
  ...(await original<typeof import("@/editor/api")>()),
  activeEditor: () => mocks.active,
}));

const file = (path: string, revision = 1, hunks = 1): AgentReviewFile => ({
  path,
  revision,
  hunks,
  newFile: false,
  pending: false,
  unconfirmed: false,
});
const target = (path: string, revision = 1) => ({ path, revision, hunk: null });
const hunk = { kind: "modified" as const, start: 0, lines: 1, oldStart: 0, oldLines: 1, oldText: "one\n" };

let view: EditorView | undefined;
/** Makes an editor of `path` the active one, with its change drawn or with none. */
function activate(path: string, changed: boolean) {
  const ctx = { doc: 3, path, language: "typescript", uiMode: null, readOnly: false };
  view = new EditorView({ doc: "agent\n", extensions: [reviewContext.of(ctx), reviewField] });
  if (changed) view.dispatch({ effects: setReview.of({ revision: 1, hunks: [hunk] }) });
  mocks.active = { view, ctx };
}

beforeEach(() => {
  mocks.agentReviewKeep.mockReset().mockResolvedValue([]);
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.notify.mockReset();
  receiveReview([file("/p/a.ts"), file("/p/b.ts", 4)]);
});
afterEach(() => {
  view?.destroy();
  view = undefined;
  mocks.active = null;
  resetReview();
});

describe("Keep All", () => {
  it.each([
    ["in a file without changes", () => activate("/p/other.ts", false)],
    ["with no text editor open", () => {}],
  ])("asks first %s, with the focus on Cancel", async (_, prepare) => {
    prepare();
    await keepAll();
    expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: "The agent's changes in 2 files will be kept. They are not shown here, and Keep can't be undone.",
        focusCancel: true,
      }),
    );
    expect(mocks.agentReviewKeep).toHaveBeenCalledExactlyOnceWith([target("/p/a.ts"), target("/p/b.ts", 4)]);
  });

  it("keeps nothing when the answer is no", async () => {
    mocks.confirm.mockResolvedValue(false);
    await keepAll();
    expect(mocks.agentReviewKeep).not.toHaveBeenCalled();
  });

  it("doesn't ask where a change is on screen, except when told that it isn't", async () => {
    activate("/p/a.ts", true);
    await keepAll();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.agentReviewKeep).toHaveBeenCalledOnce();
    // The bar of a file without changes, beside the active group.
    await keepAll(true);
    expect(mocks.confirm).toHaveBeenCalledOnce();
  });

  it("names one file, and leaves out those with nothing to show", async () => {
    receiveReview([file("/p/a.ts"), file("/p/empty.ts", 1, 0)]);
    await keepAll();
    expect(mocks.confirm.mock.calls[0]![0].message).toMatch(/^The agent's changes in 1 file will be kept\./);
  });

  it("keeps what waited when it asked, and says when the agent has moved on", async () => {
    mocks.confirm.mockImplementation(async () => {
      receiveReview([file("/p/a.ts"), file("/p/b.ts", 5), file("/p/c.ts")]);
      return true;
    });
    mocks.agentReviewKeep.mockResolvedValue(["/p/b.ts"]);
    await keepAll();
    expect(mocks.agentReviewKeep).toHaveBeenCalledExactlyOnceWith([target("/p/a.ts"), target("/p/b.ts", 4)]);
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Some changes are new since they were shown; they still wait" }),
    );
  });
});
