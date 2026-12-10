import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { registerActions } from "@/platform/actions";
import { provideEditorService } from "@/workbench/contributions";
import { mediaInput } from "./fileKinds";
import { MediaViewer } from "./MediaViewer";

const system = vi.hoisted(() => ({ can: true }));
vi.mock("@/platform/fileManager", () => ({ canOpenWithSystemApp: () => system.can }));
vi.mock("./previewMedia", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./previewMedia")>()),
  loadMediaUncached: async () => ({ bytes: new Uint8Array(2048), mime: "audio/mpeg" }),
}));

let dispose: (() => void) | undefined;

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => "blob:media");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  dispose?.();
  dispose = undefined;
  provideEditorService(undefined);
  vi.restoreAllMocks();
  system.can = true;
});

describe("media viewer", () => {
  it("plays the file from a blob URL and revokes it when closed", async () => {
    const view = render(<MediaViewer input={mediaInput("/p/song.mp3", 2048)} />);
    await waitFor(() => expect(view.container.querySelector("audio")?.getAttribute("src")).toBe("blob:media"));
    expect(screen.getByRole("toolbar").textContent).toContain("Audio · 2.0 KB");
    view.unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:media");
  });

  it("opens the file in the hex view", async () => {
    const openInput = vi.fn(async () => {});
    provideEditorService({ openInput } as never);
    render(<MediaViewer input={mediaInput("/p/song.mp3", 2048)} />);
    fireEvent.click(screen.getByRole("button", { name: "Open as Hex" }));
    expect(openInput).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "binary", path: "/p/song.mp3", data: { size: 2048, binary: true } }),
    );
  });

  it("runs the Project view's Open in Associated Application on the file", async () => {
    const run = vi.fn();
    dispose = registerActions([{ id: "project.openWithAssociatedApp", title: "Open in Associated Application", run }]);
    render(<MediaViewer input={mediaInput("/p/song.mp3", 2048)} />);
    fireEvent.click(screen.getByRole("button", { name: "Open in Associated Application" }));
    await waitFor(() => expect(run).toHaveBeenCalledWith(expect.objectContaining({ arg: "/p/song.mp3" })));
  });

  it("has no Open in Associated Application where files can't be opened with the system", () => {
    dispose = registerActions([
      { id: "project.openWithAssociatedApp", title: "Open in Associated Application", run: vi.fn() },
    ]);
    system.can = false;
    render(<MediaViewer input={mediaInput("/p/song.mp3", 2048)} />);
    expect(screen.queryByRole("button", { name: "Open in Associated Application" })).toBeNull();
  });
});
