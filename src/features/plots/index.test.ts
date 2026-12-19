import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands, type ProjectInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { activate } from "./index";
import { addPlot, usePlots } from "./store";

const deleted = vi.spyOn(commands, "plotsDelete").mockResolvedValue({ status: "ok", data: null });

const open = (root: string | null, trusted = true) =>
  useProject.setState({ project: root ? ({ root, trusted } as ProjectInfo) : null });

let dispose: () => void;

beforeEach(() => {
  open("/work/a");
  usePlots.setState({ plots: [], selected: null });
  deleted.mockClear();
  dispose = activate();
});

afterEach(() => dispose());

describe("plots across projects", () => {
  it("drops the previous project's figures when another project opens in the window", () => {
    addPlot("/cache/a/plots/1.png");
    addPlot("/cache/a/plots/2.png");
    open("/work/b");
    expect(usePlots.getState()).toEqual({ plots: [], selected: null });
    // The files are in the other project's cache folder, which plotsDelete of this one refuses.
    expect(deleted).not.toHaveBeenCalled();
  });

  it("drops them when the project closes", () => {
    addPlot("/cache/a/plots/1.png");
    open(null);
    expect(usePlots.getState().plots).toEqual([]);
    expect(deleted).not.toHaveBeenCalled();
  });

  it("keeps them while a remote window reconnects to the same project", () => {
    addPlot("/cache/a/plots/1.png");
    useRemote.setState({ reconnecting: true });
    try {
      open(null);
      open("/work/a");
    } finally {
      useRemote.setState({ reconnecting: false });
    }
    expect(usePlots.getState().plots).toEqual(["/cache/a/plots/1.png"]);
  });

  it("keeps them while the same project stays open", () => {
    addPlot("/cache/a/plots/1.png");
    open("/work/a", false);
    useProject.setState({ settings: useProject.getState().settings });
    expect(usePlots.getState()).toEqual({ plots: ["/cache/a/plots/1.png"], selected: "/cache/a/plots/1.png" });
  });
});
