import { afterEach, describe, expect, it, vi } from "vitest";
import { monoFontFamily, quoteFontFamily, resolveMonoFont, uiFontFamily, wholePixelLetterSpacing } from "./fonts";

const BASE = "var(--font-mono)";

describe("monoFontFamily", () => {
  it.each([
    // #26: the default family names the bundled face, so it renders without a system install.
    // #2305: the installed family comes first, so its hinted outlines render like IDEA's.
    ["JetBrains Mono", "", `"JetBrains Mono", "JetBrains Mono Variable", ${BASE}`],
    ["", "", `"JetBrains Mono", "JetBrains Mono Variable", ${BASE}`],
    [undefined, "", `"JetBrains Mono", "JetBrains Mono Variable", ${BASE}`],
    ["JetBrains Mono", "PingFang SC", `"JetBrains Mono", "JetBrains Mono Variable", "PingFang SC", ${BASE}`],
    ["Inter", "", `"Inter", "Inter Variable", ${BASE}`],
    ["Fira Code", "Inter", `"Fira Code", "Inter", "Inter Variable", ${BASE}`],
    ["Inter", "JetBrains Mono", `"Inter", "Inter Variable", "JetBrains Mono", "JetBrains Mono Variable", ${BASE}`],
    ["inter", "jetbrains mono", `"Inter", "Inter Variable", "JetBrains Mono", "JetBrains Mono Variable", ${BASE}`],
    ["Fira Code", "", `"Fira Code", ${BASE}`],
    ['"Cascadia Code"', " Microsoft YaHei ", `"Cascadia Code", "Microsoft YaHei", ${BASE}`],
  ])("%j + fallback %j", (family, fallback, expected) => {
    expect(monoFontFamily(family, fallback, BASE)).toBe(expected);
  });

  it("always ends with the bundled stack, so a missing family never reaches the system default", () => {
    expect(monoFontFamily("Not Installed", "", '"JetBrains Mono Variable", monospace')).toBe(
      '"Not Installed", "JetBrains Mono Variable", monospace',
    );
  });
});

it("escapes CSS special characters without turning a family into a list", () => {
  expect(quoteFontFamily('A"B\\C,D')).toBe('"A\\22 B\\5c C,D"');
  expect(quoteFontFamily("A\nB")).toBe('"A\\a B"');
  expect(uiFontFamily("JetBrains Mono")).toContain('"JetBrains Mono Variable"');
  expect(uiFontFamily("Inter")).toContain('"Inter Variable"');
});

describe("uiFontFamily", () => {
  it.each([
    ["Inter", "", '"Inter", "Inter Variable", var(--ui-platform-fonts, var(--ui-system-fonts))'],
    [
      "JetBrains Mono",
      "",
      '"JetBrains Mono", "JetBrains Mono Variable", var(--ui-platform-fonts, var(--ui-system-fonts))',
    ],
    [' "PingFang SC" ', "", '"PingFang SC", var(--ui-platform-fonts, var(--ui-system-fonts))'],
    ["Inter", "思源黑体", '"Inter", "Inter Variable", "思源黑体", var(--ui-platform-fonts, var(--ui-system-fonts))'],
    ["Inter", " ", '"Inter", "Inter Variable", var(--ui-platform-fonts, var(--ui-system-fonts))'],
  ])("%j + %j", (family, fallback, expected) => {
    expect(uiFontFamily(family, fallback)).toBe(expected);
  });
});

