import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const setSmoothScrolling = vi.fn(async (_enabled: boolean) => ({ status: "ok", data: null }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: { ...real.commands, windowSetSmoothScrolling: setSmoothScrolling },
  };
});

const listen = vi.spyOn(document, "addEventListener");

/** The module remembers what it sent, so each test loads its own copy. */
async function load(os: string) {
  unload();
  vi.resetModules();
  const { usePlatform } = await import("@/platform/platformInfo");
  usePlatform.setState({ os });
  const { applyAppearanceOptions } = await import("../appearanceRuntime");
  const { validateSettings } = await import("../model/schema");
  return (appearance: Record<string, unknown> = {}) => applyAppearanceOptions(validateSettings({ appearance }));
}

/** Takes the pointer listeners of the copies loaded so far off the document. */
function unload() {
  for (const [type, listener, options] of listen.mock.calls) document.removeEventListener(type, listener, options);
  listen.mockClear();
}

const sent = () => setSmoothScrolling.mock.calls.map(([enabled]) => enabled);

function hover(selector: string) {
  document.querySelector(selector)!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
}

beforeEach(() => {
  setSmoothScrolling.mockClear();
  document.body.innerHTML = `
    <div id="editor"></div>
    <div class="xterm"><div id="terminal"></div></div>
    <canvas id="device" data-wheel-steps=""></canvas>`;
});

afterEach(() => {
  unload();
  document.body.innerHTML = "";
  delete document.documentElement.dataset.reduceMotion;
});

describe("Smooth scrolling", () => {
  it.each(["linux", "macos"])("applies the setting on %s, once per change", async (os) => {
    const apply = await load(os);
    apply();
    apply();
    apply({ smoothScrolling: false });
    expect(sent()).toEqual([true, false]);
  });

  it("leaves the wheel to the web view on Windows", async () => {
    (await load("windows"))();
    hover("#terminal");
    expect(sent()).toEqual([]);
  });

  it("keeps whole wheel steps over a terminal and a device preview on macOS", async () => {
    (await load("macos"))();
    hover("#editor");
    hover("#terminal");
    hover("#device");
    hover("#editor");
    expect(sent()).toEqual([true, false, true]);
  });

  it("notices a terminal that opened under a still pointer at the first wheel event", async () => {
    (await load("macos"))();
    document.querySelector("#terminal")!.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 11 }));
    expect(sent()).toEqual([true, false]);
  });

  it("isn't turned back on by the end of a scroll in the view the pointer left", async () => {
    (await load("macos"))();
    hover("#terminal");
    document.querySelector("#editor")!.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 1 }));
    expect(sent()).toEqual([true, false]);
  });

  it("stays off wherever the pointer goes when the setting is off", async () => {
    (await load("macos"))({ smoothScrolling: false });
    hover("#terminal");
    hover("#editor");
    expect(sent()).toEqual([false]);
  });

  it("follows Reduce motion on macOS only", async () => {
    const mac = await load("macos");
    mac({ reduceMotion: true });
    hover("#editor");
    mac({ reduceMotion: false });
    expect(sent()).toEqual([false, true]);

    setSmoothScrolling.mockClear();
    (await load("linux"))({ reduceMotion: true });
    expect(sent()).toEqual([true]);
  });
});
