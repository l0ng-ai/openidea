import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const script = fs.readFileSync(path.resolve(process.cwd(), "public/splash-icon.js"), "utf8");

interface FakeLogo {
  src: string;
  bundled: string;
  style: { visibility: string };
  getAttribute(name: string): string | null;
  addEventListener(type: string, listener: () => void): void;
  error(): void;
}

interface Options {
  png: string | null;
  reject?: boolean;
  windowKind?: string;
  /** Whether the app has seen a custom icon before. */
  known?: boolean;
}

function run({ png, reject = false, windowKind, known = true }: Options) {
  const logos: FakeLogo[] = ["bundled.svg"].map((bundled) => {
    const errorHandlers: Array<() => void> = [];
    return {
      src: bundled,
      bundled,
      style: { visibility: "visible" },
      getAttribute(name) {
        return name === "src" ? bundled : null;
      },
      addEventListener(type, listener) {
        if (type === "error") errorHandlers.push(listener);
      },
      error() {
        errorHandlers.forEach((handler) => handler());
      },
    };
  });
  const invoke = vi.fn(async (cmd: string) => {
    expect(cmd).toBe("app_icon_preview");
    if (reject) throw new Error("unavailable");
    return png;
  });
  const localStorage = { getItem: (key: string) => (known && key === "openidea.customAppIcon" ? "1" : null) };
  const window = { __TAURI_INTERNALS__: { invoke }, localStorage, setTimeout, clearTimeout };
  const document = {
    documentElement: { dataset: windowKind ? { window: windowKind } : {} },
    querySelectorAll: (selector: string) => (selector === "img.splash-logo" ? logos : []),
  };
  new Function("window", "document", script)(window, document);
  return { logos, invoke };
}

async function settled(logos: FakeLogo[]) {
  await vi.waitFor(() => {
    for (const logo of logos) expect(logo.style.visibility).toBe("");
  });
}

describe("startup splash app icon", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("replaces the bundled logo with the stored app icon", async () => {
    const { logos, invoke } = run({ png: "Y3VzdG9t" });
    expect(logos[0]!.style.visibility).toBe("hidden");
    await settled(logos);
    expect(invoke).toHaveBeenCalledWith("app_icon_preview");
    expect(logos[0]!.src).toBe("data:image/png;base64,Y3VzdG9t");
  });

  it("leaves the bundled logo when no custom icon is stored", async () => {
    const { logos } = run({ png: null });
    await settled(logos);
    expect(logos[0]!.src).toBe("bundled.svg");
  });

  it("shows the bundled logo right away when no custom icon was ever set", () => {
    const { logos, invoke } = run({ png: null, known: false });
    expect(invoke).not.toHaveBeenCalled();
    expect(logos[0]!.style.visibility).toBe("visible");
  });

  it("does nothing in a settings window, where the splash logo is hidden", () => {
    const { logos, invoke } = run({ png: "Y3VzdG9t", windowKind: "settings" });
    expect(invoke).not.toHaveBeenCalled();
    expect(logos[0]!.src).toBe("bundled.svg");
    expect(logos[0]!.style.visibility).toBe("visible");
  });

  it("shows the bundled logo again after an unavailable command and when the image fails", async () => {
    const rejected = run({ png: null, reject: true });
    await settled(rejected.logos);
    expect(rejected.logos[0]!.src).toBe("bundled.svg");

    const failed = run({ png: "bm90LWEtcG5n" });
    await settled(failed.logos);
    expect(failed.logos[0]!.src).toBe("data:image/png;base64,bm90LWEtcG5n");
    failed.logos[0]!.error();
    expect(failed.logos[0]!.src).toBe("bundled.svg");
  });
});
