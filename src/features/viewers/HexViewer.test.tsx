import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { registerActions } from "@/platform/actions";
import { commands } from "@/platform/ipc";
import * as contributions from "@/workbench/contributions";
import { binaryInput } from "./fileKinds";
import { HexViewer } from "./HexViewer";

const system = vi.hoisted(() => ({ can: true }));
vi.mock("@/platform/fileManager", () => ({ canOpenWithSystemApp: () => system.can }));

const input = binaryInput("/p/sound.bin", { size: 4, binary: true, tooLarge: false });
const button = () => screen.queryByRole("button", { name: "Open in Associated Application" });
let dispose: (() => void) | undefined;

/** Stands in for the Project view's action, which the hex view runs. */
function registerOpenWithApp() {
  const run = vi.fn();
  dispose = registerActions([{ id: "project.openWithAssociatedApp", title: "Open in Associated Application", run }]);
  return run;
}

function renderHex() {
  vi.spyOn(commands, "fsReadRange").mockResolvedValue({
    status: "ok",
    data: { offset: 0, data: btoa("\u0000\u0001\u0002\u0003"), total: 4 },
  });
  return render(<HexViewer input={input} />);
}

afterEach(() => {
  cleanup();
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  system.can = true;
});

describe("hex view", () => {
  it("runs the Project view's Open in Associated Application on the file", async () => {
    const run = registerOpenWithApp();
    renderHex();
    fireEvent.click(button()!);
    await waitFor(() => expect(run).toHaveBeenCalledWith(expect.objectContaining({ arg: "/p/sound.bin" })));
  });

  it("has no button where files can't be opened with the system", () => {
    registerOpenWithApp();
    system.can = false;
    renderHex();
    expect(button()).toBeNull();
  });

  it("has no button without the action", () => {
    renderHex();
    expect(button()).toBeNull();
  });

  it("closes its tab when the file no longer exists", async () => {
    const closeInput = vi.fn(() => Promise.resolve(true));
    vi.spyOn(contributions, "maybeEditorService").mockReturnValue({
      closeInput,
    } as unknown as contributions.EditorService);
    vi.spyOn(commands, "fsReadRange").mockResolvedValue({
      status: "error",
      error: { kind: "notFound", message: "no such file" },
    });
    render(<HexViewer input={input} />);
    await waitFor(() => expect(closeInput).toHaveBeenCalledWith(input.key));
  });
});
