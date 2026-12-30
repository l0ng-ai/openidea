import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/platform/dialog", () => ({ save: vi.fn(async () => null) }));

const { commands } = await import("@/platform/ipc");
vi.spyOn(commands, "languages").mockResolvedValue([
  { name: "Rust", extensions: ["rs"] },
  { name: "Git Attributes", extensions: [] },
  { name: "Helm Template", extensions: [] },
] as never);

const { EditorController, useTabs } = await import("./controller");
const { createMemoryBackend } = await import("./backend");
const { initialTabsState } = await import("./model/tabs");
const { save } = await import("@/platform/dialog");

let ctrl: InstanceType<typeof EditorController> | null = null;

beforeEach(() => {
  ctrl = new EditorController(createMemoryBackend());
  ctrl.start();
});

afterEach(() => {
  ctrl?.stop();
  ctrl = null;
  useTabs.setState(initialTabsState(), true);
  vi.clearAllMocks();
});

describe("untitled save dialog filters", () => {
  it("omits languages without extensions so Linux portals accept the dialog", async () => {
    await ctrl!.openUntitled({ focus: false });
    const state = useTabs.getState();
    const pane = state.panes[state.activePane]!;
    const tab = pane.tabs.find((t) => t.id === pane.active)!;
    const slot = ctrl!.slotFor(tab.id)!;
    slot.dispatchLocal({ changes: { from: 0, insert: "hello" } });
    vi.mocked(save).mockResolvedValue("/p/hello.md");

    await slot.model.save("explicit");

    const call = vi.mocked(save).mock.calls.at(-1)![0]!;
    const filters = call.filters ?? [];
    expect(filters.every((f) => f.extensions.length > 0)).toBe(true);
    expect(filters.map((f) => f.name)).toContain("Rust (*.rs)");
    expect(filters.map((f) => f.name)).not.toContain("Git Attributes ()");
    expect(filters.map((f) => f.name)).not.toContain("Helm Template ()");
    expect(filters[0]?.name).toBe("Text files (*.txt)");
    expect(filters.at(-1)?.name).toBe("All files (*.*)");
  });
});
