import { readFileSync } from "node:fs";
import { useMemo } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAction } from "@/platform/actions";
import { ContextMenuHost, hideContextMenu } from "@/ui";
import { CLEAR_COLOR, _setSchemeSource, resolvedAttribute } from "@/platform/colorScheme";
import { setLocale } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { usePlugins } from "@/features/plugins/store";
import { addContributedScheme, pluginSchemeRef, useContributedSchemes } from "@/platform/themes";
import { DEFAULT_SETTINGS } from "../model/schema";
import { SCHEME_SUBPAGES, languagePageId } from "../pages/editor/colorSchemeMeta";
import editorStyles from "../pages/editor/Editor.module.css";
import { openSettings, stage, stagedValue, useSettingsDialog } from "../model/staging";
import { PageContext } from "../components/context";
import { COLOR_SCHEME_PAGES } from "../pages/editor/colorScheme";
import { preloadBuiltinPage } from "../pages/lazyPage";

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  save: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  ask: vi.fn(),
  confirm: vi.fn(),
  error: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open, save: mocks.save }));
vi.mock("@/workbench/messages", () => ({ ask: mocks.ask, confirm: mocks.confirm, showError: mocks.error }));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return { ...actual, commands: { ...actual.commands, fsReadText: mocks.read, fsReplaceFileBytes: mocks.write } };
});
const value = (key: string) => stagedValue(useSettingsDialog.getState(), "global", `editor.${key}`);
const run = (name: string) =>
  act(async () => {
    await executeAction(`editor.colorScheme.${name}`);
  });
function SchemePage({ id }: { id: string }) {
  const page = COLOR_SCHEME_PAGES.find((p) => p.id === id)!;
  const Page = page.component!;
  const value = useMemo(() => ({ pageId: id, scope: "project" as const }), [id]);
  return (
    <PageContext.Provider value={value}>
      <Page />
    </PageContext.Provider>
  );
}
const schemePage = (id: string) =>
  render(
    <>
      <SchemePage id={id} />
      <ContextMenuHost />
    </>,
  );
const chooseSchemeAction = async (label: string, locale = "en") => {
  fireEvent.click(screen.getByRole("button", { name: locale === "en" ? "Show Scheme Actions" : "显示方案操作" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: label }));
};

beforeAll(() => preloadBuiltinPage("editor.colorScheme"));
beforeEach(() => {
  vi.resetAllMocks();
  hideContextMenu();
  mocks.open.mockResolvedValue("/schemes/forest.icls");
  mocks.save.mockResolvedValue("/schemes/export.icls");
  mocks.read.mockResolvedValue({
    status: "ok",
    data: readFileSync("src/platform/__fixtures__/colorSchemes/forest.icls", "utf8"),
  });
  mocks.write.mockResolvedValue({ status: "ok", data: null });
  useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS), project: null });
  openSettings("editor.colorScheme");
});