describe("resolveMonoFont", () => {
  const terminal = {
    useEditorFont: true,
    fontFamily: "JetBrains Mono",
    fallbackFontFamily: "",
    fontSize: 13,
  };
  const editor = {
    fontFamily: "Fira Code",
    fallbackFont: "PingFang SC",
    fontSize: 16,
  };

  it("follows Editor › Font while Use editor font is on", () => {
    expect(resolveMonoFont(terminal, editor, BASE)).toEqual({
      family: `"Fira Code", "PingFang SC", ${BASE}`,
      size: 16,
    });
  });

  it("uses the terminal's own family, fallback and size when it is off", () => {
    expect(
      resolveMonoFont(
        {
          ...terminal,
          useEditorFont: false,
          fontFamily: "Hack",
          fallbackFontFamily: "Maple Mono NF CN",
          fontSize: 14,
        },
        editor,
        BASE,
      ),
    ).toEqual({ family: `"Hack", "Maple Mono NF CN", ${BASE}`, size: 14 });
  });

  it("prefers the terminal's fallback over the editor's while following the editor font", () => {
    expect(resolveMonoFont({ ...terminal, fallbackFontFamily: "Maple Mono NF CN" }, editor, BASE).family).toBe(
      `"Fira Code", "Maple Mono NF CN", ${BASE}`,
    );
  });

  it("falls back to the bundled family and 13px without settings", () => {
    expect(resolveMonoFont(undefined, undefined, BASE)).toEqual({
      family: `"JetBrains Mono", "JetBrains Mono Variable", ${BASE}`,
      size: 13,
    });
  });
});

describe("a chosen family that isn't installed", () => {
  afterEach(() => {
    vi.resetModules();
  });

  it("puts the bundled face before the fallback, so Latin text doesn't take the fallback's proportional letters", async () => {
    const fonts = await import("./fonts");
    // Before the native catalog loads nothing is known to be missing.
    expect(fonts.monoFontFamily("Fira Code", "PingFang SC", BASE)).toBe(`"Fira Code", "PingFang SC", ${BASE}`);
    fonts.noteInstalledFonts(["PingFang SC", "Menlo"]);
    expect(fonts.monoFontFamily("Fira Code", "PingFang SC", BASE)).toBe(
      `"Fira Code", "JetBrains Mono", "JetBrains Mono Variable", "PingFang SC", ${BASE}`,
    );
    // Installed, bundled and generic families keep the fallback right after them; so does no fallback.
    expect(fonts.monoFontFamily("menlo", "PingFang SC", BASE)).toBe(`"menlo", "PingFang SC", ${BASE}`);
    expect(fonts.monoFontFamily("Inter", "PingFang SC", BASE)).toBe(
      `"Inter", "Inter Variable", "PingFang SC", ${BASE}`,
    );
    expect(fonts.monoFontFamily("monospace", "PingFang SC", BASE)).toBe(`"monospace", "PingFang SC", ${BASE}`);
    expect(fonts.monoFontFamily("Fira Code", "", BASE)).toBe(`"Fira Code", ${BASE}`);
  });
});

