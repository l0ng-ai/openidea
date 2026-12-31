import { afterEach, describe, expect, it, vi } from "vitest";
import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { vueLanguage } from "@/editor/core/cm/vue";
import type { CssVariable } from "@/platform/ipc";
import { setInvokeRoute } from "@/platform/tauriCore";
import { lspDoc } from "./lsp";
import {
  cssVariableAt,
  cssVariablePrefix,
  cssVariableSource,
  swatchColor,
  variableHoverMarkdown,
  variableOptions,
} from "./cssVariables";

const at = (path: string, line: number) => ({
  path,
  range: { start: { line, col: 2 }, end: { line, col: 6 } },
  uri: null,
});
const v = (name: string, value: string | null, path: string, line = 0): CssVariable => ({
  name,
  value,
  location: at(path, line),
});

describe("var() completion context", () => {
  it("answers inside var( with the name typed so far", () => {
    expect(cssVariablePrefix(".a { color: var(")).toBe("");
    expect(cssVariablePrefix(".a { color: var( --ac")).toBe("--ac");
    expect(cssVariablePrefix("  margin: calc(var(-")).toBe("-");
    expect(cssVariablePrefix(".a { color: var(--a) ")).toBeNull();
    expect(cssVariablePrefix(".a { color: avar(")).toBeNull();
    expect(cssVariablePrefix(".a { color: re")).toBeNull();
  });

  it("finds the var(--name) under a column", () => {
    const line = "  border: 1px solid var(--line, red) var(--x);";
    expect(cssVariableAt(line, line.indexOf("--line") + 2)).toEqual({ name: "--line", from: 24, to: 30 });
    expect(cssVariableAt(line, line.indexOf("--x") + 3)?.name).toBe("--x");
    expect(cssVariableAt(line, 3)).toBeNull();
    expect(cssVariableAt("  --line: red;", 4)).toBeNull();
  });
});

describe("cssVariableSource", () => {
  const projectVars = [v("--own", "8px", "/p/App.vue"), v("--project", "#2563eb", "/p/theme.scss")];
  let calls = 0;

  afterEach(() => {
    setInvokeRoute(null);
    vi.unstubAllGlobals();
  });

  function sourceAt(marked: string, language = "vue") {
    const pos = marked.indexOf("|");
    const path = `/p/App.${language}`;
    const state = EditorState.create({
      doc: marked.replace("|", ""),
      extensions: [
        language === "vue" ? vueLanguage() : [],
        lspDoc.of({ doc: 1, path, language, uiMode: language, readOnly: false }),
      ],
    });
    calls = 0;
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    setInvokeRoute((cmd) => {
      if (cmd !== "web_css_variables") return Promise.resolve(null);
      calls++;
      return Promise.resolve(projectVars);
    });
    return cssVariableSource(new CompletionContext(state, pos, true));
  }

  it.each([
    ["scoped scss", `<style scoped lang="scss">\n.a { color: var(--|); }\n</style>`],
    ["less", `<style lang="less">\n.a { color: var(--|); }\n</style>`],
    ["plain style", `<style>\n.a { color: var(--|); }\n</style>`],
  ])("offers project vars in a Vue %s block with existing priority", async (_name, style) => {
    const res = await sourceAt(`<template><div /></template>\n${style}`);
    expect(res?.options.map(({ label, boost }) => ({ label, boost }))).toEqual([
      { label: "--own", boost: 10 },
      { label: "--project", boost: 0 },
    ]);
    expect(calls).toBe(1);
  });

  it.each([
    ["template attribute", `<template><div style="color: var(--|);" /></template>`],
    ["script", `<script setup lang="ts">\nconst value = "var(--|)";\n</script>`],
    ["style tag attribute", `<style data-var="var(--|)">\n.a {}\n</style>`],
    ["nested template style", `<template><style>.a { color: var(--|); }</style></template>`],
  ])("does not offer project vars in Vue %s", async (_name, doc) => {
    expect(await sourceAt(doc)).toBeNull();
    expect(calls).toBe(0);
  });

  it.each(["css", "scss", "less"])("keeps standalone %s completion", async (language) => {
    const res = await sourceAt(".a { color: var(--|); }\n", language);
    expect(res?.options.map((o) => o.label)).toEqual(["--own", "--project"]);
    expect(calls).toBe(1);
  });
});

describe("custom property options", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("lists each name once, the document's own declaration first and boosted", () => {
    vi.stubGlobal("CSS", { supports: (_p: string, value: string) => /^#|^rgb/.test(value) });
    const options = variableOptions(
      [
        v("--bg", "#fff", "/p/a.css"),
        v("--bg", "#000", "/p/theme/dark.css"),
        v("--gap", "4px 8px", "/p/theme/light.css"),
        v("--ring", "var(--bg)", "/p/theme/light.css"),
      ],
      "/p/a.css",
    );
    expect(options).toEqual([
      { label: "--bg", type: "variable", boost: 10, typeText: "#fff", swatch: "#fff" },
      { label: "--gap", type: "variable", boost: 0, typeText: "4px 8px" },
      { label: "--ring", type: "variable", boost: 0, typeText: "var(--bg)" },
    ]);
  });

  it("shows a swatch only for color values", () => {
    vi.stubGlobal("CSS", { supports: () => true });
    expect(swatchColor("red !important")).toBe("red");
    expect(swatchColor("var(--bg)")).toBeNull();
    expect(swatchColor("inherit")).toBeNull();
    expect(swatchColor(null)).toBeNull();
    vi.stubGlobal("CSS", { supports: () => false });
    expect(swatchColor("4px")).toBeNull();
  });

  it("hovers every declaration of the name with its file", () => {
    const vars = [v("--bg", "#fff", "/p/theme/light.css", 1), v("--bg", "#000", "/p/theme/dark.css", 4)];
    expect(variableHoverMarkdown("--bg", vars)).toBe(
      "```css\n--bg: #fff; /* light.css:2 */\n--bg: #000; /* dark.css:5 */\n```",
    );
    expect(variableHoverMarkdown("--fg", vars)).toBeNull();
  });
});