describe("scheme actions", () => {
  beforeEach(() => schemePage("editor.colorScheme"));
  it("offers the scheme actions from the gear menu", async () => {
    fireEvent.click(screen.getByRole("button", { name: "Show Scheme Actions" }));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
      "Import…",
      "Export…",
      "Restore",
    ]);
    expect(screen.getByRole("menuitem", { name: "Restore" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("menuitem", { name: "Delete…" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Import…" }));
    await waitFor(() => expect(value("colorScheme")).toMatch(/^custom-/));
  });
  it("imports and selects in global scope, exports and confirms deletion", async () => {
    await run("import");
    const id = value("colorScheme") as string;
    expect(id).toMatch(/^custom-/);
    expect(screen.getByRole("status")).toHaveTextContent("Applied 16 values; skipped 2");
    expect(Object.values(useSettingsDialog.getState().staged).every((s) => s.scope === "global")).toBe(true);
    await run("export");
    expect(mocks.write).toHaveBeenCalledWith("/schemes/export.icls", expect.any(String));
    expect(
      new TextDecoder().decode(Uint8Array.from(atob(mocks.write.mock.calls[0]![1]), (c) => c.charCodeAt(0))),
    ).toContain('name="Forest &amp; Moss"');
    mocks.confirm.mockResolvedValueOnce(false);
    await run("delete");
    expect(value("colorScheme")).toBe(id);
    mocks.confirm.mockResolvedValueOnce(true);
    await run("delete");
    expect(value("colorScheme")).toBe("theme-default");
    expect(value("customSchemes")).toEqual({});
  });

  it("accepts file paths from action callers and keeps the same import/export flow", async () => {
    await act(async () => {
      await executeAction("editor.colorScheme.import", "/chosen/custom.icls");
    });
    expect(mocks.open).not.toHaveBeenCalled();
    expect(mocks.read).toHaveBeenCalledWith("/chosen/custom.icls");
    expect(value("colorScheme")).toMatch(/^custom-/);
    await act(async () => {
      await executeAction("editor.colorScheme.export", "/chosen/custom-export.icls");
    });
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.write).toHaveBeenCalledWith("/chosen/custom-export.icls", expect.any(String));
  });

  it("supports cancel, keep both and overwrite collisions", async () => {
    await run("import");
    const first = value("colorScheme");
    mocks.ask.mockResolvedValueOnce({ button: "cancel" });
    await run("import");
    expect(value("colorScheme")).toBe(first);
    mocks.ask.mockResolvedValueOnce({ button: "both" });
    await run("import");
    expect(Object.values(value("customSchemes") as Record<string, { name: string }>).map((s) => s.name)).toEqual([
      "Forest & Moss",
      "Forest & Moss (2)",
    ]);
    act(() =>
      stage("editor.colorScheme", "global", "editor.colorOverrides", {
        [first as string]: { keyword: { foreground: "#ff0000" } },
      }),
    );
    mocks.ask.mockResolvedValueOnce({ button: "overwrite" });
    await run("import");
    expect(value("colorScheme")).toBe(first);
    expect(value("colorOverrides")).toEqual({});
    expect(Object.keys(value("customSchemes") as object)).toHaveLength(2);
  });

  it("shows a malformed-file error without staging any changes", async () => {
    mocks.read.mockResolvedValueOnce({ status: "ok", data: '<scheme name="bad">' });
    await run("import");
    await waitFor(() =>
      expect(mocks.error).toHaveBeenCalledWith("Import Scheme", expect.stringContaining("Invalid .icls color scheme")),
    );
    expect(useSettingsDialog.getState().staged).toEqual({});
  });

  it("offers .xml scheme files in the chooser and imports one (#2714)", async () => {
    mocks.open.mockResolvedValueOnce("/downloads/Material Darker.xml");
    mocks.read.mockResolvedValueOnce({
      status: "ok",
      data: readFileSync("src/platform/__fixtures__/colorSchemes/material-darker.xml", "utf8"),
    });
    await run("import");
    expect(mocks.open).toHaveBeenCalledWith({
      multiple: false,
      filters: [{ name: "IntelliJ Color Scheme", extensions: ["icls", "xml"] }],
    });
    expect(value("colorScheme")).toMatch(/^custom-/);
    expect(screen.getByRole("status")).toHaveTextContent("Applied 13 values; skipped 2");
    const schemes = value("customSchemes") as Record<string, { name: string }>;
    expect(Object.values(schemes).some((s) => s.name === "Material Darker")).toBe(true);
  });

  it("names a scheme without a name attribute after its file (#2714)", async () => {
    mocks.open.mockResolvedValueOnce("/downloads/one-dark-wrapped.xml");
    mocks.read.mockResolvedValueOnce({
      status: "ok",
      data: readFileSync("src/platform/__fixtures__/colorSchemes/one-dark-wrapped.xml", "utf8"),
    });
    await run("import");
    const schemes = value("customSchemes") as Record<string, { name: string }>;
    expect(Object.values(schemes).some((s) => s.name === "one-dark-wrapped")).toBe(true);
  });
});

describe("python scheme attributes", () => {
  it("groups Python attributes as PyCharm does", () => {
    schemePage("editor.colorScheme.python");
    const tree = screen.getByRole("tree", { name: "Color scheme attributes" });
    // The tree virtualizes; a collapsed group renders before its siblings, so a group near
    // the top is enough to prove grouping, and expanding it shows its leaves.
    expect(within(tree).getByRole("treeitem", { name: "Functions" })).toBeInTheDocument();
    for (const flat of ["Byte string", "F-string", "Method call"])
      expect(within(tree).queryByRole("treeitem", { name: flat })).toBeNull();
    const functions = within(tree).getByRole("treeitem", { name: "Functions" });
    act(() => fireEvent.mouseDown(within(functions).getByText("Functions").previousElementSibling!, { button: 0 }));
    expect(within(tree).getByRole("treeitem", { name: "Method call" })).toBeInTheDocument();
  });

  it("selects Python docstring tags and keywords from their preview", () => {
    schemePage("editor.colorScheme.python");
    const preview = screen.getByLabelText("Color scheme preview");
    const tag = preview.querySelector('code span[style*="--syn-python-docstring-tag"]')!;
    expect(tag).toHaveTextContent("param");
    act(() => fireEvent.click(tag));
    expect(screen.getByRole("treeitem", { name: "Tag", selected: true })).toBeInTheDocument();
    const keyword = preview.querySelector('code span[style*="--syn-python-docstring-keyword"]')!;
    expect(keyword).toHaveTextContent("x");
    act(() => fireEvent.click(keyword));
    expect(screen.getByRole("treeitem", { name: "Keyword", selected: true })).toBeInTheDocument();
  });
});

describe("Julia scheme attributes", () => {
  it("previews Julia roles and selects their independently scoped attributes", () => {
    schemePage("editor.colorScheme.julia");
    const preview = screen.getByLabelText("Color scheme preview");
    act(() => fireEvent.click(preview.querySelector('span[style*="--syn-function-call"]')!));
    expect(screen.getByRole("treeitem", { name: "Function call", selected: true })).toBeInTheDocument();
    act(() => fireEvent.click(preview.querySelector('span[style*="--syn-type"]')!));
    expect(screen.getByRole("treeitem", { name: "Class name", selected: true })).toBeInTheDocument();
    act(() => fireEvent.click(within(preview).getByText("@show")));
    expect(screen.getByRole("treeitem", { name: "Metadata", selected: true })).toBeInTheDocument();
  });
});

describe("C/C++ scheme attributes", () => {
  it("previews C++ namespaces and standard-library symbols on their own page", () => {
    expect(languagePageId("C/C++")).toBe("editor.colorScheme.c-cpp");
    schemePage("editor.colorScheme.c-cpp");
    const preview = screen.getByLabelText("Color scheme preview");
    act(() => fireEvent.click(within(preview).getByText("app")));
    expect(screen.getByRole("treeitem", { name: "Package reference", selected: true })).toBeInTheDocument();
    act(() => fireEvent.click(within(preview).getByText("cout")));
    expect(screen.getByRole("treeitem", { name: "Predefined symbol", selected: true })).toBeInTheDocument();
    act(() => fireEvent.click(within(preview).getByText("size_t")));
    expect(screen.getByRole("treeitem", { name: "Predefined type", selected: true })).toBeInTheDocument();
  });
});

describe("doc comment scheme attributes", () => {
  it.each([
    ["en", "Doc comment", "Tag", "Tag value", "Markup"],
    ["zh", "文档注释", "标签", "标签值", "标记"],
  ])("groups, previews, edits and resets doc attributes in %s", async (locale, group, tag, valueName, markup) => {
    await act(async () => {
      await setLocale(locale);
    });
    try {
      act(() => stage("editor.colorScheme", "global", "editor.colorScheme", "dark"));
      schemePage("editor.colorScheme.language-defaults");
      const preview = screen.getByLabelText(locale === "en" ? "Color scheme preview" : "配色方案预览");
      for (const [sample, label, id] of [
        ["@param", tag, "docCommentTag"],
        ["id", valueName, "docCommentTagValue"],
        ["<b>", markup, "docCommentMarkup"],
      ]) {
        act(() => fireEvent.click(within(preview).getByText(sample!)));
        expect(screen.getAllByRole("treeitem", { name: group })).toHaveLength(1);
        expect(screen.getByRole("treeitem", { name: label, selected: true })).toBeInTheDocument();
        act(() => fireEvent.click(screen.getByRole("checkbox", { name: locale === "en" ? "Bold" : "粗体" })));
        act(() => fireEvent.click(screen.getByRole("checkbox", { name: locale === "en" ? "Italic" : "斜体" })));
        expect(value("colorOverrides")).toMatchObject({ dark: { [id!]: { bold: true, italic: true } } });
      }
      await chooseSchemeAction(locale === "en" ? "Restore" : "恢复", locale === "en" ? "en" : "zh");
      expect(value("colorOverrides")).toEqual({});
    } finally {
      await act(async () => {
        await setLocale("en");
      });
    }
  });
});

describe("Go scheme attributes", () => {
  it("translates the attribute tree and preview selection in Chinese", async () => {
    await act(async () => {
      await setLocale("zh");
    });
    try {
      schemePage("editor.colorScheme.go");
      expect(screen.getByRole("treeitem", { name: "标识符" })).toBeInTheDocument();
      const preview = screen.getByLabelText("配色方案预览");
      act(() => fireEvent.click(within(preview).getByText("fmt")));
      expect(screen.getByRole("treeitem", { name: "包引用" })).toHaveAttribute("aria-selected", "true");
    } finally {
      await act(async () => {
        await setLocale("en");
      });
    }
  });

  it("selects package references from the preview, inherits defaults and restores overrides", async () => {
    act(() => {
      stage("editor.colorScheme", "global", "editor.colorScheme", "dark");
      stage("editor.colorScheme", "global", "editor.colorOverrides", {
        dark: { packageReference: { foreground: "#139839" } },
      });
    });
    schemePage("editor.colorScheme.go");
    const preview = screen.getByLabelText("Color scheme preview");
    act(() => fireEvent.click(within(preview).getByText("fmt")));
    expect(screen.getByRole("treeitem", { name: "Package reference" })).toHaveAttribute("aria-selected", "true");
    expect(preview.style.getPropertyValue("--syn-namespace")).toBe("#139839");

    act(() => fireEvent.click(screen.getByRole("checkbox", { name: "Bold" })));
    expect(value("colorOverrides")).toEqual({
      dark: { packageReference: { foreground: "#139839" }, "go.packageReference": { bold: true } },
    });
    expect(preview.style.getPropertyValue("--syn-go-package-bold")).toBe("var(--fw-code-bold, 700)");

    await chooseSchemeAction("Restore");
    expect(value("colorOverrides")).toEqual({});
    expect(screen.getByRole("checkbox", { name: "Bold" })).not.toBeChecked();
  });
});

describe("scheme attribute state", () => {
  beforeEach(() => schemePage("editor.colorScheme.language-defaults"));
  it("lets Doc comment text turn off font styles inherited from imported block comments (#9781)", async () => {
    mocks.read.mockResolvedValueOnce({
      status: "ok",
      data: `<scheme name="Docs"><attributes>
        <option name="DEFAULT_BLOCK_COMMENT"><value><option name="FONT_TYPE" value="1"/></value></option>
      </attributes></scheme>`,
    });
    await run("import");
    const id = value("colorScheme") as string;
    const preview = screen.getByLabelText("Color scheme preview");
    fireEvent.click(within(preview).getByText("doc comment"));
    const bold = screen.getByRole("checkbox", { name: "Bold" });
    expect(bold).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Italic" })).not.toBeChecked();
    fireEvent.click(bold);
    expect(value("colorOverrides")).toEqual({ [id]: { docComment: { bold: false } } });
    fireEvent.click(bold);
    expect(value("colorOverrides")).toEqual({});
  });

  it("shows and clears inherited italics for static symbols (#4493)", () => {
    act(() => stage("editor.colorScheme", "global", "editor.colorScheme", "dark"));

    const preview = screen.getByLabelText("Color scheme preview");
    act(() => fireEvent.click(preview.querySelector('span[style*="--syn-static-italic"]')!));

    const italic = screen.getByRole("checkbox", { name: "Italic" });
    expect(italic).toBeChecked();

    act(() => fireEvent.click(italic));
    expect(italic).not.toBeChecked();
    expect(preview.style.getPropertyValue("--syn-static-italic")).toBe("normal");
    expect(value("colorOverrides")).toEqual({ dark: { staticSymbol: { italic: false } } });
  });

  it("shows a followed plugin theme's comment style and saves clearing it (#7453)", () => {
    _setSchemeSource(readFileSync("src/styles/tokens.css", "utf8"));
    const theme = {
      id: "one",
      name: "Plugin One",
      kind: "dark" as const,
      tokens: { "--syn-comment": "#5c6370", "--syn-comment-style": "italic" },
    };
    try {
      act(() => {
        usePlugins.setState({ activeTheme: { pluginId: "p", theme } });
        stage("editor.colorScheme", "global", "editor.colorScheme", "theme-default");
      });
      expect(screen.getByText("Follows the IDE theme: currently Plugin One.")).toBeInTheDocument();
      const preview = screen.getByLabelText("Color scheme preview");
      expect(preview.style.getPropertyValue("--syn-comment-style")).toBe("italic");
      act(() => fireEvent.click(preview.querySelector('span[style*="--syn-comment-italic"]')!));
      expect(screen.getByRole("textbox", { name: "Foreground hex" })).toHaveValue("#5c6370");
      const italic = screen.getByRole("checkbox", { name: "Italic" });
      expect(italic).toBeChecked();
      act(() => fireEvent.click(italic));
      expect(value("colorOverrides")).toEqual({ dark: { lineComment: { italic: false } } });
      expect(preview.style.getPropertyValue("--syn-comment-style")).toBe("normal");

      // An explicitly chosen scheme replaces the plugin theme's colours, in the editor and here.
      act(() => stage("editor.colorScheme", "global", "editor.colorScheme", "dark"));
      expect(preview.style.getPropertyValue("--syn-comment")).not.toBe("#5c6370");
    } finally {
      usePlugins.setState({ activeTheme: null });
      _setSchemeSource("");
    }
  });

  it("selects a theme plugin's editor scheme and exports its colours", async () => {
    _setSchemeSource(readFileSync("src/styles/tokens.css", "utf8"));
    const id = pluginSchemeRef("mi.ayu", "ayu-dark");
    try {
      act(() => {
        addContributedScheme({
          id,
          label: "Ayu Dark",
          kind: "dark",
          origin: "Ayu",
          tokens: { "--syn-keyword": "#ff8f40", "--bg-island": "#10141c" },
        });
        stage("editor.colorScheme", "global", "editor.colorScheme", id);
      });
      expect(screen.getByRole("textbox", { name: "Foreground hex" })).toHaveValue("#ff8f40");
      const preview = screen.getByLabelText("Color scheme preview");
      expect(preview.style.getPropertyValue("--syn-keyword")).toBe("#ff8f40");
      // A theme ships it: it is not an imported scheme to delete.
      fireEvent.click(screen.getByRole("button", { name: "Show Scheme Actions" }));
      await screen.findByRole("menuitem", { name: "Export…" });
      expect(screen.queryByRole("menuitem", { name: "Delete…" })).not.toBeInTheDocument();
      await run("export");
      const exported = String(mocks.write.mock.calls.at(-1)?.[1] ?? "");
      // fsReplaceFileBytes takes base64 bytes.
      expect(Buffer.from(exported, "base64").toString("utf8")).toContain("ff8f40");
    } finally {
      useContributedSchemes.setState({ schemes: [] });
      _setSchemeSource("");
    }
  });

  it("shows the red-green colours the editor uses and the setting behind them (#3851)", () => {
    _setSchemeSource(readFileSync("src/styles/tokens.css", "utf8"));
    try {
      act(() => {
        stage("editor.colorScheme", "global", "editor.colorScheme", "dark");
        stage("appearance", "global", "appearance.redGreenVision", true);
      });
      expect(screen.getByRole("textbox", { name: "Foreground hex" })).toHaveValue("#597cc2");
      const preview = screen.getByLabelText("Color scheme preview");
      expect(preview.style.getPropertyValue("--syn-keyword")).toBe("#597cc2");
      act(() => fireEvent.click(screen.getByRole("button", { name: "Appearance settings" })));
      expect(useSettingsDialog.getState().pageId).toBe("appearance");
    } finally {
      _setSchemeSource("");
    }
  });

  it("shows checked attributes and inherited colours from the selected scheme", () => {
    act(() => {
      stage("editor.colorScheme", "global", "editor.customSchemes", {
        "custom-test": {
          name: "Test",
          parent: "dark",
          attributes: {
            keyword: {
              foreground: "#139839",
              bold: true,
              italic: false,
              effect: "wave",
              effectColor: "#abcdef",
            },
          },
        },
      });
      stage("editor.colorScheme", "global", "editor.colorScheme", "custom-test");
    });

    expect(screen.getByRole("checkbox", { name: "Bold" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Italic" })).not.toBeChecked();
    expect(screen.getByRole("textbox", { name: "Foreground hex" })).toHaveValue("#139839");
    expect(screen.getByRole("checkbox", { name: "Effect style" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Effect" })).toHaveTextContent("Underwaved");
    expect(screen.getByRole("textbox", { name: "Effects hex" })).toHaveValue("#abcdef");
  });

  it("offers IntelliJ's bold underscored and dotted line effects", () => {
    act(() => fireEvent.click(screen.getByRole("checkbox", { name: "Effect style" })));
    act(() => fireEvent.click(screen.getByRole("button", { name: "Effect" })));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      "Underscored",
      "Bold underscored",
      "Underwaved",
      "Strikeout",
      "Dotted line",
    ]);
    act(() => fireEvent.click(screen.getByRole("option", { name: "Dotted line" })));
    expect(Object.values(value("colorOverrides") as object)).toEqual([{ keyword: { effect: "boldDotted" } }]);
  });

  it("selects an empty background and clears it back to the scheme state", () => {
    const background = screen.getByRole("checkbox", { name: "Background" });
    act(() => fireEvent.click(background));

    expect(background).toBeChecked();
    expect(screen.getByRole("textbox", { name: "Background hex" })).toHaveValue("#808080");
    expect(Object.values(value("colorOverrides") as object)).toEqual([{ keyword: { background: "#808080" } }]);

    act(() => fireEvent.click(background));

    expect(background).not.toBeChecked();
    expect(screen.queryByRole("textbox", { name: "Background hex" })).not.toBeInTheDocument();
    expect(value("colorOverrides")).toEqual({});
    expect(useSettingsDialog.getState().staged["global|editor.colorOverrides"]).toBeUndefined();
  });

  it("clears a background inherited from the selected scheme", () => {
    act(() => {
      stage("editor.colorScheme", "global", "editor.customSchemes", {
        "custom-test": {
          name: "Test",
          parent: "dark",
          attributes: { keyword: { background: "#2b2d30" } },
        },
      });
      stage("editor.colorScheme", "global", "editor.colorScheme", "custom-test");
    });

    const background = screen.getByRole("checkbox", { name: "Background" });
    expect(background).toBeChecked();
    expect(background).toBeEnabled();
    expect(screen.getByRole("textbox", { name: "Background hex" })).toHaveValue("#2b2d30");

    act(() => fireEvent.click(background));
    expect(background).not.toBeChecked();
    expect(screen.queryByRole("textbox", { name: "Background hex" })).not.toBeInTheDocument();
    expect(Object.values(value("colorOverrides") as object)).toEqual([{ keyword: { background: CLEAR_COLOR } }]);

    act(() => fireEvent.click(background));
    expect(background).toBeChecked();
    expect(screen.getByRole("textbox", { name: "Background hex" })).toHaveValue("#2b2d30");
    expect(value("colorOverrides")).toEqual({});
  });

  it("removes an effect override when the scheme value is selected again", () => {
    act(() => {
      stage("editor.colorScheme", "global", "editor.customSchemes", {
        "custom-test": {
          name: "Test",
          parent: "dark",
          attributes: { keyword: { effect: "wave", effectColor: "#abcdef" } },
        },
      });
      stage("editor.colorScheme", "global", "editor.colorScheme", "custom-test");
    });

    const effects = screen.getByRole("checkbox", { name: "Effects" });
    act(() => fireEvent.click(effects));
    expect(value("colorOverrides")).not.toEqual({});

    act(() => fireEvent.click(effects));
    expect(effects).toBeChecked();
    expect(value("colorOverrides")).toEqual({});
    expect(useSettingsDialog.getState().staged["global|editor.colorOverrides"]).toBeUndefined();
  });

  it("clears a newly selected effect back to an unmodified state", () => {
    const effects = screen.getByRole("checkbox", { name: "Effects" });
    expect(effects).not.toBeChecked();

    act(() => fireEvent.click(effects));
    expect(effects).toBeChecked();
    expect(value("colorOverrides")).not.toEqual({});

    act(() => fireEvent.click(effects));
    expect(effects).not.toBeChecked();
    expect(value("colorOverrides")).toEqual({});
    expect(useSettingsDialog.getState().staged["global|editor.colorOverrides"]).toBeUndefined();
  });
});

describe("Console Colors (#2698)", () => {
  it("lists ANSI colours and selects Red from the preview", () => {
    act(() => stage("editor.colorScheme", "global", "editor.colorScheme", "dark"));
    schemePage("editor.colorScheme.console-colors");
    const tree = screen.getByRole("tree", { name: "Color scheme attributes" });
    expect(within(tree).getByRole("treeitem", { name: "Console background" })).toBeInTheDocument();
    expect(within(tree).getByRole("treeitem", { name: "Red" })).toBeInTheDocument();
    const preview = screen.getByLabelText("Color scheme preview");
    act(() => fireEvent.click(within(preview).getByText(/^red\s*$/)));
    expect(screen.getByRole("treeitem", { name: "Red", selected: true })).toBeInTheDocument();
  });
});

describe("Diff & Merge colors", () => {
  // The three-pane preview is registered by the VCS feature's editor kind, absent in this
  // isolated settings test, so drive the attribute tree directly.
  const expand = (tree: HTMLElement, group: string) => {
    const row = within(tree).getByRole("treeitem", { name: group });
    act(() => fireEvent.mouseDown(within(row).getByText(group).previousElementSibling!, { button: 0 }));
  };

  it("groups change types and the folded wave, and overrides the stripe", () => {
    act(() => stage("editor.colorScheme", "global", "editor.colorScheme", "dark"));
    schemePage("editor.colorScheme.diff-and-merge");
    const tree = screen.getByRole("tree", { name: "Color scheme attributes" });
    expect(within(tree).getByRole("treeitem", { name: "Changed lines" })).toBeInTheDocument();
    expect(within(tree).getByRole("treeitem", { name: "Folded unchanged fragments" })).toBeInTheDocument();
    expand(tree, "Changed lines");
    act(() => fireEvent.click(within(tree).getByRole("treeitem", { name: "Changed" })));
    act(() => fireEvent.click(screen.getByRole("checkbox", { name: "Error stripe mark" })));
    const stripe = screen.getByRole("textbox", { name: "Error stripe mark hex" });
    act(() => fireEvent.change(stripe, { target: { value: "#ff4081" } }));
    expect(value("colorOverrides")).toEqual({ dark: { diffChanged: { errorStripeColor: "#ff4081" } } });
    const preview = screen.getByLabelText("Color scheme preview");
    expect(preview.style.getPropertyValue("--diff-modified-stripe")).toBe("#ff4081");
  });

  it("shows IntelliJ's default wave colours for Islands Dark and Light", () => {
    _setSchemeSource(readFileSync("src/styles/tokens.css", "utf8"));
    try {
      // Both Islands themes give the wave its own colour independent of --fg-subtle.
      expect(resolvedAttribute("dark", "diffSeparatorWave").foreground).toBe("#555555");
      expect(resolvedAttribute("light", "diffSeparatorWave").foreground).toBe("#d0d0d0");
      act(() => stage("editor.colorScheme", "global", "editor.colorScheme", "dark"));
      schemePage("editor.colorScheme.diff-and-merge");
      const tree = screen.getByRole("tree", { name: "Color scheme attributes" });
      expect(within(tree).getByRole("treeitem", { name: "Folded unchanged fragments" })).toBeInTheDocument();
    } finally {
      _setSchemeSource("");
    }
  });
});

describe("Database colors (#11741)", () => {
  it("lists Null data and Alternating row color, with a scheme's defaults, and sets their backgrounds", () => {
    _setSchemeSource(readFileSync("src/styles/tokens.css", "utf8"));
    try {
      act(() => stage("editor.colorScheme", "global", "editor.colorScheme", "dark"));
      schemePage("editor.colorScheme.database");
      const tree = screen.getByRole("tree", { name: "Color scheme attributes" });
      expect(
        within(tree)
          .getAllByRole("treeitem")
          .map((item) => item.textContent),
      ).toEqual(["Null data", "Alternating row color"]);

      act(() => fireEvent.click(within(screen.getByLabelText("Color scheme preview")).getAllByText("<null>")[0]!));
      expect(within(tree).getByRole("treeitem", { name: "Null data", selected: true })).toBeInTheDocument();
      expect(screen.getByRole("checkbox", { name: "Italic" })).toBeChecked();
      expect(screen.getByRole("textbox", { name: "Foreground hex" })).toHaveValue("#8c8f95");
      expect(screen.getByRole("checkbox", { name: "Background" })).not.toBeChecked();
      act(() => fireEvent.click(screen.getByRole("checkbox", { name: "Background" })));
      act(() =>
        fireEvent.change(screen.getByRole("textbox", { name: "Background hex" }), { target: { value: "#5a4a00" } }),
      );
      expect(value("colorOverrides")).toEqual({ dark: { dbNull: { background: "#5a4a00" } } });

      act(() =>
        fireEvent.mouseDown(within(tree).getByRole("treeitem", { name: "Alternating row color" }), { button: 0 }),
      );
      expect(screen.getByRole("checkbox", { name: "Foreground" })).toBeDisabled();
      const stripe = screen.getByRole("textbox", { name: "Background hex" });
      expect(stripe).toHaveValue("#1f2024");
      act(() => fireEvent.change(stripe, { target: { value: "#223344" } }));
      expect(value("colorOverrides")).toEqual({
        dark: { dbNull: { background: "#5a4a00" }, dbRowStripe: { background: "#223344" } },
      });
    } finally {
      _setSchemeSource("");
    }
  });
});

describe("Git colors", () => {
  it("groups inline blame and project view attributes and overrides the preview", () => {
    act(() => stage("editor.colorScheme", "global", "editor.colorScheme", "dark"));
    schemePage("editor.colorScheme.git");
    const tree = screen.getByRole("tree", { name: "Color scheme attributes" });
    expect(within(tree).getByRole("treeitem", { name: "Editor inline blame" })).toBeInTheDocument();
    expect(within(tree).getByRole("treeitem", { name: "Project View" })).toBeInTheDocument();
    const preview = screen.getByLabelText("Color scheme preview");
    act(() => fireEvent.click(within(preview).getByText(/^Kitov/)));
    expect(screen.getByRole("treeitem", { name: "Author", selected: true })).toBeInTheDocument();
    act(() => fireEvent.click(screen.getByRole("checkbox", { name: "Foreground" })));
    expect(value("colorOverrides")).toEqual({ dark: { gitBlameAuthor: { foreground: "#808080" } } });
    expect(preview.style.getPropertyValue("--git-blame-author")).toBe("#808080");
  });

  it("selects a project view branch colour from the preview suffix", () => {
    act(() => stage("editor.colorScheme", "global", "editor.colorScheme", "dark"));
    schemePage("editor.colorScheme.git");
    const preview = screen.getByLabelText("Color scheme preview");
    act(() => fireEvent.click(within(preview).getByText("feature/login")));
    expect(screen.getByRole("treeitem", { name: "Local branch decoration", selected: true })).toBeInTheDocument();
  });

  it("lets a project view branch decoration be set bold and italic (#3385)", () => {
    act(() => stage("editor.colorScheme", "global", "editor.colorScheme", "dark"));
    schemePage("editor.colorScheme.git");
    const preview = screen.getByLabelText("Color scheme preview");
    act(() => fireEvent.click(within(preview).getByText("feature/login")));
    const bold = screen.getByRole("checkbox", { name: "Bold" });
    expect(bold).toBeEnabled();
    act(() => fireEvent.click(bold));
    expect(value("colorOverrides")).toEqual({ dark: { gitLocalBranch: { bold: true } } });
  });
});

describe("preview token hover outline", () => {
  it("hugs the token text in every preview, leaving edge whitespace outside", () => {
    // Samples keep spaces inside coloured segments ("import ", '    """', blame suffixes).
    // The hover outline must wrap only the visible token, never those edge spaces.
    const clickable = editorStyles.clickable!;
    const tokenCore = editorStyles.tokenCore!;
    let edgeWhitespace = 0;
    const javaCores: string[] = [];
    for (const page of SCHEME_SUBPAGES) {
      // Diff & Merge paints editor diff lines through CodeMirror and has no hover outline.
      if (page.id === "editor.colorScheme.diff-and-merge") continue;
      const { container } = schemePage(page.id);
      const preview = container.querySelector('[aria-label="Color scheme preview"]')!;
      for (const token of preview.querySelectorAll(`.${clickable}`)) {
        const full = token.textContent ?? "";
        const core = full.trim();
        const box = Array.from(token.children).find((el) => el.classList.contains(tokenCore));
        if (!core) {
          expect(box, `${page.title}: ${JSON.stringify(full)}`).toBeUndefined();
          continue;
        }
        if (core !== full) edgeWhitespace++;
        expect(box, `${page.title}: ${JSON.stringify(full)}`).toBeDefined();
        expect(box!.textContent, page.title).toBe(core);
        expect(box!.textContent, page.title).not.toMatch(/^\s|\s$/);
        // Keywords and operators are separate lexical tokens: "public class" is two keywords and
        // the space between them belongs to neither outline.
        const style = token.getAttribute("style") ?? "";
        if (/--syn-(keyword|punct)/.test(style)) {
          expect(box!.textContent, `${page.title}: ${JSON.stringify(full)}`).not.toMatch(/\s/);
        }
        if (page.id === "editor.colorScheme.java") javaCores.push(box!.textContent ?? "");
      }
      cleanup();
    }
    expect(edgeWhitespace).toBeGreaterThan(0);
    expect(javaCores).toEqual(expect.arrayContaining(["public", "class"]));
    expect(javaCores).not.toContain("public class");
  });
});

describe("language-scoped comment inheritance", () => {
  it("reflects Language Defaults italic override on JavaScript and TypeScript comments", () => {
    _setSchemeSource(readFileSync("src/styles/tokens.css", "utf8"));
    try {
      act(() => {
        stage("editor.colorScheme", "global", "editor.colorScheme", "light");
        stage("editor.colorScheme", "global", "editor.colorOverrides", {
          light: { lineComment: { italic: false } },
        });
      });
      schemePage("editor.colorScheme.javascript-and-typescript");
      const preview = screen.getByLabelText("Color scheme preview");
      act(() => fireEvent.click(preview.querySelector('span[style*="--syn-comment-style"]')!));
      expect(screen.getByRole("checkbox", { name: "Italic" })).not.toBeChecked();
    } finally {
      _setSchemeSource("");
    }
  });
});
