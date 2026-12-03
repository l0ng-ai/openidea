import { afterEach, describe, expect, it } from "vitest";
import { useProject } from "./project";
import { isHiddenLanguage, visibleLanguages } from "./hiddenLanguages";

const settings = (hiddenLanguages: string[]) =>
  useProject.setState({ settings: { files: { hiddenLanguages } } as never });

const initial = useProject.getState();
afterEach(() => useProject.setState(initial));

describe("hidden languages", () => {
  it("hides only the listed languages", () => {
    settings(["java", "rust"]);
    expect(isHiddenLanguage("java")).toBe(true);
    expect(isHiddenLanguage("rust")).toBe(true);
    expect(isHiddenLanguage("python")).toBe(false);
  });

  it("hides nothing without the setting", () => {
    useProject.setState({ settings: null });
    expect(isHiddenLanguage("java")).toBe(false);
  });

  it("filters menus down to the visible languages, keeping order", () => {
    settings(["java"]);
    const langs = [
      { id: "python", name: "Python" },
      { id: "java", name: "Java" },
      { id: "rust", name: "Rust" },
    ];
    expect(visibleLanguages(langs)).toEqual([
      { id: "python", name: "Python" },
      { id: "rust", name: "Rust" },
    ]);
    // The input list is not modified.
    expect(langs).toHaveLength(3);
  });

  it("returns a copy when nothing is hidden", () => {
    settings([]);
    const langs = [{ id: "python", name: "Python" }];
    const out = visibleLanguages(langs);
    expect(out).toEqual(langs);
    expect(out).not.toBe(langs);
  });
});
