import { beforeEach, describe, expect, it, vi } from "vitest";
import { getContext } from "@/platform/context";

const ipc = vi.hoisted(() => ({ callDesktop: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...actual, callDesktop: ipc.callDesktop };
});

import { appActions } from "../appActions";

describe("input-method actions", () => {
  beforeEach(() => ipc.callDesktop.mockReset());

  it("forwards the plugin's HKL argument to the local desktop command", async () => {
    const action = appActions().find((a) => a.id === "inputMethod.switchToChinese");
    expect(action).toBeDefined();
    await action!.run({ ctx: getContext(), arg: "EN=0409,CN=08040804" });
    expect(ipc.callDesktop).toHaveBeenCalledWith("input_method_set", {
      language: "CN",
      englishLayout: "0409",
      chineseLayout: "08040804",
    });
  });

  it("forwards a partial HKL argument and leaves omitted layouts to discovery", async () => {
    const action = appActions().find((a) => a.id === "inputMethod.switchToEnglish");
    await action!.run({ ctx: getContext(), arg: "EN=0409" });
    expect(ipc.callDesktop).toHaveBeenCalledWith("input_method_set", {
      language: "EN",
      englishLayout: "0409",
      chineseLayout: "",
    });
  });

  it("uses the token-checked native action only for an internally associated navigation", async () => {
    const action = appActions().find((a) => a.id === "inputMethod.switchToChinese");
    await action!.run({ ctx: getContext(), arg: "EN=0409", inputOrderingNavigation: "7" });
    expect(ipc.callDesktop).toHaveBeenCalledWith("input_ordering_execute", {
      navigation: "7",
      action: "CN",
    });
  });

  it("uses the toggle command with an empty layout argument", async () => {
    const action = appActions().find((a) => a.id === "inputMethod.toggle");
    await action!.run({ ctx: getContext() });
    expect(ipc.callDesktop).toHaveBeenCalledWith("input_method_toggle", { englishLayout: "", chineseLayout: "" });
  });
});
