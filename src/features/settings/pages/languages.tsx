/**
 * PyCharm's top-level "Python" group (Interpreter) and
 * Languages & Frameworks › Android / Flutter / Go / Java / Markdown / Node.js / PHP / Rust / Swift / TypeScript / Zig. Pages live in
 * `../languages/`; settings are `languages.*` / `projectStructure.*`.
 */
import { GO_BUILD_TAG_SECTIONS, GoBuildTagsPage } from "../languages/GoBuildTags";
import { GO_MODULE_SECTIONS, GoModulesPage } from "../languages/GoModules";
import { lazyPage } from "./lazyPage";
import type { PageSpec } from "./spec";

const PythonInterpreterPage = lazyPage("python.interpreter", () =>
  import("../languages/PythonInterpreterPage").then((m) => m.PythonInterpreterPage),
);
const PythonInterpretersPage = lazyPage("python.interpreters", () =>
  import("../languages/PythonInterpretersPage").then((m) => m.PythonInterpretersPage),
);
const GoPage = lazyPage("languages.go", () => import("../languages/LanguagePages").then((m) => m.GoPage));
const JavaPage = lazyPage("languages.java", () => import("../languages/LanguagePages").then((m) => m.JavaPage));
const NodePage = lazyPage("languages.node", () => import("../languages/LanguagePages").then((m) => m.NodePage));
const MarkdownPage = lazyPage("languages.markdown", () =>
  import("../languages/MarkdownPage").then((m) => m.MarkdownPage),
);
const PrettierPage = lazyPage("languages.prettier", () =>
  import("../languages/FormatterPage").then((m) => m.PrettierPage),
);
const OxfmtPage = lazyPage("languages.oxfmt", () => import("../languages/FormatterPage").then((m) => m.OxfmtPage));
const BiomePage = lazyPage("languages.biome", () => import("../languages/FormatterPage").then((m) => m.BiomePage));
const DprintPage = lazyPage("languages.dprint", () => import("../languages/FormatterPage").then((m) => m.DprintPage));
const PythonTestingPage = lazyPage("python.testing", () =>
  import("../languages/PythonTestingPage").then((m) => m.PythonTestingPage),
);
const PythonProfilerPage = lazyPage("python.profiler", () =>
  import("../languages/PythonProfilerPage").then((m) => m.PythonProfilerPage),
);
const DocstringsPage = lazyPage("python.docstrings", () =>
  import("../languages/DocstringsPage").then((m) => m.DocstringsPage),
);
const ExternalDocumentationPage = lazyPage("python.externalDocumentation", () =>
  import("../languages/ExternalDocumentationPage").then((m) => m.ExternalDocumentationPage),
);
const RuffPage = lazyPage("python.ruff", () => import("../languages/FormatterPage").then((m) => m.RuffPage));
const BlackPage = lazyPage("python.black", () => import("../languages/FormatterPage").then((m) => m.BlackPage));
const PhpPage = lazyPage("languages.php", () => import("../languages/LanguagePages").then((m) => m.PhpPage));
const RubyPage = lazyPage("languages.ruby", () => import("../languages/LanguagePages").then((m) => m.RubyPage));
const RustPage = lazyPage("languages.rust", () => import("../languages/LanguagePages").then((m) => m.RustPage));
const TypeScriptPage = lazyPage("languages.typescript", () =>
  import("../languages/LanguagePages").then((m) => m.TypeScriptPage),
);
const FlutterPage = lazyPage("languages.flutter", () =>
  import("../languages/LanguagePages").then((m) => m.FlutterPage),
);
const JsonSchemasEditor = lazyPage("languages.jsonSchemas", () =>
  import("./JsonSchemasBody").then((m) => m.JsonSchemasEditor),
);
const DotnetPage = lazyPage("languages.dotnet", () => import("../languages/DotnetPage").then((m) => m.DotnetPage));
const UnityPage = lazyPage("languages.unity", () => import("../languages/LanguagePages").then((m) => m.UnityPage));
const ZigPage = lazyPage("languages.zig", () => import("../languages/LanguagePages").then((m) => m.ZigPage));
const AndroidPage = lazyPage("languages.android", () => import("../languages/AndroidPage").then((m) => m.AndroidPage));
const SwiftPage = lazyPage("languages.swift", () => import("../languages/LanguagePages").then((m) => m.SwiftPage));

