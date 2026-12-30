import { describe, expect, it } from "vitest";
import type { LanguageInfo } from "@/bindings";
import { planJetBrainsImport } from "../jetbrainsSettings";

const icls = (name: string) =>
  `<scheme name="${name}" version="142" parent_scheme="Darcula"><attributes>` +
  `<option name="DEFAULT_KEYWORD"><value><option name="FOREGROUND" value="cc856b" /></value></option>` +
  `</attributes></scheme>`;

const component = (name: string, options: Record<string, string>) =>
  `<application><component name="${name}">${Object.entries(options)
    .map(([k, v]) => `<option name="${k}" value="${v}" />`)
    .join("")}</component></application>`;

const settings = {
  editor: { fontFamily: "JetBrains Mono", fontSize: 13, customSchemes: {}, colorOverrides: {} },
  customKeymaps: {},
};

/** JetBrains Maple Mono's metrics (ascent 1.02em, descent 0.3em), for any family. */
const fontHeight = (_family: string, size: number) => Math.ceil(size * 1.02) + Math.ceil(size * 0.3);

/** A WebStorm export, trimmed to what the import reads. */
const webstorm = {
  entries: [
    "IntelliJ IDEA Global Settings",
    "colors/_@user_Darcula.icls",
    "options/editor-font.xml",
    "options/colors.scheme.xml",
    "options/editor.xml",
    "options/ide.general.xml",
    "options/vcs.xml",
    "keymaps/macOS.xml",
    "codestyles/Default.xml",
    "inspection/Default.xml",
    "installed.txt",
  ],
  files: {
    "colors/_@user_Darcula.icls": icls("_@user_Darcula"),
    "options/colors.scheme.xml":
      '<application><component name="EditorColorsManagerImpl"><global_color_scheme name="_@user_Darcula" /></component></application>',
    "options/editor-font.xml": component("DefaultFont", {
      FONT_SIZE: "17",
      FONT_FAMILY: "JetBrains Maple Mono",
      USE_LIGATURES: "true",
    }),
    "options/editor.xml": component("EditorSettings", {
      USE_SOFT_WRAPS: "CONSOLE",
      STRIP_TRAILING_SPACES: "Whole",
      IS_ENSURE_NEWLINE_AT_EOF: "true",
      SHOW_STICKY_LINES: "false",
    }),
    "options/ide.general.xml": component("GeneralSettings", {
      showTipsOnStartup: "false",
      confirmExit: "false",
    }),
    "inspection/Default.xml":
      '<profile version="1.0"><option name="myName" value="Default" />' +
      '<inspection_tool class="SpellCheckingInspection" enabled="false" level="TYPO" enabled_by_default="false" />' +
      '<inspection_tool class="JSUnusedLocalSymbols" enabled="false" level="WARNING" enabled_by_default="false" />' +
      "</profile>",
  },
};