describe("discovered Nerd Font fallbacks (#3723)", () => {
  afterEach(() => {
    vi.resetModules();
  });

  it("ranks full faces before their Mono variants, Propo last, without non-Nerd names", async () => {
    const fonts = await import("./fonts");
    expect(
      fonts.nerdFontFamilies([
        "Inter",
        "Maple Mono NF CN",
        "JetBrainsMono Nerd Font Mono",
        "CaskaydiaCove Nerd Font Propo",
        "JetBrainsMono Nerd Font",
        "Cascadia Code NF",
        "Symbols Nerd Font Mono",
      ]),
    ).toEqual([
      "Maple Mono NF CN",
      "JetBrainsMono Nerd Font",
      "Cascadia Code NF",
      "JetBrainsMono Nerd Font Mono",
      "Symbols Nerd Font Mono",
      "CaskaydiaCove Nerd Font Propo",
    ]);
    expect(fonts.nerdFontFamilies(["Inter", "Menlo", "NFsans"])).toEqual([]);
    expect(fonts.nerdFontFamilies(["Inter", "NF Sans Display"])).toEqual(["NF Sans Display"]);
  });

  it("feeds nerdFontFaces beyond the known list, deduped against it", async () => {
    const fonts = await import("./fonts");
    fonts.discoverNerdFonts(["Inter", "CaskaydiaCove Nerd Font", "Maple Mono NF CN", "JetBrainsMono Nerd Font Mono"]);
    const faces = fonts.nerdFontFaces();
    expect(faces.filter((face) => face.includes("CaskaydiaCove"))).toHaveLength(1);
    // Discovered faces join after every known one.
    expect(faces.indexOf('"Maple Mono NF CN"')).toBeGreaterThan(faces.indexOf('"CaskaydiaCove Nerd Font"'));
    expect(faces).toHaveLength(11);
  });

  it("lets terminalFont pick up discovered families once they land", async () => {
    const { terminalFont } = await import("../features/terminal/theme");
    const t = {
      useEditorFont: true,
      fontFamily: "JetBrains Mono",
      fontSize: 10,
      lineHeight: 1,
      fallbackFontFamily: "",
      columnWidth: 1,
    };
    const BASE = '"JetBrains Mono Variable", monospace';
    expect(terminalFont(t, { fontFamily: "JetBrains Mono", fontSize: 10 }, BASE).family).not.toContain("Maple");
    const fonts = await import("./fonts");
    fonts.discoverNerdFonts(["Maple Mono NF CN"]);
    const { family } = terminalFont(t, { fontFamily: "JetBrains Mono", fontSize: 10 }, BASE);
    expect(family.indexOf('"Maple Mono NF CN"')).toBeGreaterThan(family.indexOf('"Symbols Nerd Font"'));
    expect(family.endsWith(", monospace")).toBe(true);
  });

  it("uiIconFaces falls back to a discovered family, proportional faces first", async () => {
    const fonts = await import("./fonts");
    expect(fonts.uiIconFaces(["Inter", "Maple Mono NF CN", "Maple Mono NF Propo"])).toEqual(['"Maple Mono NF Propo"']);
    expect(fonts.uiIconFaces(["Inter", "Maple Mono NF CN"])).toEqual(['"Maple Mono NF CN"']);
    expect(fonts.uiIconFaces(["Inter", "Menlo"])).toEqual([]);
  });
});

