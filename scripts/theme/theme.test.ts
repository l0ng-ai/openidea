import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  convertIcls,
  convertIntellijTheme,
  ICLS_ATTRIBUTES,
  ICLS_COLORS,
  intellijThemePackage,
  pluginManifest,
  UI_KEYS,
} from "../../src/features/plugins/intellijTheme.ts";
import { referenceMarkdown, stripJsonComments, themeTokenGroups, tokenSets, withReference } from "./tokens.ts";

const read = (p: string) => readFileSync(p, "utf8");
const css = read("src/styles/tokens.css");
const groups = themeTokenGroups(css);
const sets = tokenSets(groups);
// The Harbor Night theme, where new themes start (`openidea-plugin new --template theme`).
const TEMPLATE = "crates/ide-host/src/bin/openidea-plugin/theme-template";
const themeSrc = read(`${TEMPLATE}/themes/harbor-night.theme.json`);
const schemeSrc = read(`${TEMPLATE}/themes/harbor-night.scheme.json`);
const theme = JSON.parse(stripJsonComments(themeSrc)) as { id: string; kind: string; tokens: Record<string, string> };
const scheme = JSON.parse(stripJsonComments(schemeSrc)) as { tokens: Record<string, string> };

const sorted = (xs: Iterable<string>) => [...xs].sort();

describe("theme token reference", () => {
  it("reads every variable of the Islands Light block, grouped", () => {
    const lightBlock = /:root\[data-theme="light"\] \{([\s\S]*?)\n\}/.exec(css)![1]!;
    const declared = new Set([...lightBlock.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]!));
    expect(sorted([...sets.ui, ...sets.scheme])).toEqual(sorted(declared));
    expect(groups.map((g) => g.title)).toEqual(
      expect.arrayContaining(["surfaces", "syntax", "editor", "ANSI palette"]),
    );
    expect(sets.scheme.every((t) => !sets.ui.includes(t))).toBe(true);
  });

  it("requires a section comment for every chunk of the light block", () => {
    const bad = ':root { --a: #000; }\n:root[data-theme="light"] {\n  /* ok */\n  --a: #fff;\n\n  --b: #fff;\n}';
    expect(() => themeTokenGroups(bad)).toThrow(/--b .*section comment/);
  });

  it("is current in plugins/themes.md (run pnpm gen:theme-docs)", () => {
    const doc = read("plugins/themes.md");
    expect(withReference(doc, referenceMarkdown(groups))).toBe(doc);
  });
});

