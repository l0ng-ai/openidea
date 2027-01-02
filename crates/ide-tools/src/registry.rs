//! The installable tools, keyed by the server / adapter `name` used in
//! `languages/*.toml`.

use crate::platform::{Arch, AssetRule, Os, any_arch, rule};
use serde::Serialize;
use specta::Type;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ToolKind {
    LanguageServer,
    Debugger,
    /// Loaded into another tool's process, e.g. a jdtls agent.
    Plugin,
    Formatter,
    /// A command the IDE itself runs, e.g. the Dev Containers CLI.
    Cli,
}

/// Where release archives come from.
#[derive(Clone, Copy, Debug)]
pub enum ReleaseSource {
    /// Official LTS distribution with the npm that ships with it.
    Node,
    /// One pinned archive, verified against its SHA-256 before extraction.
    Fixed { version: &'static str, url: &'static str, sha256: &'static str },
    /// Latest GitHub release of `owner/repo`; assets plus links in the release notes.
    GitHub { repo: &'static str },
    /// Assets from a specific GitHub release tag.
    GitHubTag { repo: &'static str, tag: &'static str },
    /// `api.releases.hashicorp.com` product.
    HashiCorp { product: &'static str },
    /// Latest Eclipse JDT LS milestone tarball from download.eclipse.org.
    EclipseJdtls,
    /// Latest version of a VS Code extension (`.vsix`) on open-vsx.org.
    OpenVsx { namespace: &'static str, extension: &'static str },
    /// Latest release of a Maven Central artifact (the `.jar` itself).
    MavenCentral { group: &'static str, artifact: &'static str },
}

#[derive(Clone, Copy, Debug)]
pub enum Method {
    /// An app-owned plugin jar, materialized without a network download.
    Bundled { filename: &'static str, version: &'static str, bytes: &'static [u8] },
    /// `rustup component add <component>`.
    Rustup { component: &'static str },
    /// npm / pnpm packages installed into `<tools>/node_modules`; the first is the primary one.
    Npm { packages: &'static [&'static str] },
    /// `go install <module>` with `GOBIN=<tools>/<name>/bin`.
    Go { module: &'static str },
    /// A private virtualenv at `<tools>/<name>/venv` (uv when available).
    PipVenv { package: &'static str },
    /// `python3 -m pip install --user <package>`; detected by importing `module`.
    PipUser { package: &'static str, module: &'static str },
    /// A pure-Python package unpacked into `<tools>/<name>/lib` (`pip install --target`,
    /// universal wheel), put on `PYTHONPATH` of whichever interpreter runs it.
    PipTarget { package: &'static str, module: &'static str },
    /// `gem install` into `<tools>/<name>/gems`, launched through `GEM_HOME` wrappers in `bin/`.
    Gem { gem: &'static str },
    /// `gem install <gem>` into the active Ruby (the project's, installed from a project window),
    /// launched through that Ruby's own executables. For tools that re-launch themselves under
    /// Bundler (ruby-lsp), which breaks in a gem home under a path with spaces
    /// (`~/Library/Application Support`: Bundler `exec`s a lone path string, and Ruby splits it).
    GemActive { gem: &'static str },
    /// `dotnet tool install --tool-path <tools>/<name>/tool <package>`, launched
    /// through `DOTNET_ROOT` wrappers in `bin/`. `prerelease` installs the newest version,
    /// prerelease or not, for packages that publish no stable one; `min_sdk` is the lowest
    /// .NET SDK major that can install the package (0: any).
    DotnetTool { package: &'static str, prerelease: bool, min_sdk: u32 },
    /// Platform archive download into `<tools>/<name>/`.
    Release { source: ReleaseSource, assets: &'static [AssetRule], locate: &'static [&'static str] },
}

impl Method {
    pub fn label(&self) -> &'static str {
        match self {
            Method::Bundled { .. } => "Bundled",
            Method::Rustup { .. } => "rustup",
            Method::Npm { .. } => "npm",
            Method::Go { .. } => "go install",
            Method::Gem { .. } => "gem",
            Method::GemActive { .. } => "gem (project Ruby)",
            Method::DotnetTool { .. } => "dotnet tool",
            Method::PipVenv { .. } => "pip (virtualenv)",
            Method::PipUser { .. } => "pip --user",
            Method::PipTarget { .. } => "pip (private copy)",
            Method::Release { source: ReleaseSource::HashiCorp { .. }, .. } => "HashiCorp release",
            Method::Release { source: ReleaseSource::EclipseJdtls, .. } => "Eclipse download",
            Method::Release { source: ReleaseSource::OpenVsx { .. }, .. } => "Open VSX",
            Method::Release { source: ReleaseSource::MavenCentral { .. }, .. } => "Maven Central",
            Method::Release { source: ReleaseSource::Fixed { .. } | ReleaseSource::Node, .. } => "Verified download",
            Method::Release { .. } => "GitHub release",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct ToolSpec {
    pub name: &'static str,
    pub display: &'static str,
    pub kind: ToolKind,
    /// Executables provided; the first is the one launched by the IDE. A `.jar`
    /// is a plugin bundle loaded by another tool (copied to `bin/` under this name).
    pub commands: &'static [&'static str],
    pub method: Method,
    /// Used when the primary installer is unavailable.
    pub fallback: Option<Method>,
    /// Version query: a command (looked up next to the main binary first) and its args.
    pub version: Option<(&'static str, &'static [&'static str])>,
    pub homepage: &'static str,
    /// Runtimes the tool runs on, found on `PATH`: command and why it is needed.
    pub needs: &'static [(&'static str, &'static str)],
}

impl ToolSpec {
    pub fn asset_rules(&self) -> &'static [AssetRule] {
        match self.method {
            Method::Release { assets, .. } => assets,
            _ => &[],
        }
    }
}

use Arch::{Arm64, X64};
use Os::{Linux, Mac, Windows};
use ToolKind::{Cli, Debugger, Formatter, LanguageServer, Plugin};

const V: Option<(&str, &[&str])> = None;
const JAVA: &[(&str, &str)] = &[("java", "Java is required (https://adoptium.net)")];
const NODE: &[(&str, &str)] = &[("node", "Node.js is required (https://nodejs.org)")];
const ELIXIR: &[(&str, &str)] = &[("elixir", "Elixir is required (https://elixir-lang.org/install.html)")];
const ELIXIR_LS_ASSETS: &[AssetRule] =
    &[any_arch(Mac, "elixir-ls-v*.zip"), any_arch(Linux, "elixir-ls-v*.zip"), any_arch(Windows, "elixir-ls-v*.zip")];
const fn ver(cmd: &'static str) -> Option<(&'static str, &'static [&'static str])> {
    Some((cmd, &["--version"]))
}

/// The TypeScript these npm servers load as a library (`tsserver.js`, `ts.server`):
/// TypeScript 7 (the native port) ships neither, and `@latest` resolves to it.
pub const TYPESCRIPT: &str = "typescript@6";

/// The CSS Modules tsserver plugin vtsls loads, at an exact version: a newer one comes with a
/// new pin here (the installed one then reads as missing and is offered again).
pub const CSS_MODULES_KIT: &str = "@css-modules-kit/ts-plugin@1.4.2";

/// The tsserver plugin for CSS in styled-components / emotion templates, pinned likewise.
pub const TYPESCRIPT_STYLED_PLUGIN: &str = "@styled/typescript-styled-plugin@1.1.1";

pub static TOOLS: &[ToolSpec] = &[
    ToolSpec {
        name: "unity-debug",
        display: "Unity Debugger",
        kind: Debugger,
        commands: &["unity-debug"],
        method: Method::Release {
            source: ReleaseSource::Fixed {
                version: "3.0.1",
                url: "https://github.com/Unity-Technologies/vscode-unity-debug/releases/download/Version-3.0.1/unity-debug-3.0.1.vsix",
                sha256: "4fa00660e0b52b0413726f80962e7d3d6efd41ac6cfd4df39520cae4a8ba5bd0",
            },
            assets: &[any_arch(Mac, "*.vsix"), any_arch(Linux, "*.vsix"), any_arch(Windows, "*.vsix")],
            locate: &["UnityDebug.exe"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/Unity-Technologies/vscode-unity-debug",
        needs: if cfg!(windows) {
            &[]
        } else {
            &[("mono", "Mono is required to run the Unity debugger (https://www.mono-project.com)")]
        },
    },
    ToolSpec {
        name: "prettier",
        display: "Prettier",
        kind: Formatter,
        commands: &["prettier"],
        method: Method::Npm { packages: &["prettier"] },
        fallback: None,
        version: ver("prettier"),
        needs: NODE,
        homepage: "https://prettier.io",
    },
    ToolSpec {
        name: crate::node::NAME,
        display: "Node.js (IDE tools)",
        kind: Cli,
        commands: &["node"],
        method: Method::Release {
            source: ReleaseSource::Node,
            assets: &[
                any_arch(Mac, "*.tar.xz"),
                any_arch(Linux, "*.tar.xz"),
                any_arch(Linux, "*.tar.gz"),
                any_arch(Windows, "*.zip"),
            ],
            locate: &["node"],
        },
        fallback: None,
        version: V,
        needs: &[],
        homepage: "https://nodejs.org",
    },
    ToolSpec {
        name: "devcontainer",
        display: "Dev Containers CLI",
        kind: Cli,
        commands: &["devcontainer"],
        method: Method::Npm { packages: &["@devcontainers/cli"] },
        fallback: None,
        version: ver("devcontainer"),
        needs: NODE,
        homepage: "https://github.com/devcontainers/cli",
    },
    // A native Rust port of the Dev Containers CLI: same `devcontainer up` flags and result, no Node.js.
    ToolSpec {
        name: "devcontainer-rs",
        display: "Dev Containers CLI (Rust)",
        kind: Cli,
        commands: &["devcontainer"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "jooh/devcontainer-rs" },
            assets: &[
                rule(Mac, Arm64, "devcontainer-aarch64-apple-darwin.tar.gz"),
                rule(Mac, X64, "devcontainer-x86_64-apple-darwin.tar.gz"),
                rule(Linux, Arm64, "devcontainer-aarch64-unknown-linux-musl.tar.gz"),
                rule(Linux, X64, "devcontainer-x86_64-unknown-linux-musl.tar.gz"),
            ],
            locate: &["devcontainer"],
        },
        fallback: None,
        version: ver("devcontainer"),
        needs: &[],
        homepage: "https://github.com/jooh/devcontainer-rs",
    },
    ToolSpec {
        name: "gh",
        display: "GitHub CLI",
        kind: Cli,
        commands: &["gh"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "cli/cli" },
            assets: &[
                rule(Mac, Arm64, "gh_*_macOS_arm64.zip"),
                rule(Mac, X64, "gh_*_macOS_amd64.zip"),
                rule(Linux, Arm64, "gh_*_linux_arm64.tar.gz"),
                rule(Linux, X64, "gh_*_linux_amd64.tar.gz"),
                rule(Windows, Arm64, "gh_*_windows_arm64.zip"),
                rule(Windows, X64, "gh_*_windows_amd64.zip"),
            ],
            locate: &["gh"],
        },
        fallback: None,
        version: ver("gh"),
        needs: &[],
        homepage: "https://cli.github.com",
    },
    // Run by the IDE on Swift files below a `.swiftlint.yml` (not a language server).
    ToolSpec {
        name: "swiftlint",
        display: "SwiftLint",
        kind: Cli,
        commands: &["swiftlint"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "realm/SwiftLint" },
            assets: &[
                any_arch(Mac, "portable_swiftlint.zip"),
                rule(Linux, X64, "swiftlint_linux_amd64.zip"),
                rule(Linux, Arm64, "swiftlint_linux_arm64.zip"),
                rule(Windows, X64, "SwiftLint.amd64.zip"),
                rule(Windows, Arm64, "SwiftLint.arm64.zip"),
            ],
            locate: &["swiftlint"],
        },
        fallback: None,
        version: ver("swiftlint"),
        needs: &[],
        homepage: "https://realm.github.io/SwiftLint/",
    },
    ToolSpec {
        name: "oxfmt",
        display: "oxfmt",
        kind: Formatter,
        commands: &["oxfmt"],
        method: Method::Npm { packages: &["oxfmt"] },
        fallback: None,
        version: ver("oxfmt"),
        needs: NODE,
        homepage: "https://oxc.rs/docs/guide/usage/formatter",
    },
    ToolSpec {
        name: "dprint",
        display: "dprint",
        kind: Formatter,
        commands: &["dprint"],
        method: Method::Npm { packages: &["dprint"] },
        fallback: None,
        version: ver("dprint"),
        needs: NODE,
        homepage: "https://dprint.dev",
    },
    ToolSpec {
        name: "oxlint",
        display: "oxlint",
        kind: LanguageServer,
        commands: &["oxlint"],
        method: Method::Npm { packages: &["oxlint"] },
        fallback: None,
        version: ver("oxlint"),
        needs: NODE,
        homepage: "https://oxc.rs/docs/guide/usage/linter",
    },
    // Linter and formatter: `biome lsp-proxy` lints, and Reformat Code runs `biome format`.
    ToolSpec {
        name: "biome",
        display: "Biome",
        kind: LanguageServer,
        commands: &["biome"],
        method: Method::Npm { packages: &["@biomejs/biome"] },
        fallback: None,
        version: ver("biome"),
        needs: NODE,
        homepage: "https://biomejs.dev",
    },
    ToolSpec {
        name: "eslint",
        display: "ESLint Language Server",
        kind: LanguageServer,
        commands: &["vscode-eslint-language-server"],
        method: Method::Npm { packages: &["vscode-langservers-extracted"] },
        fallback: None,
        version: V,
        homepage: "https://github.com/hrsh7th/vscode-langservers-extracted",
        needs: NODE,
    },
    ToolSpec {
        name: "stylelint",
        display: "Stylelint Language Server",
        kind: LanguageServer,
        commands: &["stylelint-language-server"],
        method: Method::Npm { packages: &["@stylelint/language-server"] },
        fallback: None,
        version: V,
        homepage: "https://github.com/stylelint/vscode-stylelint",
        needs: NODE,
    },
    ToolSpec {
        name: "rust-analyzer",
        display: "rust-analyzer",
        kind: LanguageServer,
        commands: &["rust-analyzer"],
        method: Method::Rustup { component: "rust-analyzer" },
        fallback: Some(Method::Release {
            source: ReleaseSource::OpenVsx { namespace: "rust-lang", extension: "rust-analyzer" },
            assets: &[
                rule(Mac, Arm64, "rust-lang.rust-analyzer-*@darwin-arm64.vsix"),
                rule(Mac, X64, "rust-lang.rust-analyzer-*@darwin-x64.vsix"),
                rule(Linux, Arm64, "rust-lang.rust-analyzer-*@linux-arm64.vsix"),
                rule(Linux, X64, "rust-lang.rust-analyzer-*@linux-x64.vsix"),
                rule(Windows, Arm64, "rust-lang.rust-analyzer-*@win32-arm64.vsix"),
                rule(Windows, X64, "rust-lang.rust-analyzer-*@win32-x64.vsix"),
            ],
            locate: &["rust-analyzer"],
        }),
        version: ver("rust-analyzer"),
        homepage: "https://rust-analyzer.github.io",
        needs: &[],
    },
    ToolSpec {
        name: "web-ls",
        display: "web-ls",
        kind: LanguageServer,
        commands: &["web-ls"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "l0ng-ai/web-ls" },
            assets: &[
                rule(Mac, Arm64, "web-ls-macos-aarch64.gz"),
                rule(Mac, X64, "web-ls-macos-x86_64.gz"),
                rule(Linux, Arm64, "web-ls-linux-aarch64.gz"),
                rule(Linux, X64, "web-ls-linux-x86_64.gz"),
                rule(Windows, Arm64, "web-ls-windows-aarch64.zip"),
                rule(Windows, X64, "web-ls-windows-x86_64.zip"),
            ],
            locate: &["web-ls"],
        },
        fallback: None,
        version: ver("web-ls"),
        homepage: "https://github.com/l0ng-ai/web-ls",
        needs: &[],
    },
    ToolSpec {
        name: "vtsls",
        display: "vtsls (TypeScript)",
        kind: LanguageServer,
        commands: &["vtsls"],
        method: Method::Npm { packages: &["@vtsls/language-server"] },
        fallback: None,
        version: V,
        homepage: "https://github.com/yioneko/vtsls",
        needs: &[],
    },
    ToolSpec {
        name: "css-modules-kit",
        display: "CSS Modules Kit (tsserver plugin)",
        kind: Plugin,
        // An npm plugin has no executable: this is the package vtsls loads from `<tools>/node_modules`.
        commands: &["@css-modules-kit/ts-plugin"],
        method: Method::Npm { packages: &[CSS_MODULES_KIT] },
        fallback: None,
        version: V,
        homepage: "https://github.com/mizdra/css-modules-kit",
        needs: &[],
    },
    ToolSpec {
        name: "typescript-styled-plugin",
        display: "typescript-styled-plugin (tsserver plugin)",
        kind: Plugin,
        commands: &["@styled/typescript-styled-plugin"],
        method: Method::Npm { packages: &[TYPESCRIPT_STYLED_PLUGIN] },
        fallback: None,
        version: V,
        homepage: "https://github.com/styled-components/typescript-styled-plugin",
        needs: &[],
    },
    ToolSpec {
        name: "typescript-language-server",
        display: "typescript-language-server",
        kind: LanguageServer,
        commands: &["typescript-language-server"],
        method: Method::Npm { packages: &["typescript-language-server", TYPESCRIPT] },
        fallback: None,
        version: ver("typescript-language-server"),
        homepage: "https://github.com/typescript-language-server/typescript-language-server",
        needs: &[],
    },
    ToolSpec {
        name: "pyright",
        display: "Pyright",
        kind: LanguageServer,
        commands: &["pyright-langserver", "pyright"],
        method: Method::Npm { packages: &["pyright"] },
        fallback: None,
        version: ver("pyright"),
        homepage: "https://github.com/microsoft/pyright",
        needs: &[],
    },
    ToolSpec {
        name: "basedpyright",
        display: "basedpyright",
        kind: LanguageServer,
        commands: &["basedpyright-langserver", "basedpyright"],
        method: Method::PipVenv { package: "basedpyright" },
        fallback: None,
        version: ver("basedpyright"),
        homepage: "https://docs.basedpyright.com",
        needs: &[],
    },
    ToolSpec {
        name: "ty",
        display: "ty (Python)",
        kind: LanguageServer,
        commands: &["ty"],
        method: Method::PipVenv { package: "ty" },
        fallback: None,
        version: ver("ty"),
        homepage: "https://docs.astral.sh/ty/",
        needs: &[],
    },
    ToolSpec {
        name: "pylsp",
        display: "pylsp-rope (Python refactorings)",
        kind: LanguageServer,
        commands: &["pylsp"],
        method: Method::PipVenv { package: "pylsp-rope" },
        fallback: None,
        version: ver("pylsp"),
        homepage: "https://github.com/python-rope/pylsp-rope",
        needs: &[],
    },
    ToolSpec {
        name: "pyrefly",
        display: "Pyrefly (Python)",
        kind: LanguageServer,
        commands: &["pyrefly"],
        method: Method::PipVenv { package: "pyrefly" },
        fallback: None,
        version: ver("pyrefly"),
        homepage: "https://pyrefly.org",
        needs: &[],
    },
    ToolSpec {
        name: "ruff",
        display: "Ruff",
        kind: LanguageServer,
        commands: &["ruff"],
        method: Method::PipVenv { package: "ruff" },
        fallback: None,
        version: ver("ruff"),
        homepage: "https://docs.astral.sh/ruff/",
        needs: &[],
    },
    ToolSpec {
        name: "black",
        display: "Black",
        kind: Formatter,
        commands: &["black"],
        method: Method::PipVenv { package: "black" },
        fallback: None,
        version: ver("black"),
        homepage: "https://black.readthedocs.io",
        needs: &[],
    },
    ToolSpec {
        name: "djlsp",
        display: "Django Template LSP",
        kind: LanguageServer,
        commands: &["djlsp"],
        method: Method::PipVenv { package: "django-template-lsp" },
        fallback: None,
        version: ver("djlsp"),
        homepage: "https://github.com/fourdigits/django-template-lsp",
        needs: &[],
    },
    ToolSpec {
        name: "bash-language-server",
        display: "Bash Language Server",
        kind: LanguageServer,
        commands: &["bash-language-server"],
        method: Method::Npm { packages: &["bash-language-server"] },
        fallback: None,
        version: ver("bash-language-server"),
        homepage: "https://github.com/bash-lsp/bash-language-server",
        needs: &[],
    },
    ToolSpec {
        name: "fish-lsp",
        display: "fish-lsp",
        kind: LanguageServer,
        commands: &["fish-lsp"],
        method: Method::Npm { packages: &["fish-lsp"] },
        fallback: None,
        version: ver("fish-lsp"),
        homepage: "https://github.com/ndonfris/fish-lsp",
        needs: &[("fish", "fish-lsp runs fish (https://fishshell.com)")],
    },
    // Rust linter/formatter for bash, zsh and POSIX sh; `shuck server` speaks LSP over stdio.
    ToolSpec {
        name: "shuck",
        display: "shuck (Shell)",
        kind: LanguageServer,
        commands: &["shuck"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "ewhauser/shuck" },
            assets: &[
                rule(Mac, Arm64, "shuck-cli-aarch64-apple-darwin.tar.xz"),
                rule(Linux, Arm64, "shuck-cli-aarch64-unknown-linux-gnu.tar.xz"),
                rule(Linux, X64, "shuck-cli-x86_64-unknown-linux-gnu.tar.xz"),
                rule(Windows, X64, "shuck-cli-x86_64-pc-windows-msvc.zip"),
            ],
            locate: &["shuck"],
        },
        fallback: None,
        version: ver("shuck"),
        homepage: "https://github.com/ewhauser/shuck",
        needs: &[],
    },
    ToolSpec {
        name: "yaml-language-server",
        display: "YAML Language Server",
        kind: LanguageServer,
        commands: &["yaml-language-server"],
        method: Method::Npm { packages: &["yaml-language-server"] },
        fallback: None,
        version: V,
        homepage: "https://github.com/redhat-developer/yaml-language-server",
        needs: &[],
    },
    ToolSpec {
        name: "vscode-json-language-server",
        display: "JSON Language Server",
        kind: LanguageServer,
        commands: &["vscode-json-language-server"],
        method: Method::Npm { packages: &["vscode-langservers-extracted"] },
        fallback: None,
        version: V,
        homepage: "https://github.com/hrsh7th/vscode-langservers-extracted",
        needs: &[],
    },
    ToolSpec {
        name: "vscode-css-language-server",
        display: "CSS Language Server",
        kind: LanguageServer,
        commands: &["vscode-css-language-server"],
        method: Method::Npm { packages: &["vscode-langservers-extracted"] },
        fallback: None,
        version: V,
        homepage: "https://github.com/hrsh7th/vscode-langservers-extracted",
        needs: &[],
    },
    ToolSpec {
        name: "some-sass-language-server",
        display: "Some Sass Language Server",
        kind: LanguageServer,
        commands: &["some-sass-language-server"],
        method: Method::Npm { packages: &["some-sass-language-server"] },
        fallback: None,
        version: V,
        homepage: "https://github.com/wkillerud/some-sass",
        needs: &[],
    },
    ToolSpec {
        name: "vscode-html-language-server",
        display: "HTML Language Server",
        kind: LanguageServer,
        commands: &["vscode-html-language-server"],
        method: Method::Npm { packages: &["vscode-langservers-extracted"] },
        fallback: None,
        version: V,
        homepage: "https://github.com/hrsh7th/vscode-langservers-extracted",
        needs: &[],
    },
    ToolSpec {
        name: "dockerfile-language-server",
        display: "Dockerfile Language Server",
        kind: LanguageServer,
        commands: &["docker-langserver"],
        method: Method::Npm { packages: &["dockerfile-language-server-nodejs"] },
        fallback: None,
        version: V,
        homepage: "https://github.com/rcjsuen/dockerfile-language-server",
        needs: &[],
    },
    ToolSpec {
        name: "docker-language-server",
        display: "Docker Language Server",
        kind: LanguageServer,
        commands: &["docker-language-server"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "docker/docker-language-server" },
            assets: &[
                rule(Mac, Arm64, "docker-language-server-darwin-arm64-v*"),
                rule(Mac, X64, "docker-language-server-darwin-amd64-v*"),
                rule(Linux, Arm64, "docker-language-server-linux-arm64-v*"),
                rule(Linux, X64, "docker-language-server-linux-amd64-v*"),
                rule(Windows, Arm64, "docker-language-server-windows-arm64-v*.exe"),
                rule(Windows, X64, "docker-language-server-windows-amd64-v*.exe"),
            ],
            locate: &["docker-language-server"],
        },
        fallback: None,
        version: ver("docker-language-server"),
        homepage: "https://github.com/docker/docker-language-server",
        needs: &[],
    },
    ToolSpec {
        name: "astro-ls",
        display: "Astro Language Server",
        kind: LanguageServer,
        commands: &["astro-ls"],
        method: Method::Npm { packages: &["@astrojs/language-server", TYPESCRIPT] },
        fallback: None,
        version: V,
        homepage: "https://github.com/withastro/astro/tree/main/packages/language-tools",
        needs: NODE,
    },
    ToolSpec {
        name: "mdx-language-server",
        display: "MDX Language Server",
        kind: LanguageServer,
        commands: &["mdx-language-server"],
        method: Method::Npm { packages: &["@mdx-js/language-server", TYPESCRIPT] },
        fallback: None,
        version: V,
        homepage: "https://github.com/mdx-js/mdx-analyzer",
        needs: NODE,
    },
    ToolSpec {
        name: "svelte-language-server",
        display: "Svelte Language Server",
        kind: LanguageServer,
        commands: &["svelteserver"],
        // `typescript-svelte-plugin`: vtsls loads it in Svelte projects (`.svelte` imports in TS/JS).
        method: Method::Npm { packages: &["svelte-language-server", TYPESCRIPT, "typescript-svelte-plugin"] },
        fallback: None,
        version: V,
        homepage: "https://github.com/sveltejs/language-tools",
        needs: &[],
    },
    ToolSpec {
        name: "vue-language-server",
        display: "Vue Language Server",
        kind: LanguageServer,
        commands: &["vue-language-server"],
        method: Method::Npm { packages: &["@vue/language-server", TYPESCRIPT] },
        fallback: None,
        version: V,
        homepage: "https://github.com/vuejs/language-tools",
        needs: &[],
    },
    ToolSpec {
        name: "angular-language-server",
        display: "Angular Language Server",
        kind: LanguageServer,
        commands: &["ngserver"],
        // Brings the TypeScript and `@angular/language-service` it loads.
        method: Method::Npm { packages: &["@angular/language-server"] },
        fallback: None,
        version: V,
        homepage: "https://angular.dev/tools/language-service",
        needs: &[],
    },
    ToolSpec {
        name: "tailwindcss-language-server",
        display: "Tailwind CSS Language Server",
        kind: LanguageServer,
        commands: &["tailwindcss-language-server"],
        // Brings Tailwind CSS 3 and 4 for projects whose own `tailwindcss` isn't installed yet.
        method: Method::Npm { packages: &["@tailwindcss/language-server"] },
        fallback: None,
        version: V,
        homepage: "https://github.com/tailwindlabs/tailwindcss-intellisense",
        needs: NODE,
    },
    ToolSpec {
        name: "graphql-lsp",
        display: "GraphQL Language Server",
        kind: LanguageServer,
        commands: &["graphql-lsp"],
        method: Method::Npm { packages: &["graphql-language-service-cli"] },
        fallback: None,
        version: V,
        homepage: "https://github.com/graphql/graphiql",
        needs: &[],
    },
    ToolSpec {
        name: "prisma-language-server",
        display: "Prisma Language Server",
        kind: LanguageServer,
        commands: &["prisma-language-server"],
        method: Method::Npm { packages: &["@prisma/language-server"] },
        fallback: None,
        version: V,
        homepage: "https://github.com/prisma/language-tools",
        needs: &[],
    },
    ToolSpec {
        name: "intelephense",
        display: "Intelephense (PHP)",
        kind: LanguageServer,
        commands: &["intelephense"],
        method: Method::Npm { packages: &["intelephense"] },
        fallback: None,
        version: V,
        homepage: "https://intelephense.com",
        needs: &[],
    },
    ToolSpec {
        name: "phpactor",
        display: "Phpactor (PHP)",
        kind: LanguageServer,
        commands: &["phpactor"],
        // One PHP archive for every platform, run through the project's PHP.
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "phpactor/phpactor" },
            assets: &[
                any_arch(Mac, "phpactor.phar"),
                any_arch(Linux, "phpactor.phar"),
                any_arch(Windows, "phpactor.phar"),
            ],
            locate: &["phpactor.phar"],
        },
        fallback: None,
        version: ver("phpactor"),
        homepage: "https://phpactor.readthedocs.io",
        needs: &[("php", "Phpactor runs on PHP")],
    },
    ToolSpec {
        name: "laravel-lsp",
        display: "Laravel LSP",
        kind: LanguageServer,
        commands: &["laravel-lsp"],
        // Plain binaries per platform (`server-v*-<arch>-<os>[.exe]`).
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "laravel/lsp" },
            assets: &[
                rule(Mac, Arm64, "server-v*-arm64-darwin"),
                rule(Mac, X64, "server-v*-x64-darwin"),
                rule(Linux, Arm64, "server-v*-arm64-linux"),
                rule(Linux, X64, "server-v*-x64-linux"),
                rule(Windows, X64, "server-v*-x64-win32.exe"),
            ],
            locate: &[
                "laravel-lsp",
                "server-v*-arm64-darwin",
                "server-v*-x64-darwin",
                "server-v*-arm64-linux",
                "server-v*-x64-linux",
                "server-v*-x64-win32",
            ],
        },
        fallback: None,
        version: ver("laravel-lsp"),
        homepage: "https://github.com/laravel/lsp",
        needs: &[],
    },
    ToolSpec {
        name: "phpantom",
        display: "PHPantom",
        kind: LanguageServer,
        commands: &["phpantom_lsp"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "PHPantom-dev/phpantom_lsp" },
            assets: &[
                rule(Mac, Arm64, "phpantom_lsp-aarch64-apple-darwin.tar.gz"),
                rule(Mac, X64, "phpantom_lsp-x86_64-apple-darwin.tar.gz"),
                rule(Linux, Arm64, "phpantom_lsp-aarch64-unknown-linux-gnu.tar.gz"),
                rule(Linux, X64, "phpantom_lsp-x86_64-unknown-linux-gnu.tar.gz"),
                rule(Windows, Arm64, "phpantom_lsp-aarch64-pc-windows-msvc.zip"),
                rule(Windows, X64, "phpantom_lsp-x86_64-pc-windows-msvc.zip"),
            ],
            locate: &["phpantom_lsp"],
        },
        fallback: None,
        version: ver("phpantom_lsp"),
        homepage: "https://github.com/PHPantom-dev/phpantom_lsp",
        needs: &[],
    },
    ToolSpec {
        name: "phoxite",
        display: "Phoxite",
        kind: LanguageServer,
        commands: &["phoxite-lsp"],
        // Plain binaries per platform (`phoxite-lsp-<target triple>[.exe]`), each with a
        // `.sha256` beside it.
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "samehelhawary/phoxite" },
            assets: &[
                rule(Mac, Arm64, "phoxite-lsp-aarch64-apple-darwin"),
                rule(Mac, X64, "phoxite-lsp-x86_64-apple-darwin"),
                rule(Linux, Arm64, "phoxite-lsp-aarch64-unknown-linux-gnu"),
                rule(Linux, X64, "phoxite-lsp-x86_64-unknown-linux-gnu"),
                rule(Windows, Arm64, "phoxite-lsp-aarch64-pc-windows-msvc.exe"),
                rule(Windows, X64, "phoxite-lsp-x86_64-pc-windows-msvc.exe"),
            ],
            locate: &[
                "phoxite-lsp",
                "phoxite-lsp-aarch64-apple-darwin",
                "phoxite-lsp-x86_64-apple-darwin",
                "phoxite-lsp-aarch64-unknown-linux-gnu",
                "phoxite-lsp-x86_64-unknown-linux-gnu",
                "phoxite-lsp-aarch64-pc-windows-msvc",
                "phoxite-lsp-x86_64-pc-windows-msvc",
            ],
        },
        fallback: None,
        version: ver("phoxite-lsp"),
        homepage: "https://github.com/samehelhawary/phoxite",
        needs: &[],
    },
    ToolSpec {
        name: "helm-ls",
        display: "helm-ls",
        kind: LanguageServer,
        commands: &["helm_ls"],
        method: Method::Release {
            source: ReleaseSource::GitHubTag { repo: "mrjosh/helm-ls", tag: "v0.5.4" },
            assets: &[
                rule(Mac, Arm64, "helm_ls_darwin_arm64"),
                rule(Mac, X64, "helm_ls_darwin_amd64"),
                rule(Linux, Arm64, "helm_ls_linux_arm64"),
                rule(Linux, X64, "helm_ls_linux_amd64"),
                rule(Windows, X64, "helm_ls_windows_amd64.exe"),
            ],
            locate: &["helm_ls"],
        },
        fallback: None,
        version: Some(("helm_ls", &["version"])),
        homepage: "https://github.com/mrjosh/helm-ls",
        needs: &[],
    },
    ToolSpec {
        name: "gopls",
        display: "gopls",
        kind: LanguageServer,
        commands: &["gopls"],
        method: Method::Go { module: "golang.org/x/tools/gopls@latest" },
        fallback: None,
        version: Some(("gopls", &["version"])),
        homepage: "https://pkg.go.dev/golang.org/x/tools/gopls",
        needs: &[],
    },
    ToolSpec {
        name: "sqls",
        display: "sqls",
        kind: LanguageServer,
        commands: &["sqls"],
        // `go install` needs a C compiler (its Oracle driver uses cgo), which Windows hosts rarely
        // have: take the release build there and on Linux. Those are x64 only, and the macOS one
        // would need Rosetta, so the other hosts keep building it.
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "sqls-server/sqls" },
            assets: &[rule(Linux, X64, "sqls-linux-*.zip"), rule(Windows, X64, "sqls-windows-*.zip")],
            locate: &["sqls"],
        },
        fallback: Some(Method::Go { module: "github.com/sqls-server/sqls@latest" }),
        version: Some(("sqls", &["--version"])),
        homepage: "https://github.com/sqls-server/sqls",
        needs: &[],
    },
    ToolSpec {
        name: "delve",
        display: "Delve (Go debugger)",
        kind: Debugger,
        commands: &["dlv"],
        method: Method::Go { module: "github.com/go-delve/delve/cmd/dlv@latest" },
        fallback: None,
        version: Some(("dlv", &["version"])),
        homepage: "https://github.com/go-delve/delve",
        needs: &[],
    },
    ToolSpec {
        name: "debugpy",
        display: "debugpy (Python debugger)",
        kind: Debugger,
        commands: &["python3"],
        method: Method::PipTarget { package: "debugpy", module: "debugpy" },
        fallback: None,
        version: V,
        homepage: "https://github.com/microsoft/debugpy",
        needs: &[],
    },
    ToolSpec {
        name: "clangd",
        display: "clangd",
        kind: LanguageServer,
        commands: &["clangd"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "clangd/clangd" },
            assets: &[
                any_arch(Mac, "clangd-mac-*.zip"),
                rule(Linux, X64, "clangd-linux-*.zip"),
                rule(Windows, X64, "clangd-windows-*.zip"),
            ],
            locate: &["clangd"],
        },
        fallback: None,
        version: ver("clangd"),
        homepage: "https://clangd.llvm.org",
        needs: &[],
    },
    ToolSpec {
        name: "lua-language-server",
        display: "Lua Language Server",
        kind: LanguageServer,
        commands: &["lua-language-server"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "LuaLS/lua-language-server" },
            assets: &[
                rule(Mac, Arm64, "lua-language-server-*-darwin-arm64.tar.gz"),
                rule(Mac, X64, "lua-language-server-*-darwin-x64.tar.gz"),
                rule(Linux, X64, "lua-language-server-*-linux-x64.tar.gz"),
                rule(Linux, Arm64, "lua-language-server-*-linux-arm64.tar.gz"),
                rule(Windows, X64, "lua-language-server-*-win32-x64.zip"),
            ],
            locate: &["lua-language-server"],
        },
        fallback: None,
        version: ver("lua-language-server"),
        homepage: "https://luals.github.io",
        needs: &[],
    },
    ToolSpec {
        name: "marksman",
        display: "Marksman (Markdown)",
        kind: LanguageServer,
        commands: &["marksman"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "artempyanykh/marksman" },
            assets: &[
                any_arch(Mac, "marksman-macos"),
                rule(Linux, X64, "marksman-linux-x64"),
                rule(Linux, Arm64, "marksman-linux-arm64"),
                rule(Windows, X64, "marksman.exe"),
            ],
            locate: &["marksman"],
        },
        fallback: None,
        version: ver("marksman"),
        homepage: "https://github.com/artempyanykh/marksman",
        needs: &[],
    },
    ToolSpec {
        name: "clif",
        display: "Clif (CFML)",
        kind: LanguageServer,
        commands: &["clif"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "cfmleditor/clif" },
            assets: &[
                rule(Mac, Arm64, "clif-darwin-arm64.tar.gz"),
                rule(Mac, X64, "clif-darwin-amd64.tar.gz"),
                rule(Linux, Arm64, "clif-linux-arm64.tar.gz"),
                rule(Linux, X64, "clif-linux-amd64.tar.gz"),
                rule(Windows, X64, "clif-windows-amd64.zip"),
            ],
            locate: &["clif"],
        },
        fallback: None,
        version: ver("clif"),
        homepage: "https://github.com/cfmleditor/clif",
        needs: &[],
    },
    ToolSpec {
        name: "taplo",
        display: "Taplo (TOML)",
        kind: LanguageServer,
        commands: &["taplo"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "tamasfe/taplo" },
            assets: &[
                rule(Mac, Arm64, "taplo-darwin-aarch64.gz"),
                rule(Mac, X64, "taplo-darwin-x86_64.gz"),
                rule(Linux, X64, "taplo-linux-x86_64.gz"),
                rule(Linux, Arm64, "taplo-linux-aarch64.gz"),
                rule(Windows, X64, "taplo-windows-x86_64.zip"),
                rule(Windows, Arm64, "taplo-windows-aarch64.zip"),
            ],
            locate: &["taplo"],
        },
        fallback: None,
        version: ver("taplo"),
        homepage: "https://taplo.tamasfe.dev",
        needs: &[],
    },
    ToolSpec {
        name: "zls",
        display: "ZLS (Zig)",
        kind: LanguageServer,
        commands: &["zls"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "zigtools/zls" },
            assets: &[
                rule(Mac, Arm64, "zls-aarch64-macos.tar.xz"),
                rule(Mac, X64, "zls-x86_64-macos.tar.xz"),
                rule(Linux, X64, "zls-x86_64-linux.tar.xz"),
                rule(Linux, Arm64, "zls-aarch64-linux.tar.xz"),
                rule(Windows, X64, "zls-x86_64-windows.zip"),
                rule(Windows, Arm64, "zls-aarch64-windows.zip"),
            ],
            locate: &["zls"],
        },
        fallback: None,
        version: ver("zls"),
        homepage: "https://github.com/zigtools/zls",
        needs: &[],
    },
    ToolSpec {
        name: "ols",
        display: "OLS (Odin)",
        kind: LanguageServer,
        commands: &["ols"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "DanielGavin/ols" },
            assets: &[
                rule(Mac, Arm64, "ols-arm64-darwin.zip"),
                rule(Mac, X64, "ols-x86_64-darwin.zip"),
                rule(Linux, X64, "ols-x86_64-unknown-linux-gnu.zip"),
                rule(Linux, Arm64, "ols-arm64-unknown-linux-gnu.zip"),
                rule(Windows, X64, "ols-x86_64-pc-windows-msvc.zip"),
            ],
            // The release names the program after its platform: `ols-x86_64-pc-windows-msvc.exe`.
            locate: &["ols", "ols-*"],
        },
        fallback: None,
        version: Some(("ols", &["version"])),
        homepage: "https://github.com/DanielGavin/ols",
        needs: &[],
    },
    ToolSpec {
        name: "terraform-ls",
        display: "Terraform Language Server",
        kind: LanguageServer,
        commands: &["terraform-ls"],
        method: Method::Release {
            source: ReleaseSource::HashiCorp { product: "terraform-ls" },
            assets: &[
                rule(Mac, Arm64, "terraform-ls_*_darwin_arm64.zip"),
                rule(Mac, X64, "terraform-ls_*_darwin_amd64.zip"),
                rule(Linux, X64, "terraform-ls_*_linux_amd64.zip"),
                rule(Linux, Arm64, "terraform-ls_*_linux_arm64.zip"),
                rule(Windows, X64, "terraform-ls_*_windows_amd64.zip"),
                rule(Windows, Arm64, "terraform-ls_*_windows_arm64.zip"),
            ],
            locate: &["terraform-ls"],
        },
        fallback: None,
        version: Some(("terraform-ls", &["version"])),
        homepage: "https://github.com/hashicorp/terraform-ls",
        needs: &[],
    },
    ToolSpec {
        name: "codelldb",
        display: "CodeLLDB",
        kind: Debugger,
        commands: &["codelldb"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "vadimcn/codelldb" },
            assets: &[
                rule(Mac, Arm64, "codelldb-darwin-arm64.vsix"),
                rule(Mac, Arm64, "codelldb-aarch64-darwin.vsix"),
                rule(Mac, X64, "codelldb-darwin-x64.vsix"),
                rule(Mac, X64, "codelldb-x86_64-darwin.vsix"),
                rule(Linux, X64, "codelldb-linux-x64.vsix"),
                rule(Linux, X64, "codelldb-x86_64-linux.vsix"),
                rule(Linux, Arm64, "codelldb-linux-arm64.vsix"),
                rule(Linux, Arm64, "codelldb-aarch64-linux.vsix"),
                rule(Windows, X64, "codelldb-win32-x64.vsix"),
                rule(Windows, X64, "codelldb-x86_64-windows.vsix"),
            ],
            locate: &["codelldb"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/vadimcn/codelldb",
        needs: &[],
    },
    ToolSpec {
        name: "js-debug",
        display: "JavaScript Debugger (vscode-js-debug)",
        kind: Debugger,
        commands: &["js-debug-adapter"],
        // The standalone DAP server; a Node script, launched through `node` by the bin wrapper.
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "microsoft/vscode-js-debug" },
            assets: &[
                any_arch(Mac, "js-debug-dap-*.tar.gz"),
                any_arch(Linux, "js-debug-dap-*.tar.gz"),
                any_arch(Windows, "js-debug-dap-*.tar.gz"),
            ],
            locate: &["dapDebugServer.js"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/microsoft/vscode-js-debug",
        needs: &[],
    },
    ToolSpec {
        name: "jdtls",
        display: "Eclipse JDT Language Server",
        kind: LanguageServer,
        commands: &["jdtls"],
        method: Method::Release {
            source: ReleaseSource::EclipseJdtls,
            assets: &[
                any_arch(Mac, "jdt-language-server-*.tar.gz"),
                any_arch(Linux, "jdt-language-server-*.tar.gz"),
                any_arch(Windows, "jdt-language-server-*.tar.gz"),
            ],
            locate: &["jdtls", "jdtls.bat"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/eclipse-jdtls/eclipse.jdt.ls",
        needs: &[],
    },
    ToolSpec {
        name: "java-analyzer",
        display: "java-analyzer",
        kind: LanguageServer,
        commands: &["java-analyzer"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "l0ng-ai/java-analyzer" },
            assets: &[
                rule(Mac, Arm64, "java-analyzer-macos-aarch64.gz"),
                rule(Mac, X64, "java-analyzer-macos-x86_64.gz"),
                rule(Linux, Arm64, "java-analyzer-linux-aarch64.gz"),
                rule(Linux, X64, "java-analyzer-linux-x86_64.gz"),
                rule(Windows, Arm64, "java-analyzer-windows-aarch64.zip"),
                rule(Windows, X64, "java-analyzer-windows-x86_64.zip"),
            ],
            locate: &["java-analyzer"],
        },
        fallback: None,
        version: ver("java-analyzer"),
        homepage: "https://github.com/l0ng-ai/java-analyzer",
        needs: &[],
    },
    ToolSpec {
        name: "kmp-lsp",
        display: "kmp-lsp",
        kind: LanguageServer,
        commands: &["kmp-lsp"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "Hessesian/kmp-lsp" },
            // These distributions include the native JAR indexer next to the server.
            // The single-binary .gz and Windows .zip assets do not.
            assets: &[
                rule(Mac, Arm64, "kmp-lsp-darwin-aarch64.tar.gz"),
                rule(Mac, X64, "kmp-lsp-darwin-x86_64.tar.gz"),
                rule(Linux, Arm64, "kmp-lsp-linux-aarch64.tar.gz"),
                rule(Linux, X64, "kmp-lsp-linux-x86_64.tar.gz"),
                rule(Windows, Arm64, "kmp-lsp-win32-arm64-*.vsix"),
                rule(Windows, X64, "kmp-lsp-win32-x64-*.vsix"),
            ],
            locate: &["kmp-lsp"],
        },
        fallback: None,
        version: ver("kmp-lsp"),
        homepage: "https://github.com/Hessesian/kmp-lsp",
        needs: &[],
    },
    ToolSpec {
        name: "java-debug",
        display: "Java Debugger (Microsoft java-debug)",
        kind: Debugger,
        commands: &["com.microsoft.java.debug.plugin.jar"],
        // The jdtls bundle from vscode-java-debug (java-debug itself is EPL-1.0).
        method: Method::Release {
            source: ReleaseSource::OpenVsx { namespace: "vscjava", extension: "vscode-java-debug" },
            assets: &[
                any_arch(Mac, "vscjava.vscode-java-debug-*.vsix"),
                any_arch(Linux, "vscjava.vscode-java-debug-*.vsix"),
                any_arch(Windows, "vscjava.vscode-java-debug-*.vsix"),
            ],
            locate: &["com.microsoft.java.debug.plugin-*.jar"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/microsoft/java-debug",
        needs: &[],
    },
    ToolSpec {
        name: "lombok",
        display: "Lombok (jdtls agent)",
        kind: Plugin,
        commands: &["lombok.jar"],
        // Equinox removed getModuleClassLoader(boolean), breaking lombok.config lookup (lombok#4059);
        // ECJ 3.46.200 keeps the constructor call in a constructor's statements, which
        // @SneakyThrows / @NonNull must not wrap or precede (lombok#4089).
        // Builders on compact record constructors and @SneakyThrows on interface methods need the
        // patches in java/lombok/patches.
        // Return to Maven Central once an official release includes all of these fixes.
        // Source commit, build instructions and checksum: java/lombok/README.md.
        method: Method::Bundled {
            filename: "lombok-1.18.48-openidea.4.jar",
            version: "1.18.48-openidea.4",
            bytes: include_bytes!("../../../java/lombok/lombok-1.18.48-openidea.4.jar"),
        },
        fallback: None,
        version: V,
        homepage: "https://projectlombok.org",
        needs: &[],
    },
    ToolSpec {
        name: "kotlin-lsp",
        display: "Kotlin LSP (JetBrains)",
        kind: LanguageServer,
        commands: &["kotlin-lsp"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "Kotlin/kotlin-lsp" },
            assets: &[
                // Current releases (kotlin-server-*): the CLI distribution is a
                // .sit on macOS, .tar.gz on Linux and .win.zip on Windows. x64 ships as the
                // un-suffixed archive, aarch64 as `-aarch64`; the un-suffixed one
                // comes first in the release notes, which is what the x64 pattern
                // matches first. Without a matching rule the installer used to fall
                // through to a loose `kotlin-*.zip` pattern and POSIX picked the
                // Windows archive (#723).
                rule(Mac, Arm64, "kotlin-server-*-aarch64.sit"),
                rule(Mac, X64, "kotlin-server-*.sit"),
                rule(Linux, Arm64, "kotlin-server-*-aarch64.tar.gz"),
                rule(Linux, X64, "kotlin-server-*.tar.gz"),
                rule(Windows, X64, "kotlin-server-*.win.zip"),
                rule(Windows, Arm64, "kotlin-server-*-aarch64.win.zip"),
                // Old releases named the archives kotlin-lsp-*.
                rule(Mac, Arm64, "kotlin-lsp-*-mac-aarch64.zip"),
                rule(Mac, X64, "kotlin-lsp-*-mac-x64.zip"),
                rule(Linux, X64, "kotlin-lsp-*-linux-x64.zip"),
                rule(Linux, Arm64, "kotlin-lsp-*-linux-aarch64.zip"),
                rule(Windows, X64, "kotlin-lsp-*-win-x64.zip"),
            ],
            // `bin/intellij-server` is the launcher; current releases still ship the
            // `kotlin-lsp.sh` / `kotlin-lsp.cmd` wrappers around it, deprecated, and old ones only those.
            locate: &["intellij-server", "kotlin-lsp", "kotlin-lsp.sh", "kotlin-lsp.cmd"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/Kotlin/kotlin-lsp",
        needs: &[],
    },
    // ElixirLS ships launcher scripts only: on first start they build the server
    // with the Elixir / OTP found for the project (Mix.install, needs network).
    ToolSpec {
        name: "elixir-ls",
        display: "ElixirLS",
        kind: LanguageServer,
        commands: &["elixir-ls"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "elixir-lsp/elixir-ls" },
            assets: ELIXIR_LS_ASSETS,
            locate: &["language_server.sh", "language_server.bat"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/elixir-lsp/elixir-ls",
        needs: ELIXIR,
    },
    ToolSpec {
        name: "elixir-ls-debugger",
        display: "ElixirLS Debugger",
        kind: Debugger,
        commands: &["elixir-ls-debugger"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "elixir-lsp/elixir-ls" },
            assets: ELIXIR_LS_ASSETS,
            locate: &["debug_adapter.sh", "debug_adapter.bat"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/elixir-lsp/elixir-ls",
        needs: ELIXIR,
    },
    ToolSpec {
        name: "buf",
        display: "Buf (Protocol Buffers)",
        kind: LanguageServer,
        commands: &["buf"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "bufbuild/buf" },
            assets: &[
                rule(Mac, Arm64, "buf-Darwin-arm64.tar.gz"),
                rule(Mac, X64, "buf-Darwin-x86_64.tar.gz"),
                rule(Linux, X64, "buf-Linux-x86_64.tar.gz"),
                rule(Linux, Arm64, "buf-Linux-aarch64.tar.gz"),
                rule(Windows, X64, "buf-Windows-x86_64.zip"),
                rule(Windows, Arm64, "buf-Windows-arm64.zip"),
            ],
            locate: &["buf"],
        },
        fallback: None,
        version: ver("buf"),
        homepage: "https://buf.build",
        needs: &[],
    },
    ToolSpec {
        name: "clojure-lsp",
        display: "clojure-lsp",
        kind: LanguageServer,
        commands: &["clojure-lsp"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "clojure-lsp/clojure-lsp" },
            assets: &[
                rule(Mac, Arm64, "clojure-lsp-native-macos-aarch64.zip"),
                rule(Mac, X64, "clojure-lsp-native-macos-amd64.zip"),
                rule(Linux, X64, "clojure-lsp-native-linux-amd64.zip"),
                rule(Linux, Arm64, "clojure-lsp-native-linux-aarch64.zip"),
                rule(Windows, X64, "clojure-lsp-native-windows-amd64.zip"),
            ],
            locate: &["clojure-lsp"],
        },
        fallback: None,
        version: V,
        homepage: "https://clojure-lsp.io",
        needs: &[],
    },
    ToolSpec {
        name: "texlab",
        display: "TexLab (LaTeX)",
        kind: LanguageServer,
        commands: &["texlab"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "latex-lsp/texlab" },
            assets: &[
                rule(Mac, Arm64, "texlab-aarch64-macos.tar.gz"),
                rule(Mac, X64, "texlab-x86_64-macos.tar.gz"),
                rule(Linux, X64, "texlab-x86_64-linux.tar.gz"),
                rule(Linux, Arm64, "texlab-aarch64-linux.tar.gz"),
                rule(Windows, X64, "texlab-x86_64-windows.zip"),
                rule(Windows, Arm64, "texlab-aarch64-windows.zip"),
            ],
            locate: &["texlab"],
        },
        fallback: None,
        version: ver("texlab"),
        homepage: "https://github.com/latex-lsp/texlab",
        needs: &[],
    },
    ToolSpec {
        name: "tinymist",
        display: "Tinymist (Typst)",
        kind: LanguageServer,
        commands: &["tinymist"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "Myriad-Dreamin/tinymist" },
            assets: &[
                rule(Mac, Arm64, "tinymist-aarch64-apple-darwin.tar.gz"),
                rule(Mac, X64, "tinymist-x86_64-apple-darwin.tar.gz"),
                rule(Linux, X64, "tinymist-x86_64-unknown-linux-gnu.tar.gz"),
                rule(Linux, Arm64, "tinymist-aarch64-unknown-linux-gnu.tar.gz"),
                rule(Windows, X64, "tinymist-x86_64-pc-windows-msvc.zip"),
                rule(Windows, Arm64, "tinymist-aarch64-pc-windows-msvc.zip"),
            ],
            locate: &["tinymist"],
        },
        fallback: None,
        version: ver("tinymist"),
        homepage: "https://myriad-dreamin.github.io/tinymist/",
        needs: &[],
    },
    ToolSpec {
        name: "slint-lsp",
        display: "Slint LSP",
        kind: LanguageServer,
        commands: &["slint-lsp"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "slint-ui/slint" },
            assets: &[
                any_arch(Mac, "slint-lsp-universal-apple-darwin.tar.gz"),
                rule(Linux, X64, "slint-lsp-x86_64-unknown-linux-gnu.tar.gz"),
                rule(Linux, Arm64, "slint-lsp-aarch64-unknown-linux-gnu.tar.gz"),
                rule(Windows, X64, "slint-lsp-x86_64-pc-windows-msvc.zip"),
                rule(Windows, Arm64, "slint-lsp-aarch64-pc-windows-msvc.zip"),
            ],
            locate: &["slint-lsp"],
        },
        fallback: None,
        version: ver("slint-lsp"),
        homepage: "https://slint.dev",
        needs: &[],
    },
    ToolSpec {
        name: "neocmakelsp",
        display: "neocmakelsp (CMake)",
        kind: LanguageServer,
        commands: &["neocmakelsp"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "Decodetalkers/neocmakelsp" },
            assets: &[
                any_arch(Mac, "neocmakelsp-universal-apple-darwin.tar.gz"),
                rule(Linux, X64, "neocmakelsp-x86_64-unknown-linux-gnu.tar.gz"),
                rule(Linux, Arm64, "neocmakelsp-aarch64-unknown-linux-gnu.tar.gz"),
                rule(Windows, X64, "neocmakelsp-x86_64-pc-windows-msvc.zip"),
                rule(Windows, Arm64, "neocmakelsp-aarch64-pc-windows-msvc.zip"),
            ],
            locate: &["neocmakelsp"],
        },
        fallback: None,
        version: ver("neocmakelsp"),
        homepage: "https://github.com/Decodetalkers/neocmakelsp",
        needs: &[],
    },
    ToolSpec {
        name: "lemminx",
        display: "LemMinX (XML)",
        kind: LanguageServer,
        commands: &["lemminx"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "redhat-developer/vscode-xml" },
            assets: &[
                rule(Mac, Arm64, "lemminx-osx-aarch_64.zip"),
                rule(Mac, X64, "lemminx-osx-x86_64.zip"),
                rule(Linux, X64, "lemminx-linux-x86_64.zip"),
                rule(Linux, Arm64, "lemminx-linux-aarch_64.zip"),
                rule(Windows, X64, "lemminx-win32.zip"),
            ],
            locate: &["lemminx-*"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/eclipse/lemminx",
        needs: &[],
    },
    ToolSpec {
        name: "perlnavigator",
        display: "Perl Navigator",
        kind: LanguageServer,
        commands: &["perlnavigator"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "bscan/PerlNavigator" },
            assets: &[
                any_arch(Mac, "perlnavigator-macos-x86_64.zip"),
                rule(Linux, X64, "perlnavigator-linux-x86_64.zip"),
                rule(Windows, X64, "perlnavigator-win-x86_64.zip"),
            ],
            locate: &["perlnavigator"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/bscan/PerlNavigator",
        needs: &[("perl", "Perl is required (https://www.perl.org/get.html)")],
    },
    ToolSpec {
        name: "kotlin-language-server",
        display: "Kotlin Language Server (fwcd)",
        kind: LanguageServer,
        commands: &["kotlin-language-server"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "fwcd/kotlin-language-server" },
            assets: &[any_arch(Mac, "server.zip"), any_arch(Linux, "server.zip"), any_arch(Windows, "server.zip")],
            locate: &["kotlin-language-server"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/fwcd/kotlin-language-server",
        needs: JAVA,
    },
    ToolSpec {
        name: "kotlin-debug-adapter",
        display: "Kotlin Debug Adapter",
        kind: Debugger,
        commands: &["kotlin-debug-adapter"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "fwcd/kotlin-debug-adapter" },
            assets: &[any_arch(Mac, "adapter.zip"), any_arch(Linux, "adapter.zip"), any_arch(Windows, "adapter.zip")],
            locate: &["kotlin-debug-adapter"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/fwcd/kotlin-debug-adapter",
        needs: JAVA,
    },
    ToolSpec {
        name: "netcoredbg",
        display: "netcoredbg (.NET debugger)",
        kind: Debugger,
        commands: &["netcoredbg"],
        method: Method::Release {
            source: ReleaseSource::GitHub { repo: "Samsung/netcoredbg" },
            assets: &[
                rule(Mac, Arm64, "netcoredbg-osx-arm64.zip"),
                rule(Linux, X64, "netcoredbg-linux-amd64.tar.gz"),
                rule(Linux, Arm64, "netcoredbg-linux-arm64.tar.gz"),
                rule(Windows, X64, "netcoredbg-win64.zip"),
            ],
            locate: &["netcoredbg"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/Samsung/netcoredbg",
        needs: &[],
    },
    ToolSpec {
        name: "bash-debug",
        display: "Bash Debug",
        kind: Debugger,
        commands: &["bash-debug-adapter"],
        method: Method::Release {
            source: ReleaseSource::OpenVsx { namespace: "rogalmic", extension: "bash-debug" },
            assets: &[
                any_arch(Mac, "rogalmic.bash-debug-*.vsix"),
                any_arch(Linux, "rogalmic.bash-debug-*.vsix"),
                any_arch(Windows, "rogalmic.bash-debug-*.vsix"),
            ],
            locate: &["bashDebug.js"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/rogalmic/vscode-bash-debug",
        needs: NODE,
    },
    ToolSpec {
        name: "php-debug",
        display: "PHP Debug (Xdebug)",
        kind: Debugger,
        commands: &["php-debug-adapter"],
        method: Method::Release {
            source: ReleaseSource::OpenVsx { namespace: "xdebug", extension: "php-debug" },
            assets: &[
                any_arch(Mac, "xdebug.php-debug-*.vsix"),
                any_arch(Linux, "xdebug.php-debug-*.vsix"),
                any_arch(Windows, "xdebug.php-debug-*.vsix"),
            ],
            locate: &["phpDebug.js"],
        },
        fallback: None,
        version: V,
        homepage: "https://github.com/xdebug/vscode-php-debug",
        needs: NODE,
    },
    ToolSpec {
        name: "ruby-lsp",
        display: "Ruby LSP (Shopify)",
        kind: LanguageServer,
        commands: &["ruby-lsp"],
        method: Method::GemActive { gem: "ruby-lsp" },
        fallback: None,
        version: V,
        homepage: "https://shopify.github.io/ruby-lsp",
        needs: &[],
    },
    ToolSpec {
        name: "solargraph",
        display: "Solargraph (Ruby)",
        kind: LanguageServer,
        commands: &["solargraph"],
        method: Method::Gem { gem: "solargraph" },
        fallback: None,
        version: ver("solargraph"),
        homepage: "https://solargraph.org",
        needs: &[],
    },
    ToolSpec {
        name: "roslyn-language-server",
        display: "Roslyn (C#)",
        kind: LanguageServer,
        commands: &["roslyn-language-server"],
        // Prerelease builds only, as platform-specific tool packages: the .NET 10 SDK installs them.
        method: Method::DotnetTool { package: "roslyn-language-server", prerelease: true, min_sdk: 10 },
        fallback: None,
        version: V,
        homepage: "https://github.com/dotnet/roslyn",
        needs: &[],
    },
    ToolSpec {
        name: "csharp-ls",
        display: "csharp-ls",
        kind: LanguageServer,
        commands: &["csharp-ls"],
        method: Method::DotnetTool { package: "csharp-ls", prerelease: false, min_sdk: 0 },
        fallback: None,
        version: V,
        homepage: "https://github.com/razzmatazz/csharp-language-server",
        needs: &[],
    },
    // Reformat Code for C# in projects that use it; a local `dotnet` tool wins over this one.
    ToolSpec {
        name: "csharpier",
        display: "CSharpier",
        kind: Formatter,
        commands: &["csharpier"],
        method: Method::DotnetTool { package: "csharpier", prerelease: false, min_sdk: 8 },
        fallback: None,
        version: V,
        homepage: "https://csharpier.com",
        needs: &[],
    },
    // Opens .NET assemblies: their types, decompiled C# and IL (the IDE runs it, not a server).
    ToolSpec {
        name: "ilspycmd",
        display: "ILSpy (ilspycmd)",
        kind: Cli,
        commands: &["ilspycmd"],
        method: Method::DotnetTool { package: "ilspycmd", prerelease: false, min_sdk: 10 },
        fallback: None,
        version: V,
        homepage: "https://github.com/icsharpcode/ILSpy",
        needs: &[],
    },
    // Runs T4 templates (`.tt`) in the Build window (the IDE runs it, not a server).
    ToolSpec {
        name: "t4",
        display: "T4 (dotnet-t4)",
        kind: Cli,
        commands: &["t4"],
        method: Method::DotnetTool { package: "dotnet-t4", prerelease: false, min_sdk: 0 },
        fallback: None,
        version: V,
        homepage: "https://github.com/mono/t4",
        needs: &[],
    },
    // Run with Profiler for .NET projects: CPU samples as a speedscope file.
    ToolSpec {
        name: "dotnet-trace",
        display: "dotnet-trace",
        kind: Cli,
        commands: &["dotnet-trace"],
        method: Method::DotnetTool { package: "dotnet-trace", prerelease: false, min_sdk: 8 },
        fallback: None,
        version: Some(("dotnet-trace", &["--version"])),
        homepage: "https://github.com/dotnet/diagnostics",
        needs: &[],
    },
    // .NET Counters of a running .NET program.
    ToolSpec {
        name: "dotnet-counters",
        display: "dotnet-counters",
        kind: Cli,
        commands: &["dotnet-counters"],
        method: Method::DotnetTool { package: "dotnet-counters", prerelease: false, min_sdk: 8 },
        fallback: None,
        version: V,
        homepage: "https://github.com/dotnet/diagnostics",
        needs: &[],
    },
    // Heap snapshots of a running .NET program.
    ToolSpec {
        name: "dotnet-gcdump",
        display: "dotnet-gcdump",
        kind: Cli,
        commands: &["dotnet-gcdump"],
        method: Method::DotnetTool { package: "dotnet-gcdump", prerelease: false, min_sdk: 8 },
        fallback: None,
        version: V,
        homepage: "https://github.com/dotnet/diagnostics",
        needs: &[],
    },
    ToolSpec {
        name: "fsautocomplete",
        display: "FsAutoComplete (F#)",
        kind: LanguageServer,
        commands: &["fsautocomplete"],
        method: Method::DotnetTool { package: "fsautocomplete", prerelease: false, min_sdk: 0 },
        fallback: None,
        version: V,
        homepage: "https://github.com/ionide/FsAutoComplete",
        needs: &[],
    },
];

/// Plugin tools and the tool that loads them.
pub const PLUGIN_HOSTS: &[(&str, &str)] =
    &[("lombok", "jdtls"), ("css-modules-kit", "vtsls"), ("typescript-styled-plugin", "vtsls")];

/// Command-line tools the IDE runs on one language's files or programs (dotnet-trace,
/// dotnet-counters and dotnet-gcdump inspect a .NET program), listed with that language.
pub const LANGUAGE_CLIS: &[(&str, &str)] = &[
    ("swiftlint", "Swift"),
    ("csharpier", "C#"),
    ("ilspycmd", "C#"),
    ("t4", "T4 Template"),
    ("dotnet-trace", "C#"),
    ("dotnet-counters", "C#"),
    ("dotnet-gcdump", "C#"),
];

pub fn find(name: &str) -> Option<&'static ToolSpec> {
    TOOLS.iter().find(|t| t.name == name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_unique() {
        let mut names: Vec<_> = TOOLS.iter().map(|t| t.name).collect();
        names.sort_unstable();
        let len = names.len();
        names.dedup();
        assert_eq!(names.len(), len);
    }

    #[test]
    fn registry_names_match_language_configs() {
        let langs = ide_language::LanguageRegistry::load(None).unwrap().all();
        let mut known = std::collections::HashSet::new();
        // The Unity debugger comes with Unity projects, apart from the C# debugger.
        known.insert(("unity-debug".to_owned(), "unity-debug".to_owned()));
        for l in &langs {
            for s in &l.language_servers {
                known.insert((s.name.clone(), s.command.clone()));
            }
            if let Some(d) = &l.debugger {
                known.insert((d.adapter.clone(), d.command.clone()));
            }
        }
        // The host selects the formatter of each file (Prettier, oxfmt, Biome or dprint) and runs its own CLIs.
        for t in TOOLS.iter().filter(|t| !matches!(t.kind, Plugin | Formatter | Cli)) {
            assert!(
                known.contains(&(t.name.to_string(), t.commands[0].to_string())),
                "{} / {} is not referenced by languages/*.toml",
                t.name,
                t.commands[0]
            );
        }
    }

    #[test]
    fn plugins_have_a_known_host() {
        for t in TOOLS.iter().filter(|t| t.kind == Plugin) {
            let host = PLUGIN_HOSTS.iter().find(|(p, _)| *p == t.name).map(|(_, h)| *h);
            assert!(host.and_then(find).is_some(), "{} has no known host", t.name);
        }
    }

    #[test]
    fn every_release_tool_covers_mac_linux_windows() {
        // devcontainer-rs publishes no Windows build; there the npm Dev Containers CLI remains.
        const NO_WINDOWS: &[&str] = &["devcontainer-rs"];
        for t in TOOLS {
            // A platform without an asset installs through the fallback.
            if let Method::Release { assets, .. } = t.method
                && t.fallback.is_none()
            {
                for os in [Mac, Linux, Windows] {
                    if os == Windows && NO_WINDOWS.contains(&t.name) {
                        continue;
                    }
                    assert!(assets.iter().any(|r| r.os == os), "{} has no {os:?} asset", t.name);
                }
            }
        }
    }

    /// sqls' release zips are x64 builds for Linux, macOS and Windows; macOS and arm64 hosts
    /// build it with `go install` instead.
    #[test]
    fn sqls_takes_the_release_build_on_x64_linux_and_windows() {
        use crate::platform::{Platform, select_asset};
        let spec = find("sqls").unwrap();
        assert!(matches!(spec.fallback, Some(Method::Go { .. })));
        let names = ["sqls-darwin-0.2.48.zip", "sqls-linux-0.2.48.zip", "sqls-windows-0.2.48.zip"];
        let pick = |os, arch| select_asset(&names, spec.asset_rules(), Platform { os, arch });
        assert_eq!(pick(Linux, X64), Some("sqls-linux-0.2.48.zip"));
        assert_eq!(pick(Windows, X64), Some("sqls-windows-0.2.48.zip"));
        assert_eq!(pick(Mac, Arm64), None);
        assert_eq!(pick(Mac, X64), None);
        assert_eq!(pick(Linux, Arm64), None);
    }

    #[test]
    fn helm_ls_picks_the_pinned_native_binary() {
        use crate::platform::{Platform, select_asset};
        let spec = find("helm-ls").unwrap();
        assert!(matches!(
            spec.method,
            Method::Release { source: ReleaseSource::GitHubTag { repo: "mrjosh/helm-ls", tag: "v0.5.4" }, .. }
        ));
        let releases = [
            (Mac, Arm64, "helm_ls_darwin_arm64"),
            (Mac, X64, "helm_ls_darwin_amd64"),
            (Linux, Arm64, "helm_ls_linux_arm64"),
            (Linux, X64, "helm_ls_linux_amd64"),
            (Windows, X64, "helm_ls_windows_amd64.exe"),
        ];
        let checksums = releases.map(|(_, _, name)| format!("{name}.sha256sum"));
        let names: Vec<_> = checksums.iter().map(String::as_str).chain(releases.map(|(_, _, name)| name)).collect();
        for (os, arch, name) in releases {
            assert_eq!(select_asset(&names, spec.asset_rules(), Platform { os, arch }), Some(name));
        }
    }

    /// The v263 kotlin-server-* release notes: the CLI distribution archives plus
    /// the VS Code extension and checksums; each platform must pick its native
    /// distribution and the aarch64 archive must never be picked on x64.
    #[test]
    fn kotlin_lsp_runs_its_launcher_rather_than_the_deprecated_wrapper() {
        let Method::Release { locate, .. } = &find("kotlin-lsp").unwrap().method else { unreachable!() };
        let names: Vec<String> = locate.iter().map(|n| n.to_string()).collect();
        let tmp = tempfile::tempdir().unwrap();
        // Current releases: `kotlin-lsp.sh` warns that it will go and execs `bin/intellij-server`.
        let current = tmp.path().join("current");
        let dist = current.join("kotlin-server-263.7084.0");
        std::fs::create_dir_all(dist.join("bin")).unwrap();
        std::fs::write(dist.join("kotlin-lsp.sh"), "").unwrap();
        std::fs::write(dist.join("bin/intellij-server"), "").unwrap();
        assert_eq!(crate::archive::locate(&current, &names), Some(dist.join("bin/intellij-server")));
        // Older releases have only the script.
        let old = tmp.path().join("old");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("kotlin-lsp.sh"), "").unwrap();
        assert_eq!(crate::archive::locate(&old, &names), Some(old.join("kotlin-lsp.sh")));
    }

    #[test]
    fn kotlin_lsp_picks_the_native_archive_for_each_platform() {
        use crate::platform::{Platform, select_asset};
        let names = [
            "kotlin-server-0.0.27-mac-amd64.vsix",
            "kotlin-server-0.0.27-mac-amd64.vsix.sha256",
            "kotlin-server-0.0.27-mac-aarch64.vsix",
            "kotlin-server-0.0.27-mac-aarch64.vsix.sha256",
            "kotlin-server-0.0.27-linux-amd64.vsix",
            "kotlin-server-0.0.27-linux-amd64.vsix.sha256",
            "kotlin-server-0.0.27-linux-aarch64.vsix",
            "kotlin-server-0.0.27-linux-aarch64.vsix.sha256",
            "kotlin-server-0.0.27-win-amd64.vsix",
            "kotlin-server-0.0.27-win-amd64.vsix.sha256",
            "kotlin-server-0.0.27-win-aarch64.vsix",
            "kotlin-server-0.0.27-win-aarch64.vsix.sha256",
            "kotlin-server-263.7084.0.sit",
            "kotlin-server-263.7084.0.sit.sha256",
            "kotlin-server-263.7084.0-aarch64.sit",
            "kotlin-server-263.7084.0-aarch64.sit.sha256",
            "kotlin-server-263.7084.0.tar.gz",
            "kotlin-server-263.7084.0.tar.gz.sha256",
            "kotlin-server-263.7084.0-aarch64.tar.gz",
            "kotlin-server-263.7084.0-aarch64.tar.gz.sha256",
            "kotlin-server-263.7084.0.win.zip",
            "kotlin-server-263.7084.0.win.zip.sha256",
            "kotlin-server-263.7084.0-aarch64.win.zip",
            "kotlin-server-263.7084.0-aarch64.win.zip.sha256",
        ];
        let rules = find("kotlin-lsp").unwrap().asset_rules();
        let mac_arm = Platform { os: Mac, arch: Arm64 };
        assert_eq!(select_asset(&names, rules, mac_arm), Some("kotlin-server-263.7084.0-aarch64.sit"));
        let mac_x64 = Platform { os: Mac, arch: X64 };
        assert_eq!(select_asset(&names, rules, mac_x64), Some("kotlin-server-263.7084.0.sit"));
        let linux_x64 = Platform { os: Linux, arch: X64 };
        assert_eq!(select_asset(&names, rules, linux_x64), Some("kotlin-server-263.7084.0.tar.gz"));
        let linux_arm = Platform { os: Linux, arch: Arm64 };
        assert_eq!(select_asset(&names, rules, linux_arm), Some("kotlin-server-263.7084.0-aarch64.tar.gz"));
        let win_x64 = Platform { os: Windows, arch: X64 };
        assert_eq!(select_asset(&names, rules, win_x64), Some("kotlin-server-263.7084.0.win.zip"));
        let win_arm = Platform { os: Windows, arch: Arm64 };
        assert_eq!(select_asset(&names, rules, win_arm), Some("kotlin-server-263.7084.0-aarch64.win.zip"));
    }

    #[test]
    fn gh_release_picks_portable_archive_for_every_supported_platform() {
        use crate::platform::{Platform, select_asset};
        let names = [
            "gh_2.106.0_checksums.txt",
            "gh_2.106.0_linux_386.deb",
            "gh_2.106.0_linux_386.tar.gz",
            "gh_2.106.0_linux_amd64.deb",
            "gh_2.106.0_linux_amd64.rpm",
            "gh_2.106.0_linux_amd64.tar.gz",
            "gh_2.106.0_linux_arm64.deb",
            "gh_2.106.0_linux_arm64.tar.gz",
            "gh_2.106.0_linux_armv6.tar.gz",
            "gh_2.106.0_macOS_amd64.zip",
            "gh_2.106.0_macOS_arm64.zip",
            "gh_2.106.0_macOS_universal.pkg",
            "gh_2.106.0_windows_386.zip",
            "gh_2.106.0_windows_amd64.msi",
            "gh_2.106.0_windows_amd64.zip",
            "gh_2.106.0_windows_arm64.msi",
            "gh_2.106.0_windows_arm64.zip",
        ];
        let spec = find("gh").unwrap();
        assert_eq!(spec.kind, Cli);
        let rules = spec.asset_rules();
        for (os, arch, expected) in [
            (Mac, Arm64, "gh_2.106.0_macOS_arm64.zip"),
            (Mac, X64, "gh_2.106.0_macOS_amd64.zip"),
            (Linux, Arm64, "gh_2.106.0_linux_arm64.tar.gz"),
            (Linux, X64, "gh_2.106.0_linux_amd64.tar.gz"),
            (Windows, Arm64, "gh_2.106.0_windows_arm64.zip"),
            (Windows, X64, "gh_2.106.0_windows_amd64.zip"),
        ] {
            assert_eq!(select_asset(&names, rules, Platform { os, arch }), Some(expected));
        }

        let Method::Release { locate, .. } = &spec.method else { unreachable!() };
        let tmp = tempfile::tempdir().unwrap();
        let unix_bin = tmp.path().join("gh_2.106.0_macOS_arm64/bin/gh");
        std::fs::create_dir_all(unix_bin.parent().unwrap()).unwrap();
        std::fs::write(&unix_bin, "").unwrap();
        let unix_names: Vec<String> = locate.iter().map(|n| (*n).to_owned()).collect();
        assert_eq!(crate::archive::locate(tmp.path(), &unix_names), Some(unix_bin));

        let win_dir = tempfile::tempdir().unwrap();
        let win_bin = win_dir.path().join("bin/gh.exe");
        std::fs::create_dir_all(win_bin.parent().unwrap()).unwrap();
        std::fs::write(&win_bin, "").unwrap();
        let win_names: Vec<String> = locate.iter().map(|n| format!("{n}.exe")).collect();
        assert_eq!(crate::archive::locate(win_dir.path(), &win_names), Some(win_bin));
    }

    #[test]
    fn docker_language_server_picks_native_raw_binary_for_all_six_platforms() {
        use crate::archive::ArchiveKind;
        use crate::platform::{Platform, select_asset};
        let spec = find("docker-language-server").expect("docker-language-server registered");
        assert!(matches!(
            spec.method,
            Method::Release { source: ReleaseSource::GitHub { repo: "docker/docker-language-server" }, .. }
        ));
        let releases = [
            (Mac, Arm64, "docker-language-server-darwin-arm64-v0.20.2"),
            (Mac, X64, "docker-language-server-darwin-amd64-v0.20.2"),
            (Linux, Arm64, "docker-language-server-linux-arm64-v0.20.2"),
            (Linux, X64, "docker-language-server-linux-amd64-v0.20.2"),
            (Windows, Arm64, "docker-language-server-windows-arm64-v0.20.2.exe"),
            (Windows, X64, "docker-language-server-windows-amd64-v0.20.2.exe"),
        ];
        // Put `.sha256` decoys before the real binaries to ensure checksums are never selected.
        let checksums = releases.map(|(_, _, name)| format!("{name}.sha256"));
        let names: Vec<_> = checksums.iter().map(String::as_str).chain(releases.map(|(_, _, name)| name)).collect();
        for (os, arch, expected) in releases {
            let picked = select_asset(&names, spec.asset_rules(), Platform { os, arch });
            assert_eq!(picked, Some(expected), "failed for {os:?}/{arch:?}");
            assert_eq!(ArchiveKind::from_name(expected), ArchiveKind::Raw);
        }
    }
}
