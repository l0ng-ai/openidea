import { afterEach, describe, expect, it, vi } from "vitest";
import { getContext } from "./context";
import { classifyFormFactor, installFormFactor, useFormFactor } from "./formFactor";

describe("classifyFormFactor", () => {
  it("is desktop with a fine pointer, whatever the size", () => {
    expect(classifyFormFactor(false, 390, 844)).toEqual({
      formFactor: "desktop",
      touch: false,
    });
  });

  it("tells a phone from a tablet by the touch window's size", () => {
    expect(classifyFormFactor(true, 390, 844).formFactor).toBe("phone");
    expect(classifyFormFactor(true, 844, 390).formFactor).toBe("phone");
    expect(classifyFormFactor(true, 1180, 820)).toEqual({
      formFactor: "tablet",
      touch: true,
    });
    // iPad Slide Over / narrow split view
    expect(classifyFormFactor(true, 375, 1000).formFactor).toBe("phone");
  });
});

describe("installFormFactor", () => {
  const listeners = new Set<() => void>();
  let coarse = false;
  let anyFine = false;
  let anyHover = false;
  const win = Object.assign(Object.create(window) as Window, {
    innerWidth: 390,
    innerHeight: 844,
    matchMedia: (query: string) => ({
      get matches() {
        const media: Record<string, boolean> = {
          "(pointer: coarse)": coarse,
          "(any-pointer: fine)": anyFine,
          "(any-hover: hover)": anyHover,
        };
        return query.split(" and ").every((part) => media[part]);
      },
      addEventListener: (_: string, f: () => void) => listeners.add(f),
      removeEventListener: (_: string, f: () => void) => listeners.delete(f),
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  const root = document.createElement("html");
  afterEach(() => {
    coarse = anyFine = anyHover = false;
    useFormFactor.setState({ formFactor: "desktop", touch: false }, true);
  });

  it("mirrors the form factor on the root, the store and the context keys, and follows pointer changes", () => {
    const uninstall = installFormFactor(win, root);
    expect(root.dataset.formFactor).toBe("desktop");
    expect(root.hasAttribute("data-touch")).toBe(false);

    coarse = true;
    for (const f of listeners) f();
    expect(root.dataset.formFactor).toBe("phone");
    expect(root.hasAttribute("data-touch")).toBe(true);
    expect(useFormFactor.getState()).toEqual({
      formFactor: "phone",
      touch: true,
    });
    expect(getContext()).toMatchObject({ formFactor: "phone", touch: true });

    uninstall();
    expect(listeners.size).toBe(0);
  });

  it("switches a large touch screen (tablet / DeX) to desktop when a hovering mouse connects", () => {
    const large = Object.defineProperties(Object.create(win) as Window, {
      innerWidth: { value: 1180 },
      innerHeight: { value: 820 },
    });
    coarse = true;
    anyFine = true;
    const uninstall = installFormFactor(large, root);
    expect(useFormFactor.getState()).toEqual({ formFactor: "tablet", touch: true });
    expect(root.hasAttribute("data-touch")).toBe(true);

    anyHover = true;
    for (const f of listeners) f();
    expect(useFormFactor.getState()).toEqual({ formFactor: "desktop", touch: false });

    anyHover = false;
    for (const f of listeners) f();
    expect(useFormFactor.getState()).toEqual({ formFactor: "tablet", touch: true });
    uninstall();
  });

  it("keeps the phone layout on narrow touch screens and Android phones even with a hovering pointer", () => {
    coarse = anyFine = anyHover = true;
    const uninstallCoarse = installFormFactor(win, root);
    expect(useFormFactor.getState()).toEqual({ formFactor: "phone", touch: true });
    uninstallCoarse();

    const agent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue(
        "Mozilla/5.0 (Linux; Android 15; 24129PN74C) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36",
      );
    coarse = false;
    anyFine = anyHover = true;
    const uninstallAndroid = installFormFactor(win, root);
    try {
      expect(useFormFactor.getState()).toEqual({ formFactor: "phone", touch: true });
    } finally {
      uninstallAndroid();
      agent.mockRestore();
    }
  });

  it("keeps the project switcher and phone tabs on iPhone even with a hovering pointer", () => {
    const agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (iPhone; CPU iPhone OS)");
    coarse = anyFine = anyHover = true;
    const uninstall = installFormFactor(win, root);
    try {
      expect(useFormFactor.getState()).toEqual({ formFactor: "phone", touch: true });
    } finally {
      uninstall();
      agent.mockRestore();
    }
  });
});