export const LANGUAGES_GROUP = "Languages & Frameworks";

export const LANGUAGE_PAGES: PageSpec[] = [
  {
    // PyCharm's "Python" settings folder: its pages nest under this id.
    id: "python",
    title: "Python",
    group: LANGUAGES_GROUP,
    order: 403,
    keywords: ["python", "interpreters", "dependencies", "packages", "virtualenv", "venv", "ruff"],
  },
  {
    id: "python.interpreter",
    projectScope: true,
    defaultScope: "project",
    title: "Dependencies",
    group: LANGUAGES_GROUP,
    order: 403.1,
    keywords: [
      "python interpreter",
      "project interpreter",
      "interpreter",
      "sdk",
      "virtualenv",
      "venv",
      "conda",
      "pyenv",
      "plots",
      "matplotlib",
      "sciview",
      "ipython",
      "magics",
      "dependencies",
      "packages",
      "pip",
      "install package",
      "add interpreter",
      "activate virtualenv",
    ],
    component: PythonInterpreterPage,
  },
  {
    id: "python.interpreters",
    title: "All Interpreters",
    group: LANGUAGES_GROUP,
    order: 403,
    keywords: [
      "python interpreters",
      "all interpreters",
      "interpreter list",
      "add interpreter",
      "remove interpreter",
      "delete interpreter",
      "hide other projects",
      "show interpreter paths",
      "sdk",
      "virtualenv",
      "venv",
      "conda",
      "pyenv",
      "poetry",
      "uv",
    ],
    component: PythonInterpretersPage,
  },
  {
    id: "languages.dotnet",
    title: ".NET",
    group: LANGUAGES_GROUP,
    order: 388,
    keywords: ["dotnet", "c#", "csharp", ".net sdk", "global.json", "rollForward"],
    component: DotnetPage,
  },
  {
    id: "languages.flutter",
    projectScope: true,
    defaultScope: "project",
    title: "Flutter",
    group: LANGUAGES_GROUP,
    order: 389,
    keywords: ["flutter sdk path", "dart sdk", "flutter", "dart", "pub", "flutter daemon"],
    component: FlutterPage,
  },
  {
    id: "languages.go",
    projectScope: true,
    defaultScope: "project",
    title: "Go",
    group: LANGUAGES_GROUP,
    order: 390,
    keywords: ["goroot", "gopath", "go sdk", "gopls", "gofumpt", "format"],
    component: GoPage,
  },
  {
    id: "languages.go.buildTags",
    title: "Build Tags",
    group: LANGUAGES_GROUP,
    order: 391,
    projectScope: true,
    defaultScope: "project",
    ownScopeSwitch: true,
    sections: GO_BUILD_TAG_SECTIONS,
    component: GoBuildTagsPage,
  },
  {
    id: "languages.go.modules",
    title: "Go Modules",
    group: LANGUAGES_GROUP,
    order: 392,
    projectScope: true,
    defaultScope: "project",
    ownScopeSwitch: true,
    sections: GO_MODULE_SECTIONS,
    component: GoModulesPage,
  },
  {
    id: "languages.java",
    projectScope: true,
    defaultScope: "project",
    title: "Java",
    group: LANGUAGES_GROUP,
    order: 395,
    keywords: [
      "jdk",
      "project sdk",
      "java home",
      "jdtls",
      "language server jdk",
      "jdk for importer",
      "jvm options",
      "vmargs",
      "lombok",
      "javaagent",
      "eclipse jdt",
      "shared jdtls",
      "linked builds",
      "server process",
    ],
    component: JavaPage,
  },
  {
    id: "languages.node",
    projectScope: true,
    defaultScope: "project",
    title: "JavaScript Runtime",
    group: LANGUAGES_GROUP,
    order: 397,
    keywords: ["node.js", "node interpreter", "package manager", "npm", "pnpm", "yarn", "bun", "deno", "nvm"],
    component: NodePage,
  },
  {
    // Global only, like IDEA's application-level Markdown settings.
    id: "languages.markdown",
    title: "Markdown",
    group: LANGUAGES_GROUP,
    order: 400,
    keywords: [
      "markdown",
      "default view mode",
      "live preview",
      "preview only",
      "preview layout",
      "stacked",
      "soft line breaks",
      "line breaks",
      "newline",
      "font size",
      "jupyter",
      "notebook",
      "run commands",
      "code block",
    ],
    component: MarkdownPage,
  },
  {
    // IDEA's Schemas and DTDs › JSON Schema Mappings; project settings, so they can be shared.
    id: "languages.jsonSchemas",
    projectScope: true,
    defaultScope: "project",
    title: "JSON Schema Mappings",
    group: LANGUAGES_GROUP,
    order: 400.5,
    keywords: ["json", "yaml", "schema", "schemastore", "validation", "completion", "file match", "dtd"],
    sections: [
      {
        options: [
          {
            kind: "custom",
            label: "JSON Schema Mappings",
            keywords: ["Name", "Schema file or URL", "Files"],
            component: JsonSchemasEditor,
          },
        ],
      },
    ],
  },
  {
    id: "languages.prettier",
    projectScope: true,
    defaultScope: "project",
    title: "Prettier",
    group: LANGUAGES_GROUP,
    order: 403.5,
    keywords: ["formatter", "prettier", "markdown", "yaml", "css", "format on save", "node_modules"],
    component: PrettierPage,
  },
  {
    id: "languages.oxfmt",
    projectScope: true,
    defaultScope: "project",
    title: "oxfmt",
    group: LANGUAGES_GROUP,
    order: 403.6,
    keywords: ["formatter", "oxfmt", "oxc", ".oxfmtrc.json", "format on save", "node_modules"],
    component: OxfmtPage,
  },
  {
    id: "languages.biome",
    projectScope: true,
    defaultScope: "project",
    title: "Biome",
    group: LANGUAGES_GROUP,
    order: 403.7,
    keywords: ["formatter", "linter", "biome", "biome.json", "format on save", "node_modules"],
    component: BiomePage,
  },
  {
    id: "languages.dprint",
    projectScope: true,
    defaultScope: "project",
    title: "dprint",
    group: LANGUAGES_GROUP,
    order: 403.8,
    keywords: ["formatter", "dprint", "dprint.json", "format on save", "node_modules"],
    component: DprintPage,
  },
  {
    id: "python.docstrings",
    title: "Docstrings",
    group: LANGUAGES_GROUP,
    order: 403.2,
    keywords: [
      "docstrings",
      "docstring format",
      "documentation string format",
      "restructuredtext",
      "epytext",
      "google",
      "numpy",
      "plain",
    ],
    component: DocstringsPage,
  },
  {
    id: "python.externalDocumentation",
    title: "External Documentation",
    group: LANGUAGES_GROUP,
    order: 403.21,
    keywords: [
      "external documentation",
      "documentation url",
      "url mappings",
      "prefix",
      "mappings",
      "standard library",
      "third-party",
      "shift+f1",
      "python",
    ],
    component: ExternalDocumentationPage,
  },
  {
    id: "python.testing",
    projectScope: true,
    defaultScope: "project",
    title: "Testing",
    group: LANGUAGES_GROUP,
    order: 403.25,
    keywords: ["default test runner", "test runner", "pytest", "unittest", "testing", "integrated tools"],
    component: PythonTestingPage,
  },
  {
    id: "python.profiler",
    projectScope: true,
    title: "Profiler",
    group: LANGUAGES_GROUP,
    order: 403.27,
    keywords: ["profiler", "profile", "cprofile", "py-spy", "yappi", "performance"],
    component: PythonProfilerPage,
  },
  {
    id: "python.ruff",
    projectScope: true,
    defaultScope: "project",
    title: "Ruff",
    group: LANGUAGES_GROUP,
    order: 403.3,
    keywords: [
      "formatter",
      "ruff",
      "python",
      "configuration directory",
      "pyproject.toml",
      "ruff.toml",
      "format on save",
      "fix on save",
      "safe lint fixes",
    ],
    component: RuffPage,
  },
  {
    id: "python.black",
    projectScope: true,
    defaultScope: "project",
    title: "Black formatter",
    group: LANGUAGES_GROUP,
    order: 403.4,
    keywords: ["formatter", "black", "python", "pyproject.toml", "tool.black", "format on save"],
    component: BlackPage,
  },
  {
    id: "languages.php",
    projectScope: true,
    defaultScope: "project",
    title: "PHP",
    group: LANGUAGES_GROUP,
    order: 403.2,
    keywords: [
      "php interpreter",
      "cli interpreter",
      "language level",
      "php version",
      "xdebug",
      "php",
      "composer",
      "phpunit",
      "phpstan",
      "phpstan.neon",
      "php-cs-fixer",
      "laravel pint",
      "pint",
      "pint.json",
      "formatter",
      "xampp",
      "herd",
      "homebrew",
      "phpbrew",
    ],
    component: PhpPage,
  },
  {
    id: "languages.ruby",
    projectScope: true,
    defaultScope: "project",
    title: "Ruby",
    group: LANGUAGES_GROUP,
    order: 403.8,
    keywords: ["ruby interpreter", "rbenv", "rvm", "chruby", "bundler", "gems", "rake", "rspec"],
    component: RubyPage,
  },
  {
    id: "languages.rust",
    projectScope: true,
    defaultScope: "project",
    title: "Rust",
    group: LANGUAGES_GROUP,
    order: 404,
    keywords: [
      "toolchain",
      "rustup",
      "standard library",
      "external linter",
      "clippy",
      "cargo check",
      "rustfmt",
      "rust-analyzer",
    ],
    component: RustPage,
  },
  {
    id: "languages.typescript",
    projectScope: true,
    defaultScope: "project",
    title: "TypeScript",
    group: LANGUAGES_GROUP,
    order: 405,
    keywords: ["typescript version", "tsdk", "tsserver", "node_modules", "vtsls", "tsserver log"],
    component: TypeScriptPage,
  },
  {
    id: "languages.android",
    projectScope: true,
    defaultScope: "project",
    title: "Android",
    group: LANGUAGES_GROUP,
    order: 388.5,
    keywords: [
      "android sdk",
      "android_home",
      "android_sdk_root",
      "sdk.dir",
      "local.properties",
      "sdkmanager",
      "platform-tools",
      "build variant",
      "layout preview",
      "preview engine",
      "preview cache",
      "jdk 21",
      "default device",
      "default theme",
    ],
    component: AndroidPage,
  },
  {
    id: "languages.unity",
    projectScope: true,
    title: "Unity",
    group: LANGUAGES_GROUP,
    order: 405.5,
    keywords: ["unity editor", "refresh assets", "auto refresh", "save", "play mode"],
    component: UnityPage,
  },
  {
    id: "languages.swift",
    projectScope: true,
    defaultScope: "project",
    title: "Swift",
    group: LANGUAGES_GROUP,
    order: 404.5,
    keywords: ["xcode", "xcode version", "developer_dir", "xcode-select", "sourcekit-lsp", "xcodebuild", "ios"],
    component: SwiftPage,
  },
  {
    id: "languages.zig",
    projectScope: true,
    defaultScope: "project",
    title: "Zig",
    group: LANGUAGES_GROUP,
    order: 406,
    keywords: ["zig toolchain", "zls", "zig build", "build.zig", "build.zig.zon"],
    component: ZigPage,
  },
];
