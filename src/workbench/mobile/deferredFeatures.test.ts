import { afterEach, describe, expect, it, vi } from "vitest";
import { useFormFactor } from "@/platform/formFactor";
import { setDeferredFeatures, startDeferredFeatures } from "./deferredFeatures";

describe("deferred phone features", () => {
  afterEach(() => useFormFactor.setState({ formFactor: "desktop", touch: false }));

  it("waits on a phone until a tool window asks", () => {
    useFormFactor.setState({ formFactor: "phone", touch: true });
    const activate = vi.fn();
    setDeferredFeatures(activate);
    expect(activate).not.toHaveBeenCalled();
    startDeferredFeatures("terminal");
    expect(activate).toHaveBeenCalledWith("terminal");
  });

  it("starts every feature for the desktop workbench of a tablet or Samsung DeX", () => {
    useFormFactor.setState({ formFactor: "desktop", touch: false });
    const activate = vi.fn();
    setDeferredFeatures(activate);
    expect(activate).toHaveBeenCalledExactlyOnceWith();
  });

  it("starts every feature once when a phone joins a desktop", () => {
    useFormFactor.setState({ formFactor: "phone", touch: true });
    const activate = vi.fn();
    setDeferredFeatures(activate);
    useFormFactor.setState({ formFactor: "tablet", touch: true });
    useFormFactor.setState({ formFactor: "desktop", touch: false });
    expect(activate).toHaveBeenCalledExactlyOnceWith();
  });
});
