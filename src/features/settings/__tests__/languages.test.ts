import { describe, expect, it } from "vitest";
import {
  DEFAULT_LANGUAGES,
  JAVA_LANGUAGE_LEVELS,
  PHP_LANGUAGE_LEVELS,
  folderRole,
  markFolder,
  normalizeFolder,
  validateLanguages,
  validateProjectStructure,
} from "@/platform/languageSettings";
import { buildPageTree } from "../model/pages";
import { LANGUAGE_PAGES } from "../pages/languages";
import { filterPackages } from "../languages/PythonInterpreterPage";
import { tildify } from "../languages/components";
import { validateSettings } from "../model/schema";

describe("languages settings", () => {
  it("defaults Air to auto and preserves explicit modes over legacy boolean choices", () => {
    const defaults = { airMode: "auto", airPath: "", airConfig: "" };
    expect(validateLanguages({ go: { goroot: "/go" } }).go).toMatchObject(defaults);
    expect(validateLanguages({ go: { airEnabled: "true", airPath: 1, airConfig: false } }).go).toMatchObject(defaults);
    expect(validateLanguages({ go: { airEnabled: true } }).go.airMode).toBe("always");
    expect(validateLanguages({ go: { airEnabled: false } }).go.airMode).toBe("off");
    expect(validateLanguages({ go: { airMode: "auto", airEnabled: false } }).go.airMode).toBe("auto");
    expect(validateLanguages({ go: { airMode: "off", airEnabled: true } }).go.airMode).toBe("off");
    expect(validateLanguages({ go: { airMode: "unknown" } }).go.airMode).toBe("auto");
  });

  it("preserves the Air mode and custom paths through settings normalization", () => {
    const go = { airMode: "always", airPath: " /Go Tools/air ", airConfig: " config/air.dev.toml " };
    const settings = validateSettings({ languages: { go } });
    expect(validateSettings(settings).languages.go).toMatchObject({
      airMode: "always",
      airPath: "/Go Tools/air",
      airConfig: "config/air.dev.toml",
    });
  });

  it("refreshes Unity by default for existing settings and keeps an explicit opt-out", () => {
    expect(validateSettings({ languages: { swift: { xcode: "" } } }).languages.unity.refreshOnSave).toBe(true);
    expect(validateSettings({ languages: { unity: { refreshOnSave: false } } }).languages.unity.refreshOnSave).toBe(
      false,
    );
  });

  it("defaults and normalises malformed values", () => {
    expect(validateLanguages(undefined)).toEqual(DEFAULT_LANGUAGES);
    expect(validateLanguages({ pluginFormatters: { sql: "example.formatter", text: 42 } }).pluginFormatters).toEqual({
      sql: "example.formatter",
    });
    const v = validateLanguages({
      python: { interpreter: " /usr/bin/python3 ", activateVirtualenv: "yes" },
      node: { packageManager: "pip" },
      rust: { checkCommand: "clippy", checkOnSave: false },
      go: { gofumpt: true },
      typescript: { version: "" },
      java: {
        jdtlsVmArgs: " -Xmx2g ",
        jdk: 21,
        jdtlsJdk: " /opt/jdk-25 ",
        maven: {
          runnerJre: " /opt/jdk-21 ",
          home: " /opt/maven ",
          daemon: "yes",
          mvndHome: " /opt/mvnd ",
          threads: " 2C ",
        },
      },
    });
    expect(v.python).toEqual({ ...DEFAULT_LANGUAGES.python, interpreter: "/usr/bin/python3" });
    expect(v.node.packageManager).toBe("");
    expect(v.rust.checkCommand).toBe("clippy");
    expect(v.rust.checkOnSave).toBe(false);
    expect(v.go.gofumpt).toBe(true);
    expect(DEFAULT_LANGUAGES.go.gofumpt).toBe(false);
    expect(validateLanguages({ go: { gofumpt: "yes" } }).go.gofumpt).toBe(false);
    expect(v.typescript.version).toBe("auto");
    expect(validateLanguages({ typescript: { version: "bundled" } }).typescript.version).toBe("bundled");
    expect(validateLanguages({ typescript: { version: "workspace" } }).typescript.version).toBe("workspace");
    expect(validateLanguages({ typescript: { version: "/opt/ts/lib" } }).typescript.version).toBe("/opt/ts/lib");
    expect(v.java.jdtlsVmArgs).toBe("-Xmx2g");
    expect(v.java.jdk).toBe("");
    expect(v.java.jdtlsJdk).toBe("/opt/jdk-25");
    expect(v.java.maven).toEqual({
      runnerJre: "/opt/jdk-21",
      home: "/opt/maven",
      userSettings: "",
      toolchains: "",
      localRepository: "",
      autoDiscover: true,
      unlinkedProjects: [],
      linkedProjects: [],
      daemon: false,
      mvndHome: "/opt/mvnd",
      threads: "2C",
      activeProfiles: "",
      delegateBuild: false,
      ignoredCompileGoals: [],
      downloadSources: false,
      updateSnapshots: false,
      runTestsUsing: "ide",
    });
    expect(validateSettings({}).languages).toEqual(DEFAULT_LANGUAGES);
    expect(validateLanguages({ java: { maven: { autoDiscover: false } } }).java.maven.autoDiscover).toBe(false);
    expect(validateLanguages({ java: { maven: { threads: 4 } } }).java.maven.threads).toBe("");
  });

  it("preserves explicit Maven compile-goal overrides without enabling delegation", () => {
    const goal = "org.apache.maven.plugins:maven-jar-plugin:jar";
    const settings = validateSettings({ languages: { java: { maven: { ignoredCompileGoals: [goal] } } } });
    expect(settings.languages.java.maven).toMatchObject({ ignoredCompileGoals: [goal], delegateBuild: false });
    expect(validateSettings(settings).languages.java.maven.ignoredCompileGoals).toEqual([goal]);
    expect(validateSettings({}).languages.java.maven.ignoredCompileGoals).toEqual([]);
  });

  it("defaults the Maven runner JRE to the project JDK and preserves a chosen JDK", () => {
    expect(validateSettings({}).languages.java.maven.runnerJre).toBe("");
    expect(validateSettings({}).languages.java.maven.delegateBuild).toBe(false);
    expect(validateLanguages({ java: { maven: { runnerJre: 21 } } }).java.maven.runnerJre).toBe("");
    expect(validateLanguages({ java: { maven: { delegateBuild: true } } }).java.maven.delegateBuild).toBe(true);
    expect(validateLanguages({ java: { maven: { delegateBuild: "yes" } } }).java.maven.delegateBuild).toBe(false);
    expect(validateLanguages({ java: { maven: { downloadSources: true } } }).java.maven.downloadSources).toBe(true);
    expect(validateLanguages({ java: { maven: { updateSnapshots: true } } }).java.maven.updateSnapshots).toBe(true);
    expect(validateLanguages({ java: { maven: { runTestsUsing: "maven" } } }).java.maven.runTestsUsing).toBe("maven");
    expect(validateLanguages({ java: { maven: { runTestsUsing: "gradle" } } }).java.maven.runTestsUsing).toBe("ide");
    const settings = validateSettings({ languages: { java: { maven: { runnerJre: " ./jdks/21 " } } } });
    expect(validateSettings(settings).languages.java.maven.runnerJre).toBe("./jdks/21");
  });

  it("keeps the IDE-wide interpreter list and its view options, defaulting them", () => {
    expect(validateLanguages({}).python).toMatchObject({
      interpreters: [],
      hiddenInterpreters: [],
      hideOtherProjectInterpreters: false,
      showInterpreterPaths: true,
    });
    const v = validateLanguages({
      python: {
        interpreters: [" /envs/a/bin/python ", "", "/envs/a/bin/python", 3],
        hiddenInterpreters: [" /usr/bin/python3.9 "],
        hideOtherProjectInterpreters: "yes",
        showInterpreterPaths: false,
      },
    });
    expect(v.python.interpreters).toEqual(["/envs/a/bin/python"]);
    expect(v.python.hiddenInterpreters).toEqual(["/usr/bin/python3.9"]);
    expect(v.python.hideOtherProjectInterpreters).toBe(false);
    expect(v.python.showInterpreterPaths).toBe(false);
  });

  it("keeps the Ruby interpreter through settings normalization and defaults to Auto", () => {
    expect(validateSettings({}).languages.ruby.interpreter).toBe("");
    expect(validateLanguages({ ruby: { interpreter: 42 } }).ruby.interpreter).toBe("");
    const settings = validateSettings({ languages: { ruby: { interpreter: " /opt/ruby/bin/ruby " } } });
    expect(settings.languages.ruby.interpreter).toBe("/opt/ruby/bin/ruby");
    expect(validateSettings(settings).languages.ruby.interpreter).toBe("/opt/ruby/bin/ruby");
  });

  it("keeps the Zig toolchain through settings normalization and defaults to Auto", () => {
    expect(validateSettings({}).languages.zig.zig).toBe("");
    expect(validateLanguages({ zig: { zig: 42 } }).zig.zig).toBe("");
    expect(validateLanguages({ flutter: { sdk: 42 } }).flutter.sdk).toBe("");
    expect(validateLanguages({ flutter: { sdk: " ~/fvm/versions/3.44.9 " } }).flutter.sdk).toBe(
      "~/fvm/versions/3.44.9",
    );
    const settings = validateSettings({ languages: { zig: { zig: " /opt/zig " } } });
    expect(settings.languages.zig.zig).toBe("/opt/zig");
    expect(validateSettings(settings).languages.zig.zig).toBe("/opt/zig");
  });

  it("defaults the PHP language level to Auto and keeps only known levels", () => {
    expect(validateSettings({}).languages.php).toEqual({
      runTarget: "",
      interpreter: "",
      languageLevel: "",
      includePaths: [],
      stubs: [],
      composerJson: "",
      phpstanConfig: "",
      pintConfig: "",
      formatter: "auto",
    });
    expect(validateLanguages({ php: { composerJson: " www/local/composer.json " } }).php.composerJson).toBe(
      "www/local/composer.json",
    );
    expect(validateLanguages({ php: { composerJson: 3 } }).php.composerJson).toBe("");
    expect(validateLanguages({ php: { phpstanConfig: " build/phpstan.neon " } }).php.phpstanConfig).toBe(
      "build/phpstan.neon",
    );
    expect(validateLanguages({ php: { phpstanConfig: 3 } }).php.phpstanConfig).toBe("");
    expect(validateLanguages({ php: { pintConfig: " build/pint.json " } }).php.pintConfig).toBe("build/pint.json");
    expect(validateLanguages({ php: { pintConfig: 3 } }).php.pintConfig).toBe("");
    for (const formatter of ["auto", "phpCsFixer", "pint", "languageServer"]) {
      expect(validateLanguages({ php: { formatter } }).php.formatter).toBe(formatter);
    }
    for (const formatter of ["tidy", "Pint", 1, null]) {
      expect(validateLanguages({ php: { formatter } }).php.formatter).toBe("auto");
    }
    const lists = validateLanguages({ php: { includePaths: [" ../platform ", "", 3, "../platform"], stubs: "redis" } });
    expect(lists.php.includePaths).toEqual(["../platform"]);
    expect(lists.php.stubs).toEqual([]);
    expect(validateLanguages({ php: { languageLevel: "7.4" } }).php.languageLevel).toBe("7.4");
    for (const level of ["7.4.3", "9.0", 8.1, null]) {
      expect(validateLanguages({ php: { languageLevel: level } }).php.languageLevel).toBe("");
    }
    expect(PHP_LANGUAGE_LEVELS[0]).toBe("");
    expect(PHP_LANGUAGE_LEVELS).toContain("5.6");
    // Newest first after Auto (#1557).
    expect(PHP_LANGUAGE_LEVELS[1]).toBe("8.5");
    expect(PHP_LANGUAGE_LEVELS.at(-1)).toBe("5.6");
  });

  it("finds the PHP page by its language level", () => {
    const php = LANGUAGE_PAGES.find((p) => p.id === "languages.php")!;
    expect(php.keywords).toContain("language level");
  });

  it("keeps Prettier opt-in on save and normalizes its enabled languages", () => {
    expect(validateLanguages({}).prettier).toMatchObject({ prefer: false, runOnSave: false, path: "" });
    expect(
      validateLanguages({
        prettier: { path: " ./bin/prettier ", languages: ["markdown", 4, "markdown"], prefer: true, runOnSave: true },
      }).prettier,
    ).toEqual({
      path: "./bin/prettier",
      configurationDirectory: "",
      languages: ["markdown"],
      prefer: true,
      runOnSave: true,
    });
    expect(validateLanguages({ prettier: { languages: [] } }).prettier.languages).toEqual([]);
  });

  it("gives oxfmt the same opt-in settings as Prettier, kept apart from them", () => {
    expect(validateLanguages({}).oxfmt).toEqual(DEFAULT_LANGUAGES.prettier);
    const v = validateLanguages({
      prettier: { runOnSave: true },
      oxfmt: { path: " ./bin/oxfmt ", languages: ["typescript", null, "typescript"], prefer: true },
    });
    expect(v.oxfmt).toEqual({
      path: "./bin/oxfmt",
      configurationDirectory: "",
      languages: ["typescript"],
      prefer: true,
      runOnSave: false,
    });
    expect(v.prettier).toMatchObject({ runOnSave: true, prefer: false, path: "" });
  });

  it("gives Biome the opt-in settings for the languages it formats", () => {
    expect(validateLanguages({}).biome).toEqual({
      ...DEFAULT_LANGUAGES.prettier,
      languages: ["css", "graphql", "javascript", "javascriptreact", "typescript", "typescriptreact", "json", "jsonc"],
    });
    const v = validateLanguages({ biome: { languages: ["json"], prefer: true, runOnSave: true } });
    expect(v.biome).toMatchObject({ languages: ["json"], prefer: true, runOnSave: true });
    expect(v.prettier).toMatchObject({ prefer: false, runOnSave: false });
  });

  it("gives dprint opt-in settings without a language list", () => {
    expect(validateLanguages({}).dprint).toEqual({ ...DEFAULT_LANGUAGES.prettier, languages: [] });
    const v = validateLanguages({ dprint: { path: " ./bin/dprint ", prefer: true, runOnSave: true } });
    expect(v.dprint).toMatchObject({ path: "./bin/dprint", languages: [], prefer: true, runOnSave: true });
  });

  it("enables Ruff for Python by default and keeps its settings separate", () => {
    expect(validateLanguages({}).ruff).toMatchObject({
      path: "",
      configurationDirectory: "",
      languages: ["python"],
      prefer: false,
      runOnSave: false,
      fixOnSave: false,
    });
    const v = validateLanguages({
      ruff: {
        path: " ./bin/ruff ",
        configurationDirectory: " ./config/ruff ",
        languages: ["python", null, "python", "pyi"],
        prefer: true,
        runOnSave: true,
        fixOnSave: true,
      },
    });
    expect(v.ruff).toEqual({
      path: "./bin/ruff",
      configurationDirectory: "./config/ruff",
      languages: ["python", "pyi"],
      prefer: true,
      runOnSave: true,
      fixOnSave: true,
    });
    expect(v.prettier).toEqual(DEFAULT_LANGUAGES.prettier);
    expect(validateLanguages({ ruff: { fixOnSave: "yes" } }).ruff.fixOnSave).toBe(false);
    expect(validateLanguages({ ruff: { runOnSave: true } }).ruff.fixOnSave).toBe(false);
  });

  it("leaves the Markdown preview font size unset (editor font) and keeps a set one in 8..72", () => {
    expect(validateLanguages({}).markdown.previewFontSize).toBeNull();
    expect(validateLanguages({ markdown: { previewFontSize: 90 } }).markdown.previewFontSize).toBe(72);
    expect(validateLanguages({ markdown: { previewFontSize: "x" } }).markdown.previewFontSize).toBeNull();
  });

  it("defaults Markdown defaultViewMode to remember and accepts fixed modes", () => {
    expect(validateLanguages({}).markdown.defaultViewMode).toBe("remember");
    expect(validateLanguages({ markdown: { defaultViewMode: "preview" } }).markdown.defaultViewMode).toBe("preview");
    expect(validateLanguages({ markdown: { defaultViewMode: "live" } }).markdown.defaultViewMode).toBe("live");
    expect(validateLanguages({ markdown: { defaultViewMode: "split" } }).markdown.defaultViewMode).toBe("split");
    expect(validateLanguages({ markdown: { defaultViewMode: "editor" } }).markdown.defaultViewMode).toBe("editor");
    expect(validateLanguages({ markdown: { defaultViewMode: "other" } }).markdown.defaultViewMode).toBe("remember");
  });

  it("defaults Markdown preview to side by side and accepts a stacked layout", () => {
    expect(validateLanguages({}).markdown.previewLayout).toBe("sideBySide");
    expect(validateLanguages({ markdown: { previewLayout: "stacked" } }).markdown.previewLayout).toBe("stacked");
    expect(validateLanguages({ markdown: { previewLayout: "other" } }).markdown.previewLayout).toBe("sideBySide");
  });

  it("defaults Markdown soft line breaks to standard and accepts break", () => {
    expect(validateLanguages({}).markdown.softLineBreaks).toBe("standard");
    expect(validateLanguages({ markdown: { softLineBreaks: "break" } }).markdown.softLineBreaks).toBe("break");
    expect(validateLanguages({ markdown: { softLineBreaks: "other" } }).markdown.softLineBreaks).toBe("standard");
  });

  it("detects Markdown commands by default and asks for their folder until one is chosen", () => {
    expect(validateLanguages({}).markdown).toMatchObject({ runCommands: true, commandDirectory: null });
    expect(validateLanguages({ markdown: { runCommands: false, commandDirectory: "file" } }).markdown).toMatchObject({
      runCommands: false,
      commandDirectory: "file",
    });
    expect(validateLanguages({ markdown: { commandDirectory: "elsewhere" } }).markdown.commandDirectory).toBeNull();
  });

  it("defaults MDX component execution to ask and accepts trusted or off", () => {
    expect(validateLanguages({}).markdown.mdxExecution).toBe("ask");
    expect(validateLanguages({ markdown: { mdxExecution: "trusted" } }).markdown.mdxExecution).toBe("trusted");
    expect(validateLanguages({ markdown: { mdxExecution: "off" } }).markdown.mdxExecution).toBe("off");
    expect(validateLanguages({ markdown: { mdxExecution: "always" } }).markdown.mdxExecution).toBe("ask");
  });

  it("keeps the Markdown page global, like IDEA's application-level setting", () => {
    expect(LANGUAGE_PAGES.find((p) => p.id === "languages.markdown")).not.toHaveProperty("projectScope");
  });

  it("marks folders with one role each", () => {
    expect(normalizeFolder("./src/main/")).toBe("src/main");
    let ps = validateProjectStructure({ sourceRoots: ["src/", "src", 3], excluded: ["/dist"] });
    expect(ps.sourceRoots).toEqual(["src"]);
    expect(ps.excluded).toEqual(["dist"]);
    ps = markFolder(ps, "src", "test");
    expect(ps.sourceRoots).toEqual([]);
    expect(folderRole(ps, "src/")).toBe("test");
    ps = markFolder(ps, "src", null);
    expect(folderRole(ps, "src")).toBeNull();
  });

  it("defaults shared JDT LS to off and accepts only boolean values", () => {
    expect(DEFAULT_LANGUAGES.java.jdtlsShared).toBe(false);
    expect(validateLanguages({}).java.jdtlsShared).toBe(false);
    expect(validateSettings({ languages: { java: { jdtlsShared: true } } }).languages.java.jdtlsShared).toBe(true);
    expect(validateLanguages({ java: { jdtlsShared: false } }).java.jdtlsShared).toBe(false);
    for (const invalid of ["true", 1, null, []])
      expect(validateLanguages({ java: { jdtlsShared: invalid } }).java.jdtlsShared).toBe(false);
  });

  it("defaults Java language level to SDK default and keeps only supported levels", () => {
    expect(validateLanguages({}).java.languageLevel).toBe("");
    expect(validateLanguages({ java: { languageLevel: "8" } }).java.languageLevel).toBe("8");
    expect(validateLanguages({ java: { languageLevel: "21" } }).java.languageLevel).toBe("21");
    expect(validateLanguages({ java: { languageLevel: "6" } }).java.languageLevel).toBe("6");
    for (const invalid of ["4", "1.6", "26", 17, null]) {
      expect(validateLanguages({ java: { languageLevel: invalid } }).java.languageLevel).toBe("");
    }
    expect(JAVA_LANGUAGE_LEVELS[0]).toBe("");
    expect(JAVA_LANGUAGE_LEVELS).toContain("8");
    expect(JAVA_LANGUAGE_LEVELS).toContain("25");
    expect(JAVA_LANGUAGE_LEVELS).toContain("5");
    expect(JAVA_LANGUAGE_LEVELS).toContain("14");
  });

  it("normalizes project structure modules, libraries, facets, and artifacts", () => {
    const ps = validateProjectStructure({
      compilerOutput: " out/production ",
      modules: {
        " ./modules/core/ ": {
          jdk: " /opt/jdk-21 ",
          languageLevel: "17",
          compilerOutput: " target/classes ",
          testCompilerOutput: " target/test-classes ",
          dependencies: [
            { target: " common-lib ", kind: "library", scope: "provided", exported: true },
            { target: " ", kind: "module", scope: "invalid" },
          ],
        },
      },
      libraries: [
        {
          name: " servlet-api ",
          classes: [" lib/servlet-api.jar ", "lib/servlet-api.jar", ""],
          sources: [" lib/servlet-api-sources.jar "],
          javadocs: [],
          scope: "provided",
        },
        { name: "  ", classes: [], sources: [] },
      ],
      facets: [
        {
          kind: "web",
          module: " ./modules/web/ ",
          descriptor: " src/main/webapp/WEB-INF/web.xml ",
          webRoot: " src/main/webapp ",
        },
      ],
      artifacts: [
        {
          name: " app:war exploded ",
          kind: "warExploded",
          module: " ./modules/web/ ",
          outputDirectory: " target/app-exploded ",
          mainClass: " com.example.Main ",
          includeLibraries: [" servlet-api ", "servlet-api", ""],
        },
      ],
    });
    expect(ps.compilerOutput).toBe("out/production");
    expect(ps.modules).toEqual({
      "modules/core": {
        jdk: "/opt/jdk-21",
        languageLevel: "17",
        compilerOutput: "target/classes",
        testCompilerOutput: "target/test-classes",
        dependencies: [{ target: "common-lib", kind: "library", scope: "provided", exported: true }],
      },
    });
    expect(ps.libraries).toEqual([
      {
        name: "servlet-api",
        classes: ["lib/servlet-api.jar"],
        sources: ["lib/servlet-api-sources.jar"],
        javadocs: [],
        scope: "provided",
      },
    ]);
    expect(ps.facets).toEqual([
      {
        kind: "web",
        module: "modules/web",
        descriptor: "src/main/webapp/WEB-INF/web.xml",
        webRoot: "src/main/webapp",
      },
    ]);
    expect(ps.artifacts).toEqual([
      {
        name: "app:war exploded",
        kind: "warExploded",
        module: "modules/web",
        outputDirectory: "target/app-exploded",
        mainClass: "com.example.Main",
        includeLibraries: ["servlet-api"],
      },
    ]);
  });
});