describe("planJetBrainsImport", () => {
  it("maps a WebStorm export to the settings it has, and lists what is left out", async () => {
    const plan = await planJetBrainsImport(webstorm, settings, fontHeight);
    const writes = Object.fromEntries(plan.writes);
    const schemes = writes["editor.customSchemes"] as Record<string, { name: string; parent: string }>;
    const [id, scheme] = Object.entries(schemes)[0]!;
    expect(scheme).toMatchObject({ name: "Darcula", parent: "dark" });
    expect(writes).toEqual({
      "editor.customSchemes": schemes,
      "editor.colorScheme": id,
      "editor.fontFamily": "JetBrains Maple Mono",
      "editor.fontSize": 17,
      // (18 + 6) × the default spacing 1.2, rounded up, as WebStorm draws it.
      "editor.lineHeight": 29,
      "editor.lineSpacing": 1.2,
      "editor.ligatures": true,
      "files.trimTrailingWhitespace": true,
      "editor.general.stripTrailingScope": "all",
      "files.ensureFinalNewline": true,
      "editor.stickyScroll": false,
      "editor.softWrap": false,
      "console.softWrap": true,
      "general.confirmExit": false,
      "inspections.default": { "builtin:spelling": { enabled: false, severity: "typo" } },
    });
    expect(plan.rows).toContainEqual({
      label: "Color Scheme",
      value: "Darcula",
    });
    expect(plan.rows).toContainEqual({ label: "Size", value: "17" });
    expect(plan.rows).toContainEqual({
      label: "Remove trailing spaces on:",
      value: "All lines",
    });
    expect(plan.rows).toContainEqual({ label: "Inspection profile", value: "Default (inspections: 1)" });
    expect(plan.unmappedInspections).toEqual(["JSUnusedLocalSymbols"]);
    expect(plan.skipped).toEqual(["Code Style options other than Tabs and Indents"]);
    expect(plan.invalid).toEqual([]);
  });

  it("writes only the keys present, and derives the line height from IDEA's spacing", async () => {
    const plan = await planJetBrainsImport(
      {
        entries: [],
        files: {
          "options/editor-font.xml": component("DefaultFont", {
            LINE_SPACING: "1.5",
          }),
          "options/editor.xml": component("EditorSettings", {
            USE_SOFT_WRAPS: "MAIN_EDITOR,CONSOLE",
            STRIP_TRAILING_SPACES: "None",
          }),
        },
      },
      settings,
      fontHeight,
    );
    expect(plan.writes).toEqual([
      // (14 + 4) × 1.5
      ["editor.lineHeight", 27],
      ["editor.lineSpacing", 1.5],
      ["files.trimTrailingWhitespace", false],
      ["editor.softWrap", true],
      ["console.softWrap", true],
    ]);
    expect(plan.skipped).toEqual([]);
  });

  it("re-importing replaces the earlier copy of a scheme and drops its edits", async () => {
    const first = Object.fromEntries((await planJetBrainsImport(webstorm, settings, fontHeight)).writes);
    const customs = first["editor.customSchemes"] as typeof settings.editor.customSchemes;
    const [id] = Object.keys(customs);
    const again = await planJetBrainsImport(
      webstorm,
      {
        ...settings,
        editor: {
          ...settings.editor,
          customSchemes: customs,
          colorOverrides: { [id!]: { keyword: { bold: true } }, other: {} },
        },
      },
      fontHeight,
    );
    const writes = Object.fromEntries(again.writes);
    expect(Object.keys(writes["editor.customSchemes"] as object)).toEqual([id]);
    expect(writes["editor.colorOverrides"]).toEqual({ other: {} });
    expect(writes["editor.colorScheme"]).toBe(id);
  });

  it("falls back to the font size when the font cannot be measured", async () => {
    const plan = await planJetBrainsImport(
      { entries: [], files: { "options/editor-font.xml": component("DefaultFont", { FONT_SIZE: "20" }) } },
      settings,
      () => undefined,
    );
    expect(plan.writes).toEqual([
      ["editor.fontSize", 20],
      ["editor.lineHeight", 29],
      ["editor.lineSpacing", 1.2],
    ]);
  });

  it("imports the keymaps and makes the active one current", async () => {
    const keymap =
      '<keymap version="1" name="macOS copy" parent="Mac OS X 10.5+">' +
      '<action id="NextTab"><keyboard-shortcut first-keystroke="ctrl right" /></action>' +
      '<action id="GotoSuperMethod" /><action id="RunAnything" /></keymap>';
    const active =
      '<application><component name="KeymapManager"><active_keymap name="macOS copy" /></component></application>';
    const bundle = {
      entries: ["keymaps/macOS copy.xml", "keymaps/broken.xml"],
      files: {
        "keymaps/macOS copy.xml": keymap,
        "keymaps/broken.xml": "<nope",
        // The active keymap is stored per operating system; the host picks its own.
        "options/mac/keymap.xml": active,
        "options/windows/keymap.xml": active,
        "options/linux/keymap.xml": active,
      },
    };
    const plan = await planJetBrainsImport(bundle, settings);
    const expected = {
      name: "macOS copy",
      parent: "intellij-macos",
      overrides: { "editor.nextTab": ["Ctrl+Right"], "navigate.superMethod": [] },
    };
    expect(plan.writes).toEqual([
      ["customKeymaps", { "custom.macos-copy": expected }],
      ["keymap", "custom.macos-copy"],
    ]);
    expect(plan.rows).toEqual([
      { label: "Keymap", value: "macOS copy" },
      { label: "Current keymap", value: "macOS copy" },
    ]);
    expect(plan.unknownActions).toEqual(["RunAnything"]);
    expect(plan.invalid).toEqual(["broken.xml"]);

    // Importing again replaces the earlier copy and keeps the user's other keymaps.
    const mine = { name: "Mine", parent: "vscode-macos", overrides: {} };
    const again = await planJetBrainsImport(bundle, {
      ...settings,
      customKeymaps: { "custom.macos-copy": { ...expected, overrides: {} }, "custom.mine": mine },
    });
    expect(again.writes[0]).toEqual(["customKeymaps", { "custom.macos-copy": expected, "custom.mine": mine }]);
  });

  it("imports the terminal font", async () => {
    const plan = await planJetBrainsImport(
      {
        entries: [],
        files: {
          "options/terminal-font.xml": component("TerminalFontOptions", {
            VERSION: "1",
            FONT_SIZE: "17",
            FONT_SIZE_2D: "17.0",
            FONT_FAMILY: "MesloLGS NF",
            LINE_SPACING: "1.1",
          }),
        },
      },
      settings,
    );
    expect(plan.writes).toEqual([
      ["terminal.useEditorFont", false],
      ["terminal.fontFamily", "MesloLGS NF"],
      ["terminal.fontSize", 17],
      ["terminal.lineHeight", 1.1],
    ]);
  });

  it("imports tabs and indents of the current code style scheme onto the languages' own styles", async () => {
    const scheme = (name: string, body: string) => `<code_scheme name="${name}" version="173">${body}</code_scheme>`;
    const plan = await planJetBrainsImport(
      {
        entries: ["codestyles/Default.xml", "codestyles/Team.xml"],
        files: {
          "options/code.style.schemes.xml": component("CodeStyleSchemeSettings", { CURRENT_SCHEME_NAME: "Team" }),
          "codestyles/Default.xml": scheme(
            "Default",
            '<codeStyleSettings language="Python"><indentOptions><option name="INDENT_SIZE" value="8" /></indentOptions></codeStyleSettings>',
          ),
          "codestyles/Team.xml": scheme(
            "Team",
            '<option name="RIGHT_MARGIN" value="100" />' +
              '<option name="OTHER_INDENT_OPTIONS"><value><option name="TAB_SIZE" value="8" />' +
              '<option name="USE_TAB_CHARACTER" value="true" /></value></option>' +
              '<JSCodeStyleSettings version="0"><option name="USE_SEMICOLON_AFTER_STATEMENT" value="false" /></JSCodeStyleSettings>' +
              '<codeStyleSettings language="TypeScript"><option name="SPACE_WITHIN_BRACKETS" value="true" />' +
              '<indentOptions><option name="INDENT_SIZE" value="2" /><option name="CONTINUATION_INDENT_SIZE" value="2" />' +
              '<option name="TAB_SIZE" value="2" /></indentOptions></codeStyleSettings>' +
              '<codeStyleSettings language="HTML"><option name="LINE_COMMENT_AT_FIRST_COLUMN" value="false" />' +
              '<indentOptions><option name="USE_TAB_CHARACTER" value="true" /></indentOptions></codeStyleSettings>' +
              '<codeStyleSettings language="Brainfuck"><indentOptions><option name="INDENT_SIZE" value="3" /></indentOptions></codeStyleSettings>',
          ),
        },
      },
      {
        ...settings,
        editor: {
          ...settings.editor,
          codeStyle: { languages: { typescript: { hardWrapAt: 90 }, go: { tabSize: 8 } } },
        },
      },
    );
    expect(plan.writes).toEqual([
      ["editor.codeStyle.hardWrapAt", 100],
      ["editor.tabSize", 8],
      ["editor.insertSpaces", false],
      [
        "editor.codeStyle.languages",
        {
          typescript: { hardWrapAt: 90, indent: 2, tabSize: 2 },
          typescriptreact: { indent: 2, tabSize: 2 },
          html: { useTab: true, lineCommentAtFirstColumn: false },
          go: { tabSize: 8 },
        },
      ],
    ]);
    expect(plan.rows).toContainEqual({ label: "Code Style › TypeScript", value: "Indent 2, Tab size 2" });
    expect(plan.rows).toContainEqual({ label: "Use tab character", value: "On" });
    expect(plan.skipped).toEqual(["Code Style options other than Tabs and Indents"]);
  });

  it("imports the editor options that have a setting here", async () => {
    const xml =
      "<application>" +
      component("EditorSettings", {
        IS_SMOOTH_CARET_BLINKING: "true",
        IS_BLOCK_CURSOR: "true",
        ARE_LINE_NUMBERS_SHOWN: "false",
        LINE_NUMERATION: "HYBRID",
        SHOW_BREADCRUMBS_ABOVE: "true",
        CARET_BLINKING_PERIOD: "700",
        IS_ANIMATED_SCROLLING: "false",
      }).replace(/<\/?application>/g, "") +
      component("CodeInsightSettings", {
        SMART_END_ACTION: "true",
        AUTOINSERT_PAIR_QUOTE: "false",
        REFORMAT_BLOCK_ON_RBRACE: "false",
        JAVADOC_GENERATE_CLOSING_TAG: "false",
        REFORMAT_ON_PASTE: "2",
        SMART_BACKSPACE: "1",
        PARAMETER_INFO_DELAY: "500",
        COMPLETION_CASE_SENSITIVE: "2",
      }).replace(/<\/?application>/g, "") +
      component("JsonEditorOptions", {
        COMMA_ON_ENTER: "false",
        AUTO_QUOTE_PROP_NAME: "false",
        COMMA_ON_PASTE: "false",
      }).replace(/<\/?application>/g, "") +
      component("YamlEditorOptions", { useSmartPaste: "false" }).replace(/<\/?application>/g, "") +
      "</application>";
    const plan = await planJetBrainsImport({ entries: [], files: { "options/editor.xml": xml } }, settings);
    expect(Object.fromEntries(plan.writes)).toEqual({
      "editor.appearance.lineNumberMode": "hybrid",
      "editor.breadcrumbs.placement": "top",
      "editor.appearance.smoothCaretBlinking": true,
      "editor.appearance.blockCaret": true,
      "editor.appearance.lineNumbers": false,
      "editor.appearance.caretBlinkPeriod": 700,
      "editor.smartKeys.endOnBlankLine": true,
      "editor.smartKeys.pairQuotes": false,
      "editor.smartKeys.reformatBlockOnTypingBrace": false,
      "editor.smartKeys.closeJavadocTags": false,
      "editor.completion.parameterInfoDelay": 500,
      "editor.smartKeys.jsonCommaOnEnter": false,
      "editor.smartKeys.jsonQuoteNames": false,
      "editor.smartKeys.yamlExpandKeysOnPaste": false,
      "editor.smartKeys.reformatOnPaste": "indentBlock",
      "editor.smartKeys.backspaceUnindent": "nearest",
    });
    expect(plan.rows).toContainEqual({ label: "Unindent", value: "To nearest indent position" });
    expect(plan.rows).toContainEqual({ label: "Show line numbers", value: "Hybrid" });
  });

  it("skips colour schemes that cannot be read", async () => {
    const plan = await planJetBrainsImport({ entries: [], files: { "colors/broken.icls": "<nope" } }, settings);
    expect(plan.invalid).toEqual(["broken.icls"]);
    expect(plan.writes).toEqual([]);
  });

  it("plans live templates separately and reports imported, skipped and unsupported items", async () => {
    const python: LanguageInfo = {
      id: "python",
      name: "Python",
      extensions: ["py"],
      uiMode: "Python",
      lineComment: "#",
      blockComment: null,
      indent: null,
    };
    const xml =
      '<templateSet name="Python">' +
      '<template name="iter" value="for $ITEM$ in $ITEMS$: $END$" description="Iterate">' +
      '<variable name="ITEM" expression="suggestVariableName()" defaultValue="&quot;item&quot;" alwaysStopAt="false" />' +
      '<variable name="UNKNOWN" expression="groovyScript(&quot;1&quot;)" defaultValue="&quot;fallback&quot;" />' +
      '<context><option name="Python" value="true" /></context></template>' +
      '<template name="brain" value="$END$"><context><option name="Brainfuck" value="true" /></context></template>' +
      "</templateSet>";
    const plan = await planJetBrainsImport(
      {
        entries: ["templates/Python.xml", "templates/broken.xml"],
        files: { "templates/Python.xml": xml, "templates/broken.xml": "<templateSet>" },
      },
      settings,
      fontHeight,
      [python],
    );
    expect(plan.writes).toEqual([]);
    expect(plan.skipped).toEqual([]);
    expect(plan.invalid).toEqual(["templates/broken.xml"]);
    expect(plan.rows).toEqual([{ label: "Live templates", value: "1 imported, 2 skipped" }]);
    expect(plan.liveTemplates?.templates).toEqual([
      {
        id: "jetbrains.Python.iter",
        group: "Python",
        abbrev: "iter",
        description: "Iterate",
        body: "for $ITEM$ in $ITEMS$: $END$",
        contexts: ["python"],
        variables: [
          { name: "ITEM", expression: "suggestVariableName()", defaultValue: '"item"', skipIfDefined: true },
          { name: "UNKNOWN", expression: 'groovyScript("1")', defaultValue: '"fallback"' },
        ],
      },
    ]);
    expect(plan.liveTemplates?.skipped).toEqual(["templates/Python.xml › Python › brain (Brainfuck)"]);
    expect(plan.liveTemplates?.unsupported).toEqual(["templates/Python.xml › Python › iter › UNKNOWN: groovyScript"]);
  });

  it("adds the JDKs and the default project's Maven settings", async () => {
    const jdk = (name: string, type: string, home: string) =>
      `<jdk version="2"><name value="${name}" /><type value="${type}" /><homePath value="${home}" /></jdk>`;
    const bundle = {
      entries: ["options/jdk.table.xml", "options/project.default.xml"],
      files: {
        "options/jdk.table.xml":
          '<application><component name="ProjectJdkTable">' +
          jdk("corretto-17", "JavaSDK", "/home/me/.jdks/corretto-17") +
          jdk("temurin-21", "JavaSDK", "/opt/jdk-21") +
          jdk("Python 3.12", "Python SDK", "/usr/bin/python3") +
          jdk("gone", "JavaSDK", "/old/jdk") +
          "</component></application>",
        "options/project.default.xml":
          '<application><component name="ProjectManager"><defaultProject>' +
          '<component name="MavenImportPreferences"><option name="generalSettings"><MavenGeneralSettings>' +
          '<option name="customMavenHome" value="/opt/maven-3.9" />' +
          '<option name="mavenHomeTypeForPersistence" value="CUSTOM" />' +
          '<option name="localRepository" value="/data/m2" />' +
          '<option name="userSettingsFile" value="/home/me/.m2/work.xml" />' +
          "</MavenGeneralSettings></option></component></defaultProject></component></application>",
      },
    };
    const homes: Record<string, string> = {
      "/home/me/.jdks/corretto-17": "/home/me/.jdks/corretto-17",
      "/opt/jdk-21": "/opt/jdk-21",
    };
    const plan = await planJetBrainsImport(
      bundle,
      { ...settings, languages: { java: { addedJdks: ["/opt/jdk-21"] } } },
      fontHeight,
      [],
      async (path) => homes[path] ?? null,
    );
    expect(Object.fromEntries(plan.writes)).toEqual({
      "languages.java.addedJdks": ["/opt/jdk-21", "/home/me/.jdks/corretto-17"],
      "languages.java.maven.home": "/opt/maven-3.9",
      "languages.java.maven.userSettings": "/home/me/.m2/work.xml",
      "languages.java.maven.localRepository": "/data/m2",
    });
    expect(plan.rows).toContainEqual({ label: "JDKs", value: "corretto-17" });
    expect(plan.skipped).toEqual(["gone (JDK home not found)"]);
  });

  it("imports the Gradle settings for new projects", async () => {
    const bundle = {
      entries: ["options/jdk.table.xml", "options/gradle.default.xml", "options/gradle.settings.xml"],
      files: {
        "options/jdk.table.xml":
          '<application><component name="ProjectJdkTable"><jdk version="2"><name value="17" />' +
          '<type value="JavaSDK" /><homePath value="/opt/jdk-17" /></jdk></component></application>',
        "options/gradle.default.xml": component("GradleDefaultProjectSettings", {
          delegatedBuild: "false",
          distributionType: "LOCAL",
          gradleHome: "/opt/gradle-8.10",
          gradleJvm: "17",
        }),
        "options/gradle.settings.xml": component("GradleSystemSettings", { serviceDirectoryPath: "/data/gradle" }),
      },
    };
    const plan = await planJetBrainsImport(bundle, settings, fontHeight, [], async (path) => path);
    expect(Object.fromEntries(plan.writes)).toEqual({
      "languages.java.addedJdks": ["/opt/jdk-17"],
      "languages.java.gradle.distribution": "local",
      "languages.java.gradle.home": "/opt/gradle-8.10",
      "languages.java.gradle.runUsing": "ide",
      "languages.java.gradle.jvm": "/opt/jdk-17",
      "languages.java.gradle.userHome": "/data/gradle",
    });
    expect(plan.rows).toContainEqual({ label: "Build and run using", value: "OpenIDEA" });
    expect(plan.rows).toContainEqual({ label: "Gradle JVM", value: "17" });

    const wrapper = {
      entries: ["options/gradle.default.xml"],
      files: {
        "options/gradle.default.xml": component("GradleDefaultProjectSettings", {
          distributionType: "WRAPPED",
          gradleJvm: "#USE_PROJECT_JDK",
        }),
      },
    };
    expect((await planJetBrainsImport(wrapper, settings, fontHeight, [], async (path) => path)).writes).toEqual([]);
  });

  it("leaves the Maven home to the wrapper or bundled Maven when IDEA used them", async () => {
    const settingsXml = (options: string) => ({
      entries: ["options/project.default.xml"],
      files: {
        "options/project.default.xml":
          '<application><component name="ProjectManager"><defaultProject>' +
          '<component name="MavenImportPreferences"><option name="generalSettings"><MavenGeneralSettings>' +
          options +
          "</MavenGeneralSettings></option></component></defaultProject></component></application>",
      },
    });
    const writes = async (options: string) =>
      Object.fromEntries((await planJetBrainsImport(settingsXml(options), settings, fontHeight, [])).writes);
    expect(await writes('<option name="mavenHomeTypeForPersistence" value="WRAPPER" />')).toEqual({});
    expect(await writes('<option name="mavenHome" value="Bundled (Maven 3)" />')).toEqual({});
    expect(await writes('<option name="mavenHome" value="C:\\tools\\maven" />')).toEqual({
      "languages.java.maven.home": "C:\\tools\\maven",
    });
  });
});
