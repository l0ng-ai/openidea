import { expect, it, vi } from "vitest";
import { editorsFor } from "@/editor/api";
import { createMemoryBackend } from "@/editor/core/backend";
import { EditorController } from "@/editor/core/controller";
import { save } from "@/platform/dialog";
import * as ipc from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { installWindowTitle } from "../title";

vi.mock("@/platform/dialog", async (original) => ({
  ...(await original<typeof import("@/platform/dialog")>()),
  save: vi.fn(),
}));
const setTitle = vi.hoisted(() => vi.fn(async (_title: string) => {}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setTitle }) }));

it.each([
  { fullPath: false, background: false, expected: "saved.ts" },
  { fullPath: true, background: false, expected: "/p/saved.ts" },
  { fullPath: false, background: true, expected: "other.ts" },
])(
  "keeps the native title on the active file after Save As (full path=$fullPath, background=$background)",
  async ({ fullPath, background, expected }) => {
    const backend = createMemoryBackend({ "/p/other.ts": "other" });
    const controller = new EditorController(backend);
    const original = useProject.getState();
    const title = document.title;
    useProject.setState({
      project: { root: "/p", name: "Aliases", settings: {}, trusted: true, isGit: false },
      settings: { appearance: { fullPathInTitle: fullPath } },
    });
    controller.start();
    const desktop = vi.spyOn(ipc, "isTauri").mockReturnValueOnce(true);
    const dispose = installWindowTitle();
    desktop.mockRestore();
    const mount = () => {
      const slot = controller.activeSlot!;
      const view = slot.mount(document.createElement("div"));
      controller.onMounted(slot);
      return view;
    };
    try {
      await controller.openUntitled({ focus: false });
      const draft = mount();
      draft.dispatch({ changes: { from: 0, insert: "draft" } });
      await vi.waitFor(() => expect(setTitle).toHaveBeenLastCalledWith(expect.stringContaining("Untitled-1")));
      if (background) {
        await controller.openFile("/p/other.ts", { side: true, focus: false });
        mount();
        expect(document.title).toBe("Aliases – other.ts");
      }
      vi.mocked(save).mockResolvedValueOnce("/p/saved.ts");
      await controller.saveAll();
      expect(backend.files.get("/p/saved.ts")).toContain("draft");
      expect(controller.activeInput()?.path).toBe(background ? "/p/other.ts" : "/p/saved.ts");
      expect(setTitle).toHaveBeenLastCalledWith("Aliases – " + expected);
      expect(document.title).toBe("Aliases – " + expected);
      expect(editorsFor("/p/saved.ts")[0]?.view).toBe(draft);
    } finally {
      dispose();
      controller.stop();
      useProject.setState(original, true);
      document.title = title;
      vi.clearAllMocks();
    }
  },
);

it.each([false, true])("follows the active spelling of a shared document (full path=%s)", async (fullPath) => {
  const backend = createMemoryBackend({ "/p/real.ts": "shared" });
  const open = backend.open.bind(backend);
  vi.spyOn(backend, "open").mockImplementation((path) => open(path === "/p/link.ts" ? "/p/real.ts" : path));
  const controller = new EditorController(backend);
  const original = useProject.getState();
  const title = document.title;
  useProject.setState({ project: null, settings: { appearance: { fullPathInTitle: fullPath } } });
  controller.start();
  const desktop = vi.spyOn(ipc, "isTauri").mockReturnValueOnce(true);
  const dispose = installWindowTitle();
  desktop.mockRestore();
  try {
    const show = async (name: string) => {
      await controller.openFile("/p/" + name, { focus: false });
      const slot = controller.activeSlot!;
      if (!slot.view) slot.mount(document.createElement("div"));
      controller.onMounted(slot);
      const expected = fullPath ? "/p/" + name : name;
      expect(document.title).toBe(expected);
      expect(setTitle).toHaveBeenLastCalledWith(expected);
      expect(slot.ctx.path).toBe("/p/real.ts");
    };
    await show("real.ts");
    await show("link.ts");
    await show("real.ts");
  } finally {
    dispose();
    controller.stop();
    useProject.setState(original, true);
    document.title = title;
    vi.clearAllMocks();
  }
});