describe("macOS user font resolver", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function resolver(available: boolean | "symbols" | "connected", os = "macos") {
    vi.resetModules();
    const invoke = vi.fn();
    vi.doMock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke }));
    vi.doMock("./osInfo", () => ({ guessOs: () => os }));
    const canvases: HTMLCanvasElement[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      const isConnected = () => this.isConnected;
      canvases.push(this);
      return {
        font: "",
        measureText(this: { font: string }, text: string) {
          const covered =
            available === true ||
            (available === "symbols" && text.includes("\uF418")) ||
            (available === "connected" && isConnected());
          return { width: covered && this.font.includes('"') ? 200 : 100 };
        },
      } as unknown as CanvasRenderingContext2D;
    });
    const registered: { family: string; descriptors: unknown }[] = [];
    vi.stubGlobal(
      "FontFace",
      class {
        constructor(
          public family: string,
          _bytes: ArrayBuffer,
          public descriptors: unknown,
        ) {
          registered.push(this);
        }
        load() {
          return Promise.resolve(this);
        }
      },
    );
    const load = vi.fn().mockResolvedValue([]);
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: { add: vi.fn(), delete: vi.fn(), load },
    });
    const header = new TextEncoder().encode(
      JSON.stringify([
        { weight: 400, style: "normal", offset: 0, length: 2 },
        { weight: 700, style: "normal", offset: 2, length: 2 },
        { weight: 400, style: "italic", offset: 4, length: 2 },
      ]),
    );
    const bundle = new Uint8Array(4 + header.length + 6);
    new DataView(bundle.buffer).setUint32(0, header.length, true);
    bundle.set(header, 4);
    invoke.mockResolvedValue(bundle.buffer);
    return {
      fonts: await import("./fonts"),
      invoke,
      registered,
      load,
      canvases,
    };
  }

  it("loads an unavailable family once across primary, fallback and UI, including regular/bold/italic", async () => {
    const { fonts, invoke, registered, load } = await resolver(false);
    const family = fonts.monoFontFamily("JetBrainsMono Nerd Font Mono");
    expect(family).toContain('"OpenIDEA User Font 0", "JetBrainsMono Nerd Font Mono"');
    fonts.uiFontFamily("jetbrainsmono nerd font mono");
    fonts.monoFontFamily("Inter", "JetBrainsMono Nerd Font Mono");
    await fonts.fontsLoaded(family, 14);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("user_font_data", {
      family: "JetBrainsMono Nerd Font Mono",
    });
    expect(registered.map((f) => f.descriptors)).toEqual([
      { weight: "400", style: "normal" },
      { weight: "700", style: "normal" },
      { weight: "400", style: "italic" },
    ]);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("uses available local/system families without reading font data", async () => {
    const { fonts, invoke } = await resolver(true);
    expect(fonts.uiFontFamily("Menlo")).toBe('"Menlo", var(--ui-platform-fonts, var(--ui-system-fonts))');
    fonts.monoFontFamily("Maple Mono NF CN");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("loads a UI fallback through the shared macOS user font resolver", async () => {
    const { fonts, invoke, registered } = await resolver(false);
    const family = fonts.uiFontFamily("Inter", "Maple Mono NF CN");
    expect(family).toBe(
      '"Inter", "Inter Variable", "OpenIDEA User Font 0", "Maple Mono NF CN", var(--ui-platform-fonts, var(--ui-system-fonts))',
    );
    expect(fonts.monoFontFamily("Inter", "Maple Mono NF CN")).toContain('"OpenIDEA User Font 0"');
    await fonts.fontsLoaded(family, 13);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("user_font_data", {
      family: "Maple Mono NF CN",
    });
    expect(registered).toHaveLength(3);
  });

  it("detects user fonts that WKWebView exposes only to connected canvases without loading bytes", async () => {
    const { fonts, invoke, canvases } = await resolver("connected");
    expect(fonts.fontAvailable("Maple Mono NF CN")).toBe(true);
    expect(fonts.familyFaces("Maple Mono NF CN")).toEqual(['"Maple Mono NF CN"']);
    expect(fonts.familyFaces("JetBrainsMono Nerd Font Mono")).toEqual(['"JetBrainsMono Nerd Font Mono"']);
    expect(invoke).not.toHaveBeenCalled();
    expect(canvases.length).toBeGreaterThan(0);
    expect(canvases.every((canvas) => canvas.hidden && !canvas.isConnected)).toBe(true);
  });

  it("removes the probe when a font is unavailable or canvas measurement fails", async () => {
    const { fonts, canvases } = await resolver(false);
    expect(fonts.fontAvailable("Unavailable")).toBe(false);
    expect(canvases.every((canvas) => !canvas.isConnected)).toBe(true);
    const remove = vi.spyOn(HTMLCanvasElement.prototype, "remove");
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => {
      throw new Error("Canvas unavailable");
    });
    expect(fonts.fontAvailable("Maple Mono NF CN")).toBe(true);
    expect(remove).toHaveBeenCalledOnce();
  });

  it("does not read a locally available symbol-only Nerd fallback", async () => {
    const { fonts, invoke } = await resolver("symbols");
    expect(fonts.familyFaces("Symbols Nerd Font Mono")).toEqual(['"Symbols Nerd Font Mono"']);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("loads only the first installed Nerd Font for UI icons, proportional faces first", async () => {
    const { fonts, invoke } = await resolver(false);
    const installed = ["Inter", "JetBrainsMono Nerd Font Mono", "jetbrainsmono nerd font propo"];
    expect(fonts.uiIconFaces(installed)).toEqual(['"OpenIDEA User Font 0"', '"JetBrainsMono Nerd Font Propo"']);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("user_font_data", {
      family: "JetBrainsMono Nerd Font Propo",
    });
    expect(fonts.uiIconFaces(["Inter", "Menlo"])).toEqual([]);
  });

  it("never reads bundled webfonts even before their CSS faces load", async () => {
    const { fonts, invoke } = await resolver(false);
    fonts.monoFontFamily("Inter");
    fonts.monoFontFamily("JetBrains Mono");
    fonts.uiFontFamily("Inter Variable");
    fonts.monoFontFamily("JetBrains Mono Variable");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does not read bundled faces or alter other platforms", async () => {
    const { fonts, invoke } = await resolver(false, "windows");
    fonts.monoFontFamily("Inter");
    fonts.monoFontFamily("JetBrains Mono");
    expect(fonts.uiFontFamily("User Font")).toBe('"User Font", var(--ui-platform-fonts, var(--ui-system-fonts))');
    expect(invoke).not.toHaveBeenCalled();
  });

  it("loads base64 user font bundles on non-macOS mobile clients when enabled", async () => {
    const { toBase64 } = await import("./base64");
    const { fonts, invoke, registered } = await resolver(false, "linux");
    const header = new TextEncoder().encode(JSON.stringify([{ weight: 400, style: "normal", offset: 0, length: 3 }]));
    const bytes = new Uint8Array(4 + header.length + 3);
    new DataView(bytes.buffer).setUint32(0, header.length, true);
    bytes.set(header, 4);
    bytes.set([7, 8, 9], 4 + header.length);
    invoke.mockResolvedValue(toBase64(bytes));

    fonts.setRemoteUserFonts(true, "desktop-a");
    const family = fonts.monoFontFamily("MesloLGM Nerd Font Mono");
    expect(family).toContain('"OpenIDEA User Font 0", "MesloLGM Nerd Font Mono"');
    await fonts.fontsLoaded(family, 13);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("user_font_data", { family: "MesloLGM Nerd Font Mono" });
    expect(registered.map((f) => f.descriptors)).toEqual([{ weight: "400", style: "normal" }]);
  });

  it("suppresses user_font_data even on iOS/macOS UA when the remote backend does not serve it", async () => {
    const { fonts, invoke } = await resolver(false, "macos");
    fonts.setRemoteUserFonts(false, "direct-host");
    expect(fonts.familyFaces("MesloLGM Nerd Font Mono")).toEqual(['"MesloLGM Nerd Font Mono"']);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("waits for the desktop catalog and fetches only one installed Nerd Font in remote mode", async () => {
    const { fonts, invoke } = await resolver(false, "linux");
    fonts.setRemoteUserFonts(true, "desktop-a");

    fonts.uiIconFaces();
    expect(fonts.nerdFontFaces().every((face) => !face.includes("OpenIDEA User Font"))).toBe(true);
    expect(invoke).not.toHaveBeenCalled();

    // Once the desktop catalog arrives, only the first installed Nerd Font is fetched.
    const installed = [
      "Inter",
      "MesloLGS Nerd Font Propo",
      "MesloLGM Nerd Font",
      "MesloLGS Nerd Font",
      "FiraCode Nerd Font",
    ];
    fonts.discoverNerdFonts(installed);
    fonts.noteInstalledFonts(installed);
    const faces = fonts.nerdFontFaces();
    expect(fonts.uiIconFaces(installed)).toEqual(faces);
    expect(faces).toEqual(['"OpenIDEA User Font 0"', '"MesloLGS Nerd Font"']);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("user_font_data", { family: "MesloLGS Nerd Font" });

    // Families absent from the desktop catalog skip user_font_data altogether.
    expect(fonts.familyFaces("Not On Desktop")).toEqual(['"Not On Desktop"']);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("retries after transient remote errors and resets cached aliases when switching desktops", async () => {
    const { fonts, invoke } = await resolver(false, "linux");
    fonts.setRemoteUserFonts(true, "desktop-a");
    invoke.mockRejectedValueOnce({ kind: "unavailable", message: "disconnected" });

    const first = fonts.monoFontFamily("MesloLGM Nerd Font Mono");
    await fonts.fontsLoaded(first, 13);
    expect(invoke).toHaveBeenCalledTimes(1);

    // Evicted after transient error: next call retries.
    const second = fonts.monoFontFamily("MesloLGM Nerd Font Mono");
    await fonts.fontsLoaded(second, 13);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(second).toContain('"OpenIDEA User Font 1"');

    // Switching to another desktop clears cached entries and allocates a fresh alias.
    fonts.setRemoteUserFonts(true, "desktop-b");
    const third = fonts.monoFontFamily("MesloLGM Nerd Font Mono");
    await fonts.fontsLoaded(third, 13);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(third).toContain('"OpenIDEA User Font 2"');
  });
});

describe("bundled mono face on Linux (#5770)", () => {
  afterEach(() => {
    vi.doUnmock("./osInfo");
    vi.resetModules();
    document.documentElement.style.removeProperty("--font-mono");
  });

  async function onLinux() {
    vi.resetModules();
    vi.doMock("./osInfo", () => ({ guessOs: () => "linux" }));
    return import("./fonts");
  }

  it("names only the bundled face until the system lists JetBrains Mono, as fontconfig may alias the name", async () => {
    const fonts = await onLinux();
    expect(fonts.monoFontFamily("JetBrains Mono", "", BASE)).toBe(`"JetBrains Mono Variable", ${BASE}`);
    fonts.installMonoStack();
    expect(document.documentElement.style.getPropertyValue("--font-mono")).toBe(
      '"JetBrains Mono Variable", ui-monospace, monospace',
    );

    fonts.noteInstalledFonts(["DejaVu Sans Mono", "JetBrains Mono"]);
    expect(fonts.monoFontFamily("JetBrains Mono", "", BASE)).toBe(
      `"JetBrains Mono", "JetBrains Mono Variable", ${BASE}`,
    );
    expect(document.documentElement.style.getPropertyValue("--font-mono")).toBe("");

    fonts.noteInstalledFonts(["DejaVu Sans Mono", "Noto Sans CJK SC"]);
    expect(fonts.monoFontFamily("", "", BASE)).toBe(`"JetBrains Mono Variable", ${BASE}`);
  });
});

describe("wholePixelLetterSpacing", () => {
  afterEach(() => vi.restoreAllMocks());

  function mockAdvance(advance: (text: string) => number) {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () =>
        ({
          font: "",
          measureText: (text: string) => ({ width: advance(text) }),
        }) as unknown as CanvasRenderingContext2D,
    );
  }

  it("rounds a monospaced advance down to whole device pixels", () => {
    const advance = 7.6171875;
    mockAdvance((text) => text.length * advance);
    expect(wholePixelLetterSpacing("Cascadia Code", "", 13, 1.25)).toBeCloseTo(-0.417188, 5);
    expect(wholePixelLetterSpacing("Cascadia Code", "", 13, 1)).toBeCloseTo(-0.617188, 5);
    expect(wholePixelLetterSpacing("Cascadia Code", "", 0, 1.25)).toBeNull();
  });

  it("matches IDEA's whole-pixel widths for Cascadia Code at 125% (13, 14, 16, 20px)", () => {
    // Cascadia Code's advance is 1200/2048 em; IDEA's integer metrics on Windows give 7.2, 8, 8.8, 11.2 CSS px.
    const ratio = 1200 / 2048;
    // Re-mock per size: the mock advance depends on the font size passed to canvas.font.
    const measured = (size: number) => {
      mockAdvance((text) => text.length * ratio * size);
      const spacing = wholePixelLetterSpacing("Cascadia Code", "", size, 1.25)!;
      return Number((ratio * size + spacing).toFixed(4));
    };
    expect([measured(13), measured(14), measured(16), measured(20)]).toEqual([7.2, 8, 8.8, 11.2]);
  });

  it("keeps a width reported a hair below a whole device pixel", () => {
    const advance = 7.199999;
    mockAdvance((text) => text.length * advance);
    const spacing = wholePixelLetterSpacing("JetBrains Mono", "", 12, 1.25)!;
    expect(advance + spacing).toBeCloseTo(7.2, 5);
  });

  it("leaves proportional stacks alone and gives no extra spacing to exact widths", () => {
    mockAdvance((text) => text.length * (text.includes("W") ? 10 : 6));
    expect(wholePixelLetterSpacing("Inter", "", 13, 1.25)).toBeNull();
    mockAdvance((text) => text.length * 8);
    expect(wholePixelLetterSpacing("JetBrains Mono", "", 13, 1.25)).toBe(0);
  });
});
