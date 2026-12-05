import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CssVariable } from "@/platform/ipc";
import { resolveVarColor, varLocations, varSwatches, varsByName } from "./varColors";

// The browser decides whether a resolved value is a color; tests stub it deterministically.
beforeEach(() => vi.stubGlobal("CSS", { supports: (_p: string, value: string) => /^#|^red|^oklch/.test(value) }));
afterEach(() => vi.unstubAllGlobals());

const v = (name: string, value: string | null): CssVariable => ({
  name,
  value,
  location: { path: "/p/tokens.css", range: { start: { line: 0, col: 0 }, end: { line: 0, col: name.length + 2 } } },
});

const vars = [
  v("--surface", "#003aa9"),
  v("--ref", "var(--surface)"),
  v("--fallback", "var(--missing, red)"),
  v("--nested-fallback", "var(--missing, var(--surface))"),
  v("--cycle-a", "var(--cycle-b)"),
  v("--cycle-b", "var(--cycle-a)"),
  v("--self", "var(--self)"),
  v("--not-color", "4px"),
  v("--modern", "oklch(0.7 0.1 200)"),
  v("--bang", "red !important"),
];
const byName = varsByName(vars);

describe("varsByName", () => {
  it("keeps the first declaration of a name, skipping null values", () => {
    const map = varsByName([v("--x", "#111111"), v("--x", "#222222"), v("--y", null)]);
    expect(map.get("--x")).toBe("#111111");
    expect(map.has("--y")).toBe(false);
  });
});

describe("resolveVarColor", () => {
  it("follows var() references across files with fallbacks", () => {
    expect(resolveVarColor("--surface", byName)).toBe("#003aa9");
    expect(resolveVarColor("--ref", byName)).toBe("#003aa9");
    expect(resolveVarColor("--fallback", byName)).toBe("red");
    expect(resolveVarColor("--nested-fallback", byName)).toBe("#003aa9");
    expect(resolveVarColor("--bang", byName)).toBe("red !important");
  });

  it("fails on cycles, missing names and depth without throwing", () => {
    expect(resolveVarColor("--cycle-a", byName)).toBeNull();
    expect(resolveVarColor("--self", byName)).toBeNull();
    expect(resolveVarColor("--missing", byName)).toBeNull();
  });
});

describe("varSwatches", () => {
  it("shows one swatch per var() usage that resolves to a color, in source order", () => {
    expect(varSwatches("background: var(--ref);", byName)).toEqual([
      { from: 12, to: 22, title: "var(--ref) = #003aa9", fill: "#003aa9" },
    ]);
  });

  it("skips unresolvable members and keeps resolvable fallbacks", () => {
    expect(varSwatches("color: var(--cycle-a, var(--surface));", byName).map((s) => s.title)).toEqual([
      "var(--surface) = #003aa9",
    ]);
    expect(varSwatches("grid-area: var(--not-color); color: var(--modern);", byName).map((s) => s.fill)).toEqual([
      "oklch(0.7 0.1 200)",
    ]);
  });

  it("shows no swatch on lines without var() usages", () => {
    expect(varSwatches("color: red;", byName)).toEqual([]);
    expect(varSwatches("color: var(--not-color);", byName)).toEqual([]);
    expect(varSwatches("--declared-here: var(--surface);", byName)).toHaveLength(1);
  });
});

describe("varLocations", () => {
  it("points each swatch at the declaration whose value it shows", () => {
    const own = { ...v("--x", "#111111"), location: { ...v("--x", "").location, path: "/p/own.css" } };
    const decls = [v("--x", null), own, v("--x", "#222222")];
    const locations = varLocations(decls);
    expect(locations.get("--x")?.path).toBe("/p/own.css");
    expect(varSwatches("color: var(--x);", varsByName(decls), locations)[0]?.target?.path).toBe("/p/own.css");
  });
});