describe("theme plugin template", () => {
  it("sets every UI token in the theme file and every editor token in the scheme file", () => {
    // A failure here means tokens.css gained (or lost) a themeable token:
    // add it to crates/ide-host/src/bin/openidea-plugin/theme-template/themes/*.json, then run pnpm gen:theme-docs.
    expect(sorted(Object.keys(theme.tokens))).toEqual(sorted(sets.ui));
    expect(sorted(Object.keys(scheme.tokens))).toEqual(sorted(sets.scheme));
  });

  it("groups tokens under the section comments of tokens.css", () => {
    for (const g of groups) {
      const src = g.scheme ? schemeSrc : themeSrc;
      const heading = `// ${g.title.charAt(0).toUpperCase()}${g.title.slice(1)}`;
      expect(src, heading).toContain(heading);
      const at = src.indexOf(heading);
      for (const t of g.tokens) expect(src.indexOf(`"${t.name}"`), t.name).toBeGreaterThan(at);
    }
  });

  it("uses only values the plugin host accepts", () => {
    for (const [k, v] of Object.entries({ ...theme.tokens, ...scheme.tokens })) {
      expect(/[;{}<>\\\n]|url\(|image\(/i.test(v), `${k}: ${v}`).toBe(false);
    }
    expect(theme.kind).toBe("dark");
  });

  it("is referenced by its manifest", () => {
    const manifest = read(`${TEMPLATE}/plugin.toml`);
    expect(manifest).toContain('path = "themes/harbor-night.theme.json"');
    expect(manifest).toContain('editor-scheme = "themes/harbor-night.scheme.json"');
    expect(manifest).not.toMatch(/^wasm\s*=/m);
  });
});

describe("IntelliJ theme import", () => {
  it("maps YAML scalar values from an imported scheme", () => {
    const scheme = convertIcls(`<scheme><attributes>
      <option name="YAML_SCALAR_VALUE"><value><option name="FOREGROUND" value="abcdef"/></value></option>
      </attributes></scheme>`);
    expect(scheme.tokens["--syn-yaml-value"]).toBe("#abcdef");
  });

  it("imports Python docstring tags and the OpenIDEA keyword extension", () => {
    const scheme = convertIcls(`<scheme><attributes>
      <option name="PY.DOC_COMMENT_TAG"><value><option name="FOREGROUND" value="123456"/></value></option>
      <option name="OPENIDEA_pyDocstringKeyword"><value><option name="FOREGROUND" value="654321"/></value></option>
      </attributes></scheme>`);
    expect(scheme.tokens["--syn-python-docstring-tag"]).toBe("#123456");
    expect(scheme.tokens["--syn-python-docstring-keyword"]).toBe("#654321");
  });

  const themeJson = `{
    // comment
    "name": "Deep Sea",
    "dark": true,
    "author": "Someone",
    "colors": { "base": "#101820", "accent": "#33AAFF" },
    "ui": {
      "*": { "background": "base", "foreground": "#c0c8d0", "selectionBackground": "#203040" },
      "Button": { "default": { "startBackground": "accent" } },
      "Popup.background": "#181f28",
      "Label.infoForeground": "#80888F80",
      "EditorTabs": { "underlineColor": "#405060", "underlinedBorderColor": "#bd93f9" },
      "CompletionPopup.matchForeground": "#ff79c6",
      "Tree": { "rowHeight": 24 }
    }
  }`;
  const icls = `<scheme name="Deep Sea" version="142" parent_scheme="Darcula">
  <colors>
    <option name="CARET_COLOR" value="ffcc00" />
    <option name="LINE_NUMBERS_COLOR" value="0" />
    <option name="UNKNOWN_KEY" value="123456" />
    <option name="GUTTER_BACKGROUND" value="313335" />
  </colors>
  <attributes>
    <option name="DEFAULT_KEYWORD">
      <value>
        <option name="FOREGROUND" value="cc7832" />
        <option name="FONT_TYPE" value="1" />
      </value>
    </option>
    <option name="DEFAULT_LINE_COMMENT">
      <value>
        <option name="FOREGROUND" value="808080" />
        <option name="FONT_TYPE" value="2" />
      </value>
    </option>
    <option name="TEXT">
      <value>
        <option name="FOREGROUND" value="a9b7c6" />
        <option name="BACKGROUND" value="2b2b2b" />
      </value>
    </option>
    <option name="ERRORS_ATTRIBUTES">
      <value>
        <option name="EFFECT_COLOR" value="ff0000" />
        <option name="EFFECT_TYPE" value="2" />
      </value>
    </option>
    <option name="DEFAULT_CONSTANT" baseAttributes="DEFAULT_IDENTIFIER" />
    <option name="DEFAULT_INSTANCE_FIELD">
      <value />
    </option>
  </attributes>
</scheme>`;

  it("maps ui keys, named colours and wildcards", () => {
    const { theme: t, scheme: s } = convertIntellijTheme(stripJsonComments(themeJson));
    expect(t).toMatchObject({ id: "deep-sea", name: "Deep Sea", kind: "dark" });
    expect(t.tokens["--bg-app"]).toBe("#101820"); // *.background → named colour
    expect(t.tokens["--accent"]).toBe("#33aaff");
    expect(t.tokens["--bg-popup"]).toBe("#181f28");
    expect(t.tokens["--bg-selected"]).toBe("#203040");
    expect(t.tokens["--fg-muted"]).toBe("#80888f80");
    expect(t.tokens["--fg"]).toBe("#c0c8d0");
    // Islands borders the selected tab with underlinedBorderColor.
    expect(t.tokens["--border-tab-selected"]).toBe("#bd93f9");
    expect(t.tokens["--fg-completion-match"]).toBe("#ff79c6");
    expect(s).toBeNull();
  });

  it("takes the Git log's current branch background from the theme", () => {
    const ui = { "VersionControl.Log.Commit.currentBranchBackground": "#2a3140" };
    const { theme } = convertIntellijTheme(JSON.stringify({ name: "Log", dark: true, ui }));
    expect(theme.tokens["--bg-log-current-branch"]).toBe("#2a3140");
  });

  it("takes the data grid's Table.hoverBackground from the scheme, Darcula or the theme", () => {
    const s = convertIcls(`<scheme name="Grid" parent_scheme="Default"><colors>
      <option name="Table.hoverBackground" value="EDF5FC"/>
    </colors></scheme>`);
    expect(s.tokens["--bg-grid-row-hover"]).toBe("#edf5fc");
    const darcula = convertIcls(`<scheme name="Grid" parent_scheme="Darcula"></scheme>`);
    expect(darcula.tokens["--bg-grid-row-hover"]).toBe("#464a4d");
    const ui = { Table: { hoverBackground: "#3D4144" } };
    const { theme } = convertIntellijTheme(JSON.stringify({ name: "Grid", dark: true, ui }));
    expect(theme.tokens["--bg-grid-row-hover"]).toBe("#3d4144");
  });

  it("keeps an alert's explicit background separate from dialogs and popups", () => {
    const ui = {
      "AlertDialog.background": "#314159",
      "Popup.background": "#223344",
      "Dialog.background": "#182838",
      "Panel.background": "#101820",
    };
    const { theme } = convertIntellijTheme(JSON.stringify({ name: "Alerts", dark: true, ui }));
    expect(theme.tokens).toMatchObject({
      "--bg-message-dialog": "#314159",
      "--bg-popup": "#223344",
      "--bg-dialog": "#182838",
      "--bg-app": "#101820",
    });
  });

  it("imports the native message button fill without changing the accent fallback", () => {
    const ui = {
      "Button.default.startBackground": "#123456",
      "Button.default.endBackground": "#234567",
      "Button.default.background": "#345678",
      "Component.focusColor": "#456789",
    };
    const start = convertIntellijTheme(JSON.stringify({ name: "Start", dark: true, ui }));
    expect(start.theme.tokens["--bg-message-dialog-primary"]).toBe("#123456");
    const end = convertIntellijTheme(
      JSON.stringify({
        name: "End",
        dark: true,
        ui: { "Button.default.endBackground": "#234567", "Button.default.background": "#345678" },
      }),
    );
    expect(end.theme.tokens["--bg-message-dialog-primary"]).toBe("#234567");
    expect(end.theme.tokens["--accent"]).toBe("#345678");
  });

  it("maps the selection foreground colour (#2446)", () => {
    const s = convertIcls(`<scheme name="Sel" version="142" parent_scheme="Default"><colors>
      <option name="SELECTION_BACKGROUND" value="214283" />
      <option name="SELECTION_FOREGROUND" value="112233" />
    </colors></scheme>`);
    expect(s.tokens).toMatchObject({
      "--bg-editor-selection": "#214283",
      "--fg-editor-selection": "#112233",
    });
  });

  it("maps the caret identifier foregrounds (#4109)", () => {
    const s = convertIcls(`<scheme name="Caret" version="142" parent_scheme="Darcula"><attributes>
      <option name="IDENTIFIER_UNDER_CARET_ATTRIBUTES"><value>
        <option name="FOREGROUND" value="aa0000" /><option name="BACKGROUND" value="220000" />
      </value></option>
      <option name="WRITE_IDENTIFIER_UNDER_CARET_ATTRIBUTES"><value>
        <option name="FOREGROUND" value="00aa00" /><option name="BACKGROUND" value="002200" />
      </value></option>
    </attributes></scheme>`);
    expect(s.tokens).toMatchObject({
      "--fg-identifier-under-caret": "#aa0000",
      "--bg-identifier-under-caret": "#220000",
      "--fg-identifier-under-caret-write": "#00aa00",
      "--bg-identifier-under-caret-write": "#002200",
    });
  });

  it("takes what a Darcula-based scheme leaves out from Darcula", () => {
    const s = convertIcls(`<scheme name="Mine" version="142" parent_scheme="Darcula"><attributes>
      <option name="DEFAULT_KEYWORD"><value><option name="FOREGROUND" value="ff8800"/></value></option>
      <option name="DEFAULT_STRING"><value/></option>
    </attributes></scheme>`);
    expect(s.tokens["--bg-editor"]).toBe("#2b2b2b");
    expect(s.tokens["--syn-keyword"]).toBe("#ff8800");
    // An empty entry of its own replaces Darcula's colour.
    expect(s.tokens["--syn-string"]).toBeUndefined();
    expect(convertIcls(`<scheme name="I" parent_scheme="Islands Dark"></scheme>`).tokens).toEqual({});
  });

  it("reads .icls colours written with a leading # or 0x, as IntelliJ does (#5619)", () => {
    // One Dark writes most of its values as `#rrggbb`: its class names became the base theme's.
    const s = convertIcls(`<scheme name="One" parent_scheme="Darcula"><colors>
      <option name="CARET_COLOR" value="#528bff"/>
      <option name="LINE_NUMBERS_COLOR" value="0x495162"/>
      </colors><attributes>
      <option name="DEFAULT_CLASS_NAME"><value><option name="FOREGROUND" value="#E5C07B"/></value></option>
      <option name="DEFAULT_KEYWORD"><value><option name="FOREGROUND" value="c678dd"/></value></option>
      <option name="DEFAULT_STRING"><value><option name="FOREGROUND" value="#98c37980"/></value></option>
      </attributes></scheme>`);
    expect(s.tokens).toMatchObject({
      "--caret": "#528bff",
      "--fg-line-number": "#495162",
      "--syn-type": "#e5c07b",
      "--syn-keyword": "#c678dd",
      "--syn-string": "#98c37980",
    });
  });

  it("only targets tokens that exist in tokens.css", () => {
    const declared = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]!));
    // Read with a fallback by the editor (no tokens.css default), still themeable.
    declared.add("--border-method-separator");
    const targets = [
      ...Object.keys(UI_KEYS),
      ...Object.values(ICLS_COLORS).flat(),
      ...Object.values(ICLS_ATTRIBUTES).flatMap((parts) => parts.map(([, token]) => token)),
    ];
    expect(targets.filter((t) => !declared.has(t))).toEqual([]);
  });

  it("maps .icls colours and attributes", () => {
    const s = convertIcls(icls);
    expect(s.name).toBe("Deep Sea");
    expect(s.dark).toBe(true);
    expect(s.tokens).toMatchObject({
      "--caret": "#ffcc00",
      "--fg-line-number": "#000000",
      "--syn-keyword": "#cc7832",
      "--syn-comment": "#808080",
      "--syn-comment-style": "italic",
      "--fg-editor": "#a9b7c6",
      "--bg-editor": "#2b2b2b",
      // GUTTER_BACKGROUND is the classic UI's: the gutter keeps the editor's background.
      "--bg-editor-gutter": "#2b2b2b",
      "--wave-error": "#ff0000",
      "--editor-error-decoration": "underline wavy #ff0000",
      // <value />: plain text, not the parent scheme's colour.
      "--syn-property": "#a9b7c6",
    });
    expect(s.tokens["--syn-constant"]).toBeUndefined();
  });

  it("maps doc comment tags, tag values and markup", () => {
    const fg = (c: string) => `<value><option name="FOREGROUND" value="${c}"/></value>`;
    const s = convertIcls(`<scheme name="Docs" parent_scheme="Darcula"><attributes>
      <option name="DEFAULT_DOC_COMMENT_TAG">${fg("67a37c")}</option>
      <option name="DEFAULT_DOC_COMMENT_TAG_VALUE">${fg("abadb3")}</option>
      <option name="DEFAULT_DOC_MARKUP"><value><option name="FOREGROUND" value="68a67e"/><option name="BACKGROUND" value="e2ffe2"/></value></option>
      </attributes></scheme>`);
    expect(s.tokens).toMatchObject({
      "--syn-doc-comment-tag": "#67a37c",
      "--syn-doc-comment-tag-value": "#abadb3",
      "--syn-doc-markup": "#68a67e",
      "--syn-doc-markup-bg": "#e2ffe2",
    });
  });

  it("keeps the search result colour apart from the text search result and the lists' search match", () => {
    const bg = (c: string) => `<value><option name="BACKGROUND" value="${c}"/></value>`;
    const s = convertIcls(`<scheme name="Search" parent_scheme="Darcula"><attributes>
      <option name="SEARCH_RESULT_ATTRIBUTES">${bg("2d543f")}</option>
      <option name="TEXT_SEARCH_RESULT_ATTRIBUTES">${bg("114957")}</option>
      </attributes></scheme>`);
    expect(s.tokens).toMatchObject({ "--bg-search-result": "#2d543f", "--bg-text-search-result": "#114957" });
    expect(s.tokens).not.toHaveProperty("--bg-search-match");
  });

  it("produces an installable package", () => {
    const light = stripJsonComments(themeJson.replace('"dark": true,', ""));
    const c = convertIntellijTheme(light, icls.replace("Darcula", "Default"), "sea");
    expect(c.theme.kind).toBe("light");
    expect(c.theme.id).toBe("sea");
    expect(c.theme.tokens["--bg-island"]).toBe("#101820"); // ToolWindow ← *.background wins over the editor
    const info = {
      id: "theme-sea",
      name: 'Sea "Deep"',
      version: "1.0.0",
      description: "a\\b\nc",
      authors: ["Someone"],
    };
    const toml = pluginManifest(info, [c], "Converted from\nDeepSea.theme.json");
    expect(toml).toContain("# Converted from DeepSea.theme.json\n");
    expect(toml).toContain('id = "theme-sea"');
    expect(toml).toContain('name = "Sea \\"Deep\\""');
    expect(toml).toContain('description = "a\\\\b\\u000ac"');
    expect(toml).toContain('engines.openidea = "^1.0"');
    expect(toml).toContain('editor-scheme = "themes/sea.scheme.json"');
  });

  it("turns a theme plugin into one package with all its themes", () => {
    const deep = stripJsonComments(themeJson);
    const pkg = intellijThemePackage({
      name: "Deep Sea Themes",
      pluginId: "com.example.DeepSea",
      version: "2.3",
      vendor: "Someone",
      themes: [
        { id: "deep-sea-id", theme: deep, editorScheme: icls },
        { id: "copy-id", theme: deep, editorScheme: null },
        { id: "light-id", theme: '{"name":"Shallow","dark":false}', editorScheme: null },
      ],
    });
    expect(pkg.id).toBe("intellij.com-example-deepsea");
    expect(pkg.files.map((f) => f.path)).toEqual([
      "plugin.toml",
      "themes/deep-sea.theme.json",
      "themes/deep-sea.scheme.json",
      "themes/deep-sea-2.theme.json",
      "themes/shallow.theme.json",
    ]);
    const manifest = pkg.files[0]!.text;
    expect(manifest).toContain('version = "2.3.0"');
    expect(manifest).toContain('authors = ["Someone"]');
    expect(manifest.match(/\[\[contributes\.themes\]\]/g)).toHaveLength(3);
    const shallow = JSON.parse(pkg.files[4]!.text) as { id: string; kind: string };
    expect(shallow).toMatchObject({ id: "shallow", kind: "light" });
    expect(
      intellijThemePackage({
        name: "X",
        pluginId: null,
        version: "SNAPSHOT",
        vendor: null,
        themes: [{ id: "x", theme: "{}", editorScheme: null }],
      }).files[0]!.text,
    ).toContain('version = "1.0.0"');
    expect(() =>
      intellijThemePackage({ name: "Empty", pluginId: null, version: null, vendor: null, themes: [] }),
    ).toThrow();
    expect(() => convertIntellijTheme("[1]")).toThrow("Not an IntelliJ theme");
  });
});
