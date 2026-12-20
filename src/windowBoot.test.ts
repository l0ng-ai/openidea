import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { usePlatform } from "@/platform/platformInfo";

// The real guard, told the window is in full screen.
vi.mock("./workbench/fullscreenEscape", async (importOriginal) => {
  const real = await importOriginal<typeof import("./workbench/fullscreenEscape")>();
  return { installFullscreenEscapeGuard: (target?: Window) => real.installFullscreenEscapeGuard(target, () => true) };
});

const escape = (target: EventTarget, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e.defaultPrevented;
};

beforeAll(async () => {
  const { installCommonWindowBoot } = await import("./windowBoot");
  await installCommonWindowBoot();
  usePlatform.setState({ os: "macos" });
});
afterEach(() => document.body.replaceChildren());

describe("installCommonWindowBoot in full screen", () => {
  it("keeps every window in full screen on an Escape nothing handles, not only project windows", () => {
    expect(escape(document.body)).toBe(true);
  });

  it("leaves an input method's Escape in a text field alone", () => {
    const input = document.body.appendChild(document.createElement("input"));
    expect(escape(input, { keyCode: 229 })).toBe(false);
  });
});