describe("language pages", () => {
  it("keeps every language under Languages & Frameworks, as in IntelliJ IDEA", () => {
    const tree = buildPageTree(LANGUAGE_PAGES.map((p) => ({ ...p, component: p.component! })));
    expect(tree.map((n) => n.title)).toEqual(["Languages & Frameworks"]);
    const langs = tree.find((n) => n.title === "Languages & Frameworks")!;
    expect(langs.children.map((n) => n.title)).toEqual([
      ".NET",
      "Android",
      "Flutter",
      "Go",
      "Java",
      "JavaScript Runtime",
      "Markdown",
      "JSON Schema Mappings",
      "Python",
      "PHP",
      "Prettier",
      "oxfmt",
      "Biome",
      "dprint",
      "Ruby",
      "Rust",
      "Swift",
      "TypeScript",
      "Unity",
      "Zig",
    ]);
  });

  it("puts the Python pages in a Python folder, in PyCharm's order", () => {
    const tree = buildPageTree(LANGUAGE_PAGES.map((p) => ({ ...p, component: p.component! })));
    const langs = tree.find((n) => n.title === "Languages & Frameworks")!;
    const python = langs.children.find((n) => n.title === "Python")!;
    expect(python.children.map((n) => n.title)).toEqual([
      "All Interpreters",
      "Dependencies",
      "Docstrings",
      "Testing",
      "Profiler",
      "Ruff",
      "Black formatter",
    ]);
    expect(python.children.map((n) => n.key)).toEqual([
      "python.interpreters",
      "python.interpreter",
      "python.docstrings",
      "python.testing",
      "python.profiler",
      "python.ruff",
      "python.black",
    ]);
    // The folder itself has no page body: it links to the pages below it.
    expect(python.page?.component).toBeUndefined();
  });

  it("filters packages and shortens home paths", () => {
    const pkgs = [
      { name: "Django", version: "5.1" },
      { name: "requests", version: "2.32.0" },
    ];
    expect(filterPackages(pkgs, "dj").map((p) => p.name)).toEqual(["Django"]);
    expect(filterPackages(pkgs, "")).toHaveLength(2);
    expect(tildify("/Users/me/p/.venv/bin/python")).toBe("~/p/.venv/bin/python");
    expect(tildify("C:/Users/me/.m2/wrapper/dists/apache-maven-3.9.16")).toBe(
      "~/.m2/wrapper/dists/apache-maven-3.9.16",
    );
    expect(tildify("C:/Program Files/Java/jdk-21")).toBe("C:/Program Files/Java/jdk-21");
  });
});

describe("Go module settings", () => {
  it("keeps automatic vendoring by default and normalizes malformed environment entries", () => {
    expect(validateLanguages({ go: {} }).go.modules).toEqual({ env: {}, autoVendor: true });
    const modules = validateLanguages({
      go: {
        modules: {
          autoVendor: false,
          env: {
            GOPROXY: "https://proxy.example",
            GOPRIVATE: "example.com/private",
            GOFLAGS: "-race",
            INVALID: 3,
            "BAD KEY": "value",
            NULL: "x\0y",
          },
        },
      },
    }).go.modules;
    expect(modules).toEqual({
      autoVendor: false,
      env: { GOPROXY: "https://proxy.example", GOPRIVATE: "example.com/private", GOFLAGS: "-race" },
    });
    expect(validateLanguages({ go: { modules: { autoVendor: "no", env: [] } } }).go.modules).toEqual({
      env: {},
      autoVendor: true,
    });
  });
});
