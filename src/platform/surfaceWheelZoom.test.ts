import { expect, it, vi } from "vitest";
import { useProject } from "./project";
import { installSurfaceWheelZoom } from "./surfaceWheelZoom";

it("only registers a blocking wheel listener while wheel zoom is enabled", () => {
  const host = document.createElement("div");
  const add = vi.spyOn(host, "addEventListener");
  const remove = vi.spyOn(host, "removeEventListener");
  const settings = useProject.getState().settings;
  useProject.setState({ settings: null });
  const enable = () => useProject.setState({ settings: { editor: { general: { wheelZoom: true } } } as never });
  const dispose = installSurfaceWheelZoom(host, vi.fn());
  try {
    expect(add).not.toHaveBeenCalled();
    enable();
    enable();
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith("wheel", expect.any(Function), { capture: true, passive: false });
    useProject.setState({ settings: null });
    expect(remove).toHaveBeenCalledWith("wheel", add.mock.calls[0]![1], true);
  } finally {
    dispose();
    useProject.setState({ settings });
  }
});
