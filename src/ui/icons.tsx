/**
 * Icon set: JetBrains new-UI ("expui") icons from intellij-community / intellij-plugins
 * (Apache-2.0 / MIT, see THIRD_PARTY_LICENSES.md), vendored as-is under
 * `./expui/<group>/<name>.svg` with their `_dark` and `@20x20` variants; `./expui/flutter/`
 * holds the Flutter plugin's tool window icons (BSD-3-Clause). Additional and customized file types
 * use OpenIDEA's own icons drawn in the same
 * style, under `./openidea/<group>/<name>.svg` (paths prefixed `openidea/`). Project type
 * logos under `./brands/` and the PostgreSQL, MySQL, MariaDB and ClickHouse logos under
 * `./openidea/database/` come from Simple Icons (CC0-1.0; see THIRD_PARTY_LICENSES.md). Names are the
 * contract used by actions (`Action.icon`) and contributions (`ToolWindowContribution.icon`).
 *
 * Rendering: the SVG markup is bundled as raw strings and inlined, so there are no
 * extra requests and icons can be styled.
 * - Monochrome icons (only the standard greys #6C707E light / #CED0D6 dark) are
 *   rewritten to `currentColor` and drawn once. Colour = `var(--icon-color, currentColor)`:
 *   they inherit the caller's text colour (selected / disabled states keep working);
 *   a container can set `--icon-color` to get PyCharm's muted icon grey.
 * - Coloured icons (file types, symbol nodes, run/debug, status…) keep their own
 *   palette; both variants are inlined and CSS shows the one matching `data-theme`
 *   (`light` → light file, anything else → `_dark`).
 * - `size >= 18` picks the `@20x20` variant when one exists (tool window stripes).
 * - Element ids (clip paths) are made unique per instance: WebKit can't resolve
 *   references into `display: none` subtrees, so ids must never be shared.
 */
import { useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import clsx from "clsx";
import { create } from "zustand";
import coreRaw from "virtual:icons-core";
import iconFolders from "virtual:icons-rest";
import { useCustomAppIcon } from "@/platform/appIcon";
import { workbenchDocuments } from "./popupDocument";
import styles from "./icons.module.css";

const RAW: Record<string, string> = { ...coreRaw };

/** Folders of the icon set being loaded, and those loaded already. */
const loadingFolders = new Set<string>();
const settledFolders = new Set<string>();
let repaintQueued = false;
/** Bumped only for theme/provider changes; folder loads only fill pending empty SVGs. */
let themeRevision = 0;
let lastThemeRevision = 0;

/**
 * Whether `file` is in a folder of the icon set still to load; asking starts loading it. The core
 * set (folders, tool windows, common toolbar icons) is synchronous so the first frame has it; the
 * other folders (file types, databases, agent logos…) load when one of their icons is first
 * drawn, which stays empty until then.
 */
function iconFolderPending(file: string): boolean {
  const folder = file.slice(0, file.lastIndexOf("/"));
  if (settledFolders.has(folder) || !Object.hasOwn(iconFolders, folder)) return false;
  if (loadingFolders.has(folder)) return true;
  loadingFolders.add(folder);
  iconFolders[folder]!()
    .then(({ default: icons }) => {
      Object.assign(RAW, icons);
      settledFolders.add(folder);
      // Folders asked for together arrive together: redraw once.
      if (repaintQueued) return;
      repaintQueued = true;
      queueMicrotask(() => {
        repaintQueued = false;
        useFileIconRevision.setState((n) => n + 1, true);
      });
    })
    .catch((error: unknown) => console.error("could not load icons", error))
    .finally(() => loadingFolders.delete(folder));
  return true;
}

const ICONS = {
  "openidea-mark": "openidea/general/openideaMark",
  "project-android": "brands/android",
  "project-flutter": "brands/flutter",
  "project-vite": "brands/vite",
  "project-angular": "brands/angular",
  "project-astro": "brands/astro",
  "project-cpp": "brands/cpp",
  "project-dart": "brands/dart",
  "project-django": "brands/django",
  "project-dotnet": "brands/dotnet",
  "project-electron": "brands/electron",
  "project-elixir": "brands/elixir",
  "project-expo": "brands/expo",
  "project-express": "brands/express",
  "project-fastapi": "brands/fastapi",
  "project-flask": "brands/flask",
  "project-go": "brands/go",
  "project-haskell": "brands/haskell",
  "project-html": "brands/html",
  "project-java": "brands/java",
  "project-kotlin": "brands/kotlin",
  "project-ktor": "brands/ktor",
  "project-laravel": "brands/laravel",
  "project-nestjs": "brands/nestjs",
  "project-nextjs": "brands/nextjs",
  "project-node": "brands/node",
  "project-nuxt": "brands/nuxt",
  "project-odin": "brands/odin",
  "project-phoenix": "brands/phoenix",
  "project-php": "brands/php",
  "project-python": "brands/python",
  "project-quarkus": "brands/quarkus",
  "project-rails": "brands/rails",
  "project-ruby": "brands/ruby",
  "project-rust": "brands/rust",
  "project-scala": "brands/scala",
  "project-spring-boot": "brands/spring-boot",
  "project-sveltekit": "brands/sveltekit",
  "project-swift": "brands/swift",
  "project-apple-app": "openidea/projects/appleApp",
  "project-apple-framework": "openidea/projects/appleFramework",
  "project-csharp": "openidea/projects/csharpProject",
  "project-solution": "openidea/projects/solution",
  "project-solution-folder": "openidea/projects/solutionFolder",
  "project-fsharp": "openidea/projects/fsharpProject",
  "project-vb": "openidea/projects/vbProject",
  "project-symfony": "brands/symfony",
  "project-vue": "brands/vue",
  "project-xcode": "brands/xcode",
  "project-zig": "brands/zig",
  // Files & folders
  folder: "nodes/folder",
  "folder-open": "nodes/folder",
  "folder-source": "nodes/sourceRoot",
  "folder-test": "nodes/testRoot",
  "folder-resources": "nodes/resourcesRoot",
  "folder-web": "openidea/nodes/webRoot",
  "folder-test-resources": "openidea/nodes/testResourcesRoot",
  "folder-excluded": "nodes/excludeRoot",
  "folder-library": "nodes/libraryFolder",
  "folder-github": "nodes/folderGithub",
  module: "nodes/module",
  "folder-generated-source": "nodes/generatedSource",
  "folder-generated-test": "nodes/generatedTestRoot",
  "folder-compiled": "nodes/compiledClassesFolder",
  "folder-javadoc": "nodes/javaDocFolder",
  "class-abstract": "nodes/classAbstract",
  record: "nodes/record",
  annotation: "nodes/annotation",
  exception: "nodes/exception",
  "jvm-test": "nodes/test",
  "runnable-mark": "nodes/runnableMark",
  "symlink-mark": "nodes/symlink",
  "kotlin-object": "kotlin/objectKotlin",
  "kotlin-class": "kotlin/classKotlin",
  "kotlin-class-abstract": "kotlin/abstractClassKotlin",
  "kotlin-interface": "kotlin/interfaceKotlin",
  "kotlin-enum": "kotlin/enumKotlin",
  "kotlin-annotation": "kotlin/annotationKotlin",
  "spring-config": "openidea/fileTypes/springConfig",
  "spring-config-yaml": "openidea/fileTypes/springConfig",
  "spring-config-properties": "openidea/fileTypes/springConfig",
  "gradle-project": "gradle/gradle",
  "gradle-module": "gradle/gradleSubproject",
  "spring-boot": "openidea/runConfigurations/springBoot",
  tomcat: "openidea/runConfigurations/tomcat",
  server: "openidea/runConfigurations/tomcat",
  visualgc: "openidea/runConfigurations/visualgc",
  "go-test": "openidea/runConfigurations/goTest",
  file: "fileTypes/text",
  "file-unknown": "fileTypes/unknown",
  "file-code": "fileTypes/anyType",
  "file-text": "fileTypes/text",
  "file-json": "fileTypes/json",
  "file-md": "openidea/fileTypes/markdown",
  "file-word": "openidea/fileTypes/word",
  "file-pdf": "openidea/fileTypes/pdf",
  "file-image": "fileTypes/image",
  openidea: "openidea/general/openidea",
  mention: "openidea/general/mention",
  paperclip: "openidea/general/paperclip",
  scale: "openidea/general/scale",
  image: "openidea/general/image",
  speaker: "openidea/general/speaker",
  microphone: "openidea/general/microphone",
  "optimize-prompt": "openidea/general/optimizePrompt",
  "file-config": "fileTypes/config",
  "file-python": "fileTypes/python",
  "file-jupyter": "fileTypes/jupyter",
  "file-requirements": "fileTypes/requirements",
  "file-pipenv": "fileTypes/pipenv",
  "file-pyproject": "fileTypes/pyprojectToml",
  "file-js": "fileTypes/javaScript",
  "file-jsx": "openidea/fileTypes/jsx",
  "file-ts": "fileTypes/typeScript",
  "file-tsx": "openidea/fileTypes/tsx",
  "file-arkts": "openidea/fileTypes/arkts",
  "file-npm": "openidea/fileTypes/npm",
  "file-bun": "openidea/fileTypes/bun",
  "file-vue": "fileTypes/vue",
  "file-svelte": "openidea/fileTypes/svelte",
  "file-jsp": "openidea/fileTypes/jsp",
  "file-gsp": "openidea/fileTypes/gsp",
  "file-razor": "openidea/fileTypes/razor",
  "file-freemarker": "openidea/fileTypes/freemarker",
  "file-t4": "openidea/fileTypes/t4",
  "file-cfml": "openidea/fileTypes/cfml",
  "file-astro": "fileTypes/astro",
  "file-yaml": "fileTypes/yaml",
  "file-toml": "fileTypes/toml",
  "file-html": "fileTypes/html",
  "file-xhtml": "fileTypes/xhtml",
  "file-css": "fileTypes/css",
  "file-uss": "openidea/fileTypes/uss",
  "file-less": "openidea/fileTypes/less",
  "file-sass": "openidea/fileTypes/sass",
  "file-scss": "openidea/fileTypes/scss",
  "file-xml": "fileTypes/xml",
  "file-uxml": "openidea/fileTypes/uxml",
  "file-xsd": "fileTypes/xsd",
  "file-shell": "fileTypes/shell",
  "file-powershell": "openidea/fileTypes/powershell",
  "file-windows": "fileTypes/microsoftWindows",
  "file-sql": "fileTypes/sql",
  "file-graphql": "fileTypes/graphql",
  "file-proto": "fileTypes/protoFile",
  "file-csv": "fileTypes/csv",
  "file-properties": "fileTypes/properties",
  "file-ignored": "fileTypes/ignored",
  "file-git": "fileTypes/gitignore",
  "file-archive": "fileTypes/archive",
  "file-binary": "fileTypes/binaryData",
  "file-font": "fileTypes/font",
  "file-patch": "fileTypes/patch",
  "file-java": "fileTypes/java",
  "file-kotlin": "fileTypes/kotlin",
  "file-kotlin-script": "fileTypes/kotlinScript",
  "file-groovy": "fileTypes/groovy",
  "file-gradle": "fileTypes/gradle",
  "file-gradle-kts": "fileTypes/kotlinGradleScript",
  "file-maven": "fileTypes/maven",
  "file-scala": "language/scala",
  "file-php": "language/php",
  "file-perl": "fileTypes/perl",
  "file-c": "fileTypes/c",
  "file-cpp": "fileTypes/cpp",
  "file-h": "fileTypes/h",
  "file-objc": "openidea/fileTypes/objectiveC",
  "file-objcpp": "openidea/fileTypes/objectiveCpp",
  "file-csharp": "fileTypes/Csharp",
  "file-fsharp": "openidea/fileTypes/fsharp",
  "file-swift": "fileTypes/swiftLang",
  "file-go": "openidea/fileTypes/go",
  "file-go-test": "openidea/fileTypes/goTest",
  "file-gomod": "openidea/fileTypes/goMod",
  "file-gowork": "openidea/fileTypes/goWork",
  "file-rust": "fileTypes/rust",
  "file-cargo": "fileTypes/cargo",
  "file-cargo-lock": "fileTypes/cargoLock",
  "file-ruby": "openidea/fileTypes/ruby",
  "file-lua": "openidea/fileTypes/lua",
  "file-zig": "openidea/fileTypes/zig",
  "file-odin": "openidea/fileTypes/odin",
  "file-gdscript": "openidea/fileTypes/gdscript",
  "file-godot": "openidea/fileTypes/godot",
  "file-gdshader": "openidea/fileTypes/gdshader",
  "file-asm": "openidea/fileTypes/asm",
  "file-wgsl": "openidea/fileTypes/wgsl",
  "file-shader": "openidea/fileTypes/shader",
  "file-asciidoc": "openidea/fileTypes/asciidoc",
  "file-typst": "openidea/fileTypes/typst",
  "file-d": "openidea/fileTypes/d",
  "file-gherkin": "openidea/fileTypes/gherkin",
  "file-prisma": "openidea/fileTypes/prisma",
  "file-slint": "openidea/fileTypes/slint",
  "file-dart": "fileTypes/dart",
  "file-elixir": "openidea/fileTypes/elixir",
  "file-erlang": "openidea/fileTypes/erlang",
  "file-gleam": "openidea/fileTypes/gleam",
  "file-haskell": "openidea/fileTypes/haskell",
  "file-ocaml": "openidea/fileTypes/ocaml",
  "file-clojure": "openidea/fileTypes/clojure",
  "file-julia": "openidea/fileTypes/julia",
  "file-r": "openidea/fileTypes/r",
  "file-nix": "openidea/fileTypes/nix",
  "file-latex": "openidea/fileTypes/latex",
  "file-rst": "fileTypes/rst",
  "file-docker": "fileTypes/docker",
  "docker-connected": "docker/dockerConnected",
  "docker-compose-running": "docker/containersRunning",
  "docker-compose-stopped": "docker/composeProjectStopped",
  "docker-compose-service-running": "docker/dockerComposeServiceUp",
  "docker-compose-service-stopped": "docker/dockerComposeServiceStopped",
  "docker-devcontainer": "docker/devContainers",
  "docker-containers": "docker/containersList",
  "docker-images": "docker/imagesList",
  "docker-networks": "docker/network",
  "docker-volumes": "docker/volume",
  "docker-container-running": "docker/singleRunningContainer",
  "docker-container-stopped": "docker/singleStoppedContainer",
  "docker-image": "docker/singleImage",
  "docker-registry": "docker/dockerRegistry",
  "docker-pull": "docker/pullImage",
  "docker-push": "docker/pushImage",
  "file-makefile": "fileTypes/makefile",
  "file-cmake": "openidea/fileTypes/cmake",
  "file-bazel": "fileTypes/bazel",
  "file-jenkins": "fileTypes/jenkins",
  "file-terraform": "fileTypes/terraform",
  "file-hcl": "fileTypes/hashiCorp",
  "file-dotenv": "openidea/fileTypes/dotenv",
  "file-lock": "openidea/fileTypes/lock",
  "file-license": "openidea/fileTypes/license",
  "file-readme": "openidea/fileTypes/readme",
  "file-log": "openidea/fileTypes/log",
  "file-http": "fileTypes/http",
  "file-regexp": "fileTypes/regexp",
  "file-manifest": "fileTypes/manifest",
  "file-idl": "fileTypes/idl",
  // Tool windows (each one distinct)
  "toolwindow-project": "toolwindows/project",
  "toolwindow-structure": "toolwindows/structure",
  "toolwindow-hierarchy": "toolwindows/hierarchy",
  "toolwindow-find": "toolwindows/find",
  "toolwindow-usages": "openidea/toolwindows/usages",
  "toolwindow-bookmarks": "toolwindows/bookmarks",
  "toolwindow-commit": "toolwindows/commit",
  "toolwindow-git": "toolwindows/vcs",
  "toolwindow-terminal": "toolwindows/terminal",
  "toolwindow-run": "toolwindows/run",
  "toolwindow-debug": "toolwindows/debug",
  "toolwindow-problems": "toolwindows/problems",
  "toolwindow-todo": "toolwindows/todo",
  "toolwindow-notifications": "toolwindows/notifications",
  "toolwindow-services": "toolwindows/services",
  "toolwindow-pull-requests": "toolwindows/pullRequests",
  "toolwindow-github-issues": "openidea/toolwindows/githubIssues",
  "toolwindow-github-actions": "openidea/toolwindows/githubActions",
  "toolwindow-inspection": "toolwindows/toolWindowInspection",
  "toolwindow-duplicates": "toolwindows/toolWindowDuplicates",
  "toolwindow-changes": "toolwindows/changes",
  "toolwindow-documentation": "toolwindows/documentation",
  "toolwindow-database": "openidea/toolwindows/database",
  "toolwindow-agents": "openidea/toolwindows/agents",
  "toolwindow-graphql": "openidea/toolwindows/graphql",
  "toolwindow-sbt": "openidea/toolwindows/sbt",
  "toolwindow-python-console": "openidea/toolwindows/pythonConsole",
  "toolwindow-python-packages": "openidea/toolwindows/pythonPackages",
  "toolwindow-jupyter-variables": "openidea/toolwindows/jupyterVariables",
  "toolwindow-nuget": "openidea/toolwindows/nuget",
  "toolwindow-unit-tests": "openidea/toolwindows/unitTests",
  "toolwindow-ports": "openidea/toolwindows/ports",
  "toolwindow-endpoints": "openidea/toolwindows/endpoints",
  // Coding agents (logos via Paseo)
  "agent-claude": "openidea/agents/claude",
  "agent-codex": "openidea/agents/codex",
  "agent-gemini": "openidea/agents/gemini",
  "agent-copilot": "openidea/agents/copilot",
  "agent-cursor": "openidea/agents/cursor",
  "agent-opencode": "openidea/agents/opencode",
  "agent-qwen": "openidea/agents/qwen",
  "agent-qoder": "openidea/agents/qoder",
  "agent-qodercn": "openidea/agents/qoder",
  "agent-kimi": "openidea/agents/kimi",
  "agent-trae": "openidea/agents/trae",
  "agent-atomcode": "openidea/agents/atomcode",
  "agent-goose": "openidea/agents/goose",
  "agent-auggie": "openidea/agents/auggie",
  "agent-kiro": "openidea/agents/kiro",
  "agent-vibe": "openidea/agents/vibe",
  "agent-omp": "openidea/agents/omp",
  "agent-hermes": "openidea/agents/hermes",
  "agent-deepseek-harness": "brands/deepseek",
  "agent-deepcode": "openidea/agents/deepcode",
  "agent-agoragentic-acp": "openidea/agents/agoragentic-acp",
  "agent-amp-acp": "openidea/agents/amp-acp",
  "agent-antigravity-acp": "openidea/agents/antigravity-acp",
  "agent-autohand": "openidea/agents/autohand",
  "agent-bob": "openidea/agents/bob",
  "agent-cline": "openidea/agents/cline",
  "agent-codebuddy-code": "openidea/agents/codebuddy-code",
  "agent-cortex-code": "openidea/agents/cortex-code",
  "agent-corust-agent": "openidea/agents/corust-agent",
  "agent-crow-cli": "openidea/agents/crow-cli",
  "agent-deepagents": "openidea/agents/deepagents",
  "agent-devin": "openidea/agents/devin",
  "agent-dimcode": "openidea/agents/dimcode",
  "agent-dirac": "openidea/agents/dirac",
  "agent-factory-droid": "openidea/agents/factory-droid",
  "agent-fast-agent": "openidea/agents/fast-agent",
  "agent-glm-acp-agent": "openidea/agents/glm-acp-agent",
  "agent-grok-build": "openidea/agents/grok-build",
  "agent-harn": "openidea/agents/harn",
  "agent-junie": "openidea/agents/junie",
  "agent-kilo": "openidea/agents/kilo",
  "agent-kimchi": "openidea/agents/kimchi",
  "agent-minimax-code": "openidea/agents/minimax-code",
  "agent-minion-code": "openidea/agents/minion-code",
  "agent-muse-code": "openidea/agents/muse-code",
  "agent-nova": "openidea/agents/nova",
  "agent-pi-acp": "openidea/agents/pi-acp",
  "agent-poolside": "openidea/agents/poolside",
  "agent-sigit": "openidea/agents/sigit",
  "agent-stakpak": "openidea/agents/stakpak",
  "agent-vtcode": "openidea/agents/vtcode",
  "toolwindow-maven": "toolwindows/maven",
  "toolwindow-gradle": "toolwindows/gradle",
  "toolwindow-build": "toolwindows/build",
  // Python environment sources: virtualenv / conda / uv / Poetry / Hatch, and version managers (pyenv, mise, asdf).
  "python-venv": "openidea/python/venv",
  "python-conda": "openidea/python/conda",
  "python-uv": "openidea/python/uv",
  "python-poetry": "openidea/python/poetry",
  "python-hatch": "openidea/python/hatch",
  "python-versions": "openidea/python/versions",
  // General UI
  "chevron-right": "general/chevronRight",
  "chevron-down": "general/chevronDown",
  "toolbar-expand": "general/chevronDownLarge",
  "chevron-up": "general/chevronUp",
  "chevron-left": "general/chevronLeft",
  close: "general/close",
  "message-close": "windows/closeActive",
  "project-tab-close": "general/windowClose",
  "project-tab-close-hovered": "general/windowCloseHovered",
  plus: "general/add",
  minus: "general/remove",
  /** A toolbar action without an icon of its own. */
  "toolbar-unknown": "toolbar/unknown",
  check: "actions/checked",
  more: "general/moreVertical",
  "more-horizontal": "general/moreHorizontal",
  search: "general/search",
  replace: "actions/replace",
  regex: "inline/regex",
  case: "inline/matchCase",
  word: "inline/exactWords",
  "text-match": "openidea/nodes/textMatch",
  "open-in-tool-window": "general/openInToolWindow",
  "preserve-case": "inline/preserveCase",
  "new-line": "inline/newLine",
  "search-history": "inline/searchHistory",
  filter: "general/filter",
  "group-by": "general/show",
  refresh: "general/refresh",
  quote: "openidea/general/quote",
  settings: "general/settings",
  "project-structure": "openidea/general/projectStructure",
  "module-outline": "openidea/general/moduleOutline",
  "library-outline": "openidea/general/libraryOutline",
  help: "general/help",
  "page-first": "openidea/general/pageFirst",
  "page-last": "openidea/general/pageLast",
  sliders: "openidea/general/sliders",
  layers: "openidea/general/layers",
  "graphql-variables": "openidea/general/graphqlVariables",
  layout: "general/layout",
  split: "general/splitVertically",
  "split-horizontal": "general/splitHorizontally",
  "editor-only": "general/editorOnly",
  "live-preview": "openidea/general/livePreview",
  "align-left": "openidea/general/alignLeft",
  "align-center": "openidea/general/alignCenter",
  "align-right": "openidea/general/alignRight",
  "md-bold": "openidea/general/mdBold",
  "md-italic": "openidea/general/mdItalic",
  "md-strike": "openidea/general/mdStrike",
  "md-inline-code": "openidea/general/mdInlineCode",
  "md-code-block": "openidea/general/mdCodeBlock",
  "md-link": "openidea/general/mdLink",
  "md-bullet-list": "openidea/general/mdBulletList",
  "md-ordered-list": "openidea/general/mdOrderedList",
  "md-task-list": "openidea/general/mdTaskList",
  "md-hr": "openidea/general/mdHorizontalRule",
  "swap-panels": "actions/swapPanels",
  "external-tools": "general/externalTools",
  "editor-preview": "general/editorPreview",
  "preview-details": "general/previewHorizontally",
  "preview-only": "general/previewOnly",
  maximize: "image/fitContent",
  fullscreen: "openidea/general/fullscreen",
  download: "general/download",
  "update-available": "openidea/general/updateAvailable",
  "zoom-in": "image/zoomIn",
  "zoom-out": "image/zoomOut",
  "actual-size": "image/actualZoom",
  chessboard: "openidea/general/chessboard",
  grid: "image/grid",
  eyedropper: "openidea/general/eyedropper",
  archive: "openidea/general/archive",
  cookie: "openidea/general/cookie",
  minimize: "general/openInToolWindow",
  "main-menu": "openidea/general/mainMenu",
  "window-minimize": "openidea/general/windowMinimize",
  "window-maximize": "openidea/general/windowMaximize",
  "window-restore": "openidea/general/windowRestore",
  "window-close": "openidea/general/windowClose",
  hide: "general/hide",
  pin: "general/pin",
  eye: "general/show",
  "show-all-files": "openidea/general/showAllFiles",
  "show-read-access": "actions/showReadAccess",
  "show-write-access": "actions/showWriteAccess",
  "show-import-statements": "actions/showImportStatements",
  lock: "general/locked",
  unlock: "general/unlocked",
  scratches: "fileTypes/scratches",
  "external-link": "ide/externalLink",
  "synchronize-scrolling": "actions/synchronizeScrolling",
  "move-to-window": "actions/moveToWindow",
  "collapse-all": "general/collapseAll",
  "expand-all": "general/expandAll",
  locate: "general/locate",
  "autoscroll-to-source": "general/autoscrollToSource",
  "autoscroll-from-source": "general/autoscrollFromSource",
  sort: "objectBrowser/sortAlphabetically",
  open: "general/open",
  save: "general/save",
  copy: "general/copy",
  paste: "general/paste",
  cut: "general/cut",
  trash: "general/delete",
  edit: "general/edit",
  "reformat-code": "actions/reformatCode",
  "arrow-left": "general/left",
  "arrow-right": "general/right",
  "arrow-up": "general/up",
  "arrow-down": "general/down",
  "scroll-to-end": "general/scrollDown",
  undo: "general/undo",
  redo: "general/redo",
  sun: "meetNewUi/lightTheme",
  moon: "meetNewUi/darkTheme",
  list: "general/listFiles",
  keyboard: "general/keyboard",
  bulb: "codeInsight/intentionBulb",
  "bulb-grey": "codeInsight/intentionBulbGrey",
  "bulb-fix": "codeInsight/quickfixBulb",
  skills: "openidea/agents/skills",
  memory: "openidea/agents/memory",
  queue: "openidea/agents/queue",
  swarm: "openidea/agents/swarm",
  "step-pending": "openidea/agents/stepPending",
  "step-active": "openidea/agents/stepActive",
  package: "nodes/package",
  plugin: "nodes/plugin",
  "soft-wrap": "general/softWrap",
  history: "general/history",
  clock: "general/history",
  bell: "toolwindows/notifications",
  database: "nodes/dataTables",
  "db-table": "nodes/dataTables",
  "db-foreign-table": "openidea/database/foreignTable",
  "db-table-outline": "openidea/database/tableOutline",
  "db-view": "openidea/database/view",
  "db-column": "openidea/database/column",
  "db-column-not-null": "openidea/database/columnNotNull",
  "db-columns": "openidea/database/columns",
  "db-column-key": "openidea/database/columnKey",
  "db-column-key-not-null": "openidea/database/columnKeyNotNull",
  "db-column-fk": "openidea/database/columnForeignKey",
  "db-column-fk-not-null": "openidea/database/columnForeignKeyNotNull",
  "db-key": "openidea/database/key",
  "db-foreign-key": "openidea/database/foreignKey",
  "db-index": "openidea/database/index",
  "db-check": "openidea/database/check",
  "db-schema": "openidea/database/schema",
  "db-database": "openidea/database/database",
  "db-console": "openidea/database/console",
  "db-consoles": "openidea/database/consoles",
  "db-matview": "openidea/database/matview",
  "db-routine": "openidea/database/routine",
  "db-trigger": "openidea/database/trigger",
  "db-sequence": "openidea/database/sequence",
  "db-plan": "openidea/database/plan",
  "db-chart": "openidea/database/chart",
  "db-in-editor-results": "openidea/database/inEditorResults",
  "db-preview-changes": "openidea/database/previewChanges",
  "db-table-coloring": "grid/tableHeatmap",
  "db-sort": "openidea/database/sort",
  "db-sort-dropdown": "openidea/database/sortDropdown",
  "db-filter-dropdown": "openidea/database/filterDropdown",
  "db-folder": "openidea/database/folder",
  "db-virtual-folder": "openidea/database/virtualFolder",
  "db-prefix-group": "openidea/database/prefixGroup",
  "db-server-objects": "openidea/database/serverObjects",
  "db-database-objects": "openidea/database/databaseObjects",
  "db-add": "openidea/database/addDropdown",
  "db-properties": "openidea/database/dataSourceProperties",
  "db-disconnect": "openidea/database/disconnect",
  "db-sqlite": "openidea/database/sqlite",
  "db-postgres": "openidea/database/postgres",
  "db-clickhouse": "openidea/database/clickhouse",
  "db-duckdb": "openidea/database/duckdb",
  "db-mysql": "openidea/database/mysql",
  "db-sqlserver": "openidea/database/sqlserver",
  "db-oracle": "openidea/database/oracle",
  "db-snowflake": "openidea/database/snowflake",
  "db-mongodb": "openidea/database/mongodb",
  "db-mariadb": "openidea/database/mariadb",
  "db-aurora": "openidea/database/aurora",
  "db-redshift": "openidea/database/redshift",
  "db-cockroach": "openidea/database/cockroach",
  "db-greenplum": "openidea/database/greenplum",
  "db-neon": "openidea/database/neon",
  "db-oceanbase": "openidea/database/oceanbase",
  "db-singlestore": "openidea/database/singlestore",
  "db-supabase": "openidea/database/supabase",
  "db-tidb": "openidea/database/tidb",
  "db-timescale": "openidea/database/timescale",
  "db-yugabyte": "openidea/database/yugabyte",
  export: "general/export",
  "general-import": "general/import",
  artifact: "openidea/general/artifact",
  web: "toolwindows/web",
  remote: "openidea/general/remote",
  "remote-hop": "openidea/general/remoteHop",
  p2p: "openidea/general/p2p",
  mobile: "openidea/general/mobile",
  "rotate-device": "openidea/general/rotateDevice",
  "file-new": "openidea/general/newFile",
  "browser-chrome": "openidea/browsers/chrome",
  "browser-chromium": "openidea/browsers/chromium",
  "browser-firefox": "openidea/browsers/firefox",
  "browser-safari": "openidea/browsers/safari",
  "browser-edge": "openidea/browsers/edge",
  "browser-brave": "openidea/browsers/brave",
  // Tool-window-ish glyphs kept for actions and older callers
  structure: "toolwindows/structure",
  hierarchy: "toolwindows/hierarchy",
  terminal: "toolwindows/terminal",
  problems: "toolwindows/problems",
  todo: "toolwindows/todo",
  bookmark: "bookmarks/bookmark",
  // Status
  error: "status/error",
  warning: "status/warning",
  info: "status/info",
  success: "status/success",
  typo: "general/inspectionsTypos",
  // Run / debug
  run: "run/run",
  "test-passed": "run/testPassed",
  "test-failed": "run/testFailed",
  "test-ignored": "run/testIgnored",
  "test-pending": "run/testNotRunYet",
  "test-show-passed": "run/showPassed",
  "test-show-ignored": "run/showIgnored",
  "test-sort": "runConfigurations/sortByDuration",
  debug: "run/debug",
  "run-coverage": "run/runWithCoverage",
  profile: "run/profile",
  "toolwindow-coverage": "openidea/toolwindows/coverage",
  "toolwindow-profiler": "toolwindows/profiler",
  "toolwindow-logcat": "openidea/toolwindows/logcat",
  "toolwindow-flutter-inspector": "openidea/toolwindows/flutterInspector",
  "toolwindow-flutter-devtools": "openidea/toolwindows/flutterDevTools",
  "toolwindow-flutter-deep-links": "openidea/toolwindows/flutterDeepLinks",
  "toolwindow-flutter-extensions": "openidea/toolwindows/flutterExtensions",
  "toolwindow-flutter-property-editor": "openidea/toolwindows/flutterPropertyEditor",
  "toolwindow-flutter-widget-preview": "openidea/toolwindows/flutterWidgetPreview",
  "gutter-navigate": "general/autoscrollToSource",
  "gutter-run": "gutter/run",
  "gutter-run-all": "actions/runAll",
  "gutter-run-passed": "gutter/runSuccess",
  "gutter-run-failed": "gutter/runError",
  "gutter-implemented": "gutter/implementedMethod",
  "gutter-implementing": "gutter/implementingMethod",
  "gutter-overridden": "gutter/overridenMethod",
  "gutter-overriding": "gutter/overridingMethod",
  "gutter-recursive": "gutter/recursiveMethod",
  "gutter-lambda": "gutter/implementingFunctionalInterface",
  "gutter-javadoc-read": "gutter/javadocRead",
  "gutter-javadoc-edit": "gutter/javadocEdit",
  "gutter-spring-to-bean": "openidea/gutter/springBeanToBean",
  "gutter-spring-to-injection-point": "openidea/gutter/springBeanToInjectionPoint",
  "gutter-spring-aop-to-advice": "openidea/gutter/springAopToAdvice",
  "gutter-spring-aop-to-advised": "openidea/gutter/springAopToAdvised",
  "gutter-spring-event-publisher": "openidea/gutter/springEventPublisher",
  "gutter-spring-event-listener": "openidea/gutter/springEventListener",
  "gutter-spring-request": "openidea/gutter/springRequest",
  "gutter-endpoint": "openidea/gutter/endpoint",
  stop: "run/stop",
  rerun: "run/rerun",
  "rerun-automatically": "actions/rerunAutomatically",
  "hot-reload": "openidea/general/hotReload",
  "rerun-filled": "run/rerun_stroke",
  "restart-debug": "run/restartDebug",
  "restart-debug-filled": "run/restartDebug_stroke",
  "stop-filled": "run/stop_stroke",
  resume: "run/resume",
  "agent-resume": "openidea/agents/resume",
  pause: "run/pause",
  "unity-step": "unity/step",
  "unity-refresh": "unity/refreshInUnity",
  "unity-connected": "unity/connected",
  "unity-disconnected": "unity/disconnected",
  "thread-running": "debugger/threadRunning",
  "thread-suspended": "debugger/threads",
  "thread-breakpoint": "debugger/threadAtBreakpoint",
  "debug-listen": "openidea/debugger/listen",
  "debug-listening": "openidea/debugger/listening",
  "thread-dump": "openidea/debugger/threadDump",
  "step-over": "run/stepOver",
  "step-into": "run/stepInto",
  "step-out": "run/stepOut",
  "run-to-cursor": "run/runToCursor",
  "force-run-to-cursor": "run/forceRunToCursor",
  "force-step-into": "run/forceStepInto",
  "force-step-over": "run/forceStepOver",
  "smart-step-into": "run/smartStepInto",
  "show-execution-point": "run/showCurrentFrame",
  "reset-frame": "run/restartFrame",
  "attach-to-process": "run/attachToProcess",
  "evaluate-expression": "run/evaluateExpression",
  breakpoint: "breakpoints/breakpoint",
  "breakpoint-disabled": "breakpoints/breakpointDisabled",
  "breakpoint-muted": "breakpoints/breakpointMuted",
  "breakpoint-method": "breakpoints/breakpointMethod",
  "breakpoint-field": "breakpoints/breakpointField",
  "breakpoint-exception": "breakpoints/breakpointException",
  "mute-breakpoint": "run/muteBreakpoints",
  "view-breakpoints": "run/viewBreakpoints",
  "heap-snapshot": "actions/profileMemory",
  // .NET Counters: the same axis-and-bars glyph as a query result chart.
  counters: "openidea/database/chart",
  "stream-trace": "openidea/general/streamTrace",
  // Build tools (Maven / Gradle tool windows)
  "maven-project": "maven/mavenProject",
  "maven-module": "maven/mavenModule",
  "maven-goal": "maven/mavenGoal",
  "maven-plugin": "maven/mavenPlugin",
  "maven-plugin-goal": "maven/mavenPluginGoal",
  "maven-profiles": "maven/mavenProfiles",
  "maven-load-changes": "maven/mavenLoadChanges",
  "gradle-load-changes": "build/gradleLoadChanges",
  "sbt-load-changes": "openidea/toolwindows/sbtLoadChanges",
  "build-task": "externalSystem/task",
  "build-task-group": "build/taskGroup",
  "build-offline": "build/toggleOfflineMode",
  "build-dependencies": "build/dependencyAnalyzer",
  // Build menu (Build Project / Rebuild Project)
  "build-project": "build/build",
  "build-rebuild": "build/rebuild",
  "skip-tests": "run/showIgnored",
  "run-anything": "general/runAnything",
  library: "nodes/library",
  // VCS
  commit: "vcs/commit",
  "resolve-continue": "vcs/resolveContinue",
  "vcs-abort": "vcs/abort",
  branch: "general/vcs",
  "git-pull": "vcs/update",
  "git-push": "vcs/push",
  "git-fetch": "vcs/fetch",
  "git-merge": "vcs/merge",
  // Branch widget incoming / outgoing markers (dvcs-impl `icons/new`).
  "vcs-incoming": "vcs/changesUpdate@12x12",
  "vcs-outgoing": "vcs/changesPush@12x12",
  diff: "vcs/diff",
  "diff-with-clipboard": "actions/diffWithClipboard",
  revert: "vcs/revert",
  patch: "vcs/patch",
  "cherry-pick": "vcs/cherryPick",
  // The merge tool's own controls (IntelliJ's AllIcons.Diff)
  "diff-side-by-side": "diff/sideBySide",
  "diff-unified": "diff/unified",
  "diff-apply-left": "diff/applyNotConflictsLeft",
  "diff-apply-all": "diff/applyNotConflicts",
  "diff-apply-right": "diff/applyNotConflictsRight",
  "diff-arrow-right": "diff/arrowRight@14x14",
  "diff-arrow-left": "diff/arrow@14x14",
  "diff-arrow-right-down": "diff/arrowRightDown@14x14",
  "diff-arrow-left-down": "diff/arrowLeftDown@14x14",
  "diff-magic": "diff/magicResolve@14x14",
  "diff-magic-toolbar": "diff/magicResolveToolbar",
  "diff-remove": "diff/remove@14x14",
  "diff-checkbox": "diff/gutterCheckBox@14x14",
  "diff-checkbox-selected": "diff/gutterCheckBoxSelected@14x14",
  "diff-checkbox-indeterminate": "diff/gutterCheckBoxIndeterminate@14x14",
  "diff-revert": "diff/revert@14x14",
  shelve: "vcs/shelve",
  unshelve: "vcs/unshelve",
  changelist: "vcs/changelist",
  stash: "openidea/vcs/stash",
  star: "openidea/vcs/favorite",
  "star-outline": "openidea/vcs/notFavorite",
  tag: "openidea/vcs/tag",
  "current-branch": "openidea/vcs/currentBranch",
  // A Subversion root: a central repository with two working copies (OpenIDEA's own drawing).
  subversion: "openidea/vcs/subversion",
  // Code review / GitHub pull requests (collaboration-tools, GitHub plugin, DVCS)
  "branch-label": "vcs/branchLabel",
  "current-branch-label": "vcs/currentBranchLabel",
  github: "vcs/vendors/github",
  "github-pr-open": "github/pullRequestOpen",
  "github-pr-closed": "github/pullRequestClosed",
  "github-pr-draft": "github/pullRequestDraft",
  "github-pr-merged": "github/pullRequestMerged",
  "github-review": "github/review",
  "github-review-accepted": "github/reviewAccepted",
  "github-review-rejected": "github/reviewRejected",
  "github-timeline": "github/timeline",
  "github-issue-open": "github/issueOpened",
  "github-issue-closed": "github/issueClosed",
  "issue-open": "openidea/vcs/issueOpen",
  "issue-closed": "openidea/vcs/issueClosed",
  "github-local-branch": "github/localBranch",
  "github-warning": "github/githubWarning",
  "add-emoji": "github/addEmoji",
  "add-emoji-hovered": "github/addEmojiHovered",
  send: "github/send",
  "send-hovered": "github/sendHovered",
  "review-comment": "github/comment",
  "review-comment-unread": "github/review/commentUnread",
  "review-comment-hovered": "github/review/commentHovered",
  "review-comment-read-many": "github/review/commentReadMany",
  "review-comment-unread-many": "github/review/commentUnreadMany",
  "review-file-unread": "github/review/fileUnread",
  "review-default-avatar": "github/review/defaultAvatar",
  "review-non-mergeable": "github/review/nonMergeable",
  "review-branch-current": "github/review/branchCurrent",
  "inline-add": "inline/inlineAdd",
  "inline-add-hover": "inline/inlineAddHover",
  "edit-source": "general/edit",
  "green-checkmark": "general/greenCheckmark",
  // CI / code review status (`CIBuildStatusIcons`)
  "ci-pending": "run/testNotRunYet",
  "ci-failed": "run/testError",
  "ci-skipped": "run/testSkipped",
  "ci-failed-in-progress": "status/failedInProgress",
  // Symbols (also used by `symbol-<kind>`)
  class: "nodes/class",
  interface: "nodes/interface",
  enum: "nodes/enum",
  method: "nodes/method",
  function: "nodes/function",
  field: "nodes/field",
  variable: "nodes/variable",
} as const satisfies Record<string, string>;

type BaseName = keyof typeof ICONS;

// ---------------------------------------------------------------------------
// IDEA symbol kinds. Kinds with an expui node icon render it; the rest fall back
// to a letter badge ("k" for keywords…).

export type SymbolKind =
  | "class"
  | "interface"
  | "enum"
  | "struct"
  | "trait"
  | "method"
  | "function"
  | "constructor"
  | "field"
  | "property"
  | "variable"
  | "constant"
  | "parameter"
  | "module"
  | "namespace"
  | "package"
  | "type"
  | "annotation"
  | "kotlin-class"
  | "kotlin-class-abstract"
  | "kotlin-interface"
  | "kotlin-enum"
  | "kotlin-annotation"
  | "kotlin-object"
  | "keyword"
  | "snippet"
  | "file"
  | "text";

const SYMBOL_ICONS: Partial<Record<SymbolKind, string>> = {
  class: "nodes/class",
  interface: "nodes/interface",
  enum: "nodes/enum",
  struct: "nodes/record",
  trait: "nodes/interface",
  method: "nodes/method",
  function: "nodes/function",
  constructor: "nodes/constructor",
  field: "nodes/field",
  property: "nodes/property",
  variable: "nodes/variable",
  constant: "nodes/constant",
  parameter: "nodes/parameter",
  module: "nodes/module",
  namespace: "nodes/package",
  package: "nodes/package",
  type: "nodes/type",
  annotation: "nodes/annotation",
  "kotlin-class": "kotlin/classKotlin",
  "kotlin-class-abstract": "kotlin/abstractClassKotlin",
  "kotlin-interface": "kotlin/interfaceKotlin",
  "kotlin-enum": "kotlin/enumKotlin",
  "kotlin-annotation": "kotlin/annotationKotlin",
  "kotlin-object": "kotlin/objectKotlin",
  snippet: "nodes/template",
  file: "fileTypes/text",
  text: "fileTypes/text",
};

const NOT_SYMBOLS: ReadonlySet<string> = new Set(["file", "text"]);

export function isSymbolIcon(name: string): boolean {
  if (name.startsWith("symbol-")) return true;
  return Object.hasOwn(SYMBOL_ICONS, name) && !NOT_SYMBOLS.has(name);
}

export type IconName = BaseName | `symbol-${SymbolKind}`;

export const ICON_NAMES = Object.keys(ICONS) as BaseName[];

/**
 * Specific icon names that fall back to a more general one: a theme that overrides only the general
 * name still restyles both. Overriding the specific name wins.
 */
const ICON_FALLBACKS = {
  "spring-config-yaml": "spring-config",
  "spring-config-properties": "spring-config",
  "db-column-not-null": "db-column",
  "db-column-key-not-null": "db-column-key",
  "db-column-fk-not-null": "db-column-fk",
} as const satisfies Partial<Record<BaseName, BaseName>>;

function themedIcon(name: string): string | null | undefined {
  const themed = fileIconTheme?.icon?.(name);
  if (themed || !Object.hasOwn(ICON_FALLBACKS, name)) return themed;
  return fileIconTheme?.icon?.(ICON_FALLBACKS[name as keyof typeof ICON_FALLBACKS]);
}

function iconPath(name: string): string | undefined {
  const logo = LOGOS.get(name);
  if (logo) return iconPath(logo.fallback);
  const themed = themedIcon(name);
  if (themed && EXTERNAL.has(themed)) return themed;
  if (name.startsWith(EXTERNAL_PREFIX)) return EXTERNAL.has(name) ? name : undefined;
  if (name.startsWith("symbol-")) {
    const kind = name.slice(7);
    return Object.hasOwn(SYMBOL_ICONS, kind) ? SYMBOL_ICONS[kind as SymbolKind] : undefined;
  }
  return Object.hasOwn(ICONS, name) ? (ICONS as Record<string, string>)[name] : undefined;
}

// ---------------------------------------------------------------------------
// Icons supplied at runtime (plugin icon themes). The markup was sanitised by
// the backend (`ide_host::plugins::sanitize_svg`); names are `ext:<source>/<icon>`.

const EXTERNAL_PREFIX = "ext:";
const EXTERNAL = new Map<string, string>();

function forget(name: string) {
  for (const size of ["16", "20"]) {
    prepared.delete(`${name}|${size}`);
    prepared.delete(`${name}|${size}|on-fill`);
  }
}

/** FNV-1a: a short key for an icon's markup. */
export function markupKey(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}

const ROOT_ONLY = new Set(["viewBox", "width", "height", "id", "version"]);

/**
 * `Icon` keeps only the root's viewBox and draws on `fill="none"`: move the
 * root's other attributes onto a group, with SVG's default black fill.
 */
export function standaloneSvg(svg: string): string {
  const open = svg.indexOf("<svg");
  const start = svg.indexOf(">", open) + 1;
  const end = svg.lastIndexOf("</svg>");
  if (open < 0 || start <= open || end < start) return svg;
  const tag = svg.slice(open, start);
  const inherited = [...tag.matchAll(/\s([\w:-]+)="[^"]*"/g)]
    .filter((m) => !ROOT_ONLY.has(m[1] ?? "") && !m[1]?.startsWith("xmlns"))
    .map((m) => m[0])
    .join("");
  const fill = /\sfill="/.test(inherited) ? "" : ' fill="#000"';
  return `${tag}<g${fill}${inherited}>${svg.slice(start, end)}</g></svg>`;
}

/** Registers icons by name (`ext:…`); the returned function removes them. */
export function registerExternalIcons(icons: ReadonlyArray<readonly [name: string, svg: string]>): () => void {
  const names: string[] = [];
  for (const [name, svg] of icons) {
    if (!name.startsWith(EXTERNAL_PREFIX)) continue;
    EXTERNAL.set(name, svg);
    forget(name);
    names.push(name);
  }
  return () => {
    for (const name of names) {
      EXTERNAL.delete(name);
      forget(name);
    }
  };
}

/** A file icon theme (plugin `iconThemes`). Each method returns an icon name, or null for the built-in one. */
export interface FileIconTheme {
  file(fileName: string, path?: string | null): string | null;
  /**
   * A folder's icon. `role` is the role icon (`package`, `folder-source`, …) of a folder with a role:
   * the theme returns a name or pattern match only for the roles it lists, and null otherwise.
   */
  folder(
    folderName: string,
    expanded: boolean,
    holdsOpenFile?: boolean,
    path?: string | null,
    role?: string | null,
  ): string | null;
  icon?(name: string): string | null;
  /** The user's choice: Java and Kotlin files show the theme's file icon instead of their code element icon. */
  fileIconsForCode?: boolean;
}

let fileIconTheme: FileIconTheme | null = null;

/** True while the icon theme draws this icon itself. */
export function isThemedIcon(name: IconName): boolean {
  return !!themedIcon(name);
}

/** True while an icon theme is applied and its user asked for file icons on JVM source files. */
export function fileIconsForCode(): boolean {
  return !!fileIconTheme?.fileIconsForCode;
}

/** Bumped when the file icon theme changes; file lists subscribe to redraw their icons. */
export const useFileIconRevision = create<number>(() => 0);

/**
 * Sets the file icon theme: consulted after the user's own file type
 * associations and before the built-in icons.
 */
export function setFileIconTheme(theme: FileIconTheme | null) {
  if (fileIconTheme === theme) return;
  fileIconTheme = theme;
  bumpFileIconRevision();
}

/**
 * The icon theme's (or plugin path provider's) icon for a plain folder, or null to keep the built-in one.
 * With `role` (the folder's role icon), only the icon theme's name match for that role.
 */
export function themedFolderIconName(
  folderName: string,
  expanded = false,
  holdsOpenFile = false,
  path: string | null = null,
  role: IconName | null = null,
): IconName | null {
  if (role) return (fileIconTheme?.folder(folderName, expanded, holdsOpenFile, path, role) ?? null) as IconName | null;
  if (path) {
    const normalized = path.replace(/\\/g, "/");
    for (const provide of pathIconProviders) {
      const icon = provide(normalized);
      if (icon && iconPath(icon)) return icon as IconName;
    }
  }
  return (fileIconTheme?.folder(folderName, expanded, holdsOpenFile, path) ?? null) as IconName | null;
}

// ---------------------------------------------------------------------------
// SVG processing

const MONO_LIGHT = "#6c707e";
const MONO_DARK = "#ced0d6";
const COLOR_RE = /#[0-9a-f]{3,8}\b/gi;

interface Variant {
  viewBox: string;
  body: string;
}

interface Prepared {
  viewBox: string;
  /** Markup; element ids carry an `__ID__` placeholder prefix when `hasIds`. */
  html: string;
  hasIds: boolean;
  mono: boolean;
}

/** A path of the icon set as a file below `src/ui`, without the extension. */
const iconFile = (path: string) =>
  path.startsWith("openidea/") || path.startsWith("brands/") ? path : `expui/${path}`;

function raw(path: string): string | undefined {
  if (path.startsWith(EXTERNAL_PREFIX)) return EXTERNAL.get(path);
  return RAW[`./${iconFile(path)}.svg`];
}

function parse(svg: string): Variant {
  const open = svg.indexOf("<svg");
  const start = svg.indexOf(">", open) + 1;
  const end = svg.lastIndexOf("</svg>");
  const tag = svg.slice(open, start);
  const w = /\bwidth="([\d.]+)"/.exec(tag)?.[1] ?? "16";
  const h = /\bheight="([\d.]+)"/.exec(tag)?.[1] ?? w;
  const viewBox = /\bviewBox="([^"]+)"/.exec(tag)?.[1] ?? `0 0 ${w} ${h}`;
  const body = svg
    .slice(start, end)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(title|metadata)\b[\s\S]*?<\/\1>/g, "")
    .replace(/>\s+</g, "><")
    .replace(/\bid="([^"]+)"/g, 'id="__ID__$1"')
    .replace(/url\(#([^)]+)\)/g, "url(#__ID__$1)")
    .replace(/href="#([^"]+)"/g, 'href="#__ID__$1"')
    .trim();
  return { viewBox, body };
}

const colours = (s: string) => new Set((s.match(COLOR_RE) ?? []).map((c) => c.toLowerCase()));
const only = (set: Set<string>, c: string) => set.size > 0 && [...set].every((x) => x === c);

const prepared = new Map<string, Prepared | null>();

function build(lightSrc: string, darkSrc: string | undefined, keepColours: boolean): Omit<Prepared, "hasIds"> {
  const light = parse(lightSrc);
  const dark = darkSrc ? parse(darkSrc) : undefined;
  const viewBox = light.viewBox;
  if (!keepColours && only(colours(light.body), MONO_LIGHT) && (!dark || only(colours(dark.body), MONO_DARK))) {
    return { viewBox, html: light.body.replace(COLOR_RE, "currentColor"), mono: true };
  }
  if (!dark) return { viewBox, html: light.body, mono: false };
  const html =
    `<g class="${styles.light}">${light.body.replace(/__ID__/g, "__ID__l")}</g>` +
    `<g class="${styles.dark}">${dark.body.replace(/__ID__/g, "__ID__d")}</g>`;
  return { viewBox, html, mono: false };
}

/**
 * Drawn in the button's foreground on a solid status fill (the running Run widget's Rerun and
 * Stop): an icon theme may restyle their shape, but its colours would vanish on the fill.
 */
const ON_FILL = new Set<string>(["rerun-filled", "restart-debug-filled", "stop-filled"]);

function prepareFor(name: string, path: string, large: boolean): Prepared | null {
  const p = prepare(path, large);
  if (!p || p.mono || !ON_FILL.has(name) || !EXTERNAL.has(path)) return p;
  const key = `${path}|${large ? 20 : 16}|on-fill`;
  let out = prepared.get(key);
  if (out === undefined) {
    const html = p.html.replace(COLOR_RE, "currentColor");
    out = { viewBox: p.viewBox, html, hasIds: p.hasIds, mono: true };
    prepared.set(key, out);
  }
  return out;
}

const QUOTE_PREPARED: Prepared = {
  viewBox: "0 0 16 16",
  html: '<path d="M3 3v10M6.5 4.5H13M6.5 8H13M6.5 11.5H11" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/>',
  hasIds: false,
  mono: true,
};

function prepare(path: string, large: boolean): Prepared | null {
  if (path === ICONS.quote) return QUOTE_PREPARED;
  const key = `${path}|${large ? 20 : 16}`;
  let out = prepared.get(key);
  if (out !== undefined) return out;
  const base = large && raw(`${path}@20x20`) ? `${path}@20x20` : path;
  const lightSrc = raw(base);
  // Drawn empty, and again once its folder is loaded.
  if (!lightSrc && !path.startsWith(EXTERNAL_PREFIX) && iconFolderPending(iconFile(path))) return EMPTY;
  out = null;
  if (lightSrc) {
    const b = build(lightSrc, raw(`${base}_dark`), path.startsWith("breakpoints/"));
    out = { ...b, hasIds: b.html.includes("__ID__") };
  }
  prepared.set(key, out);
  return out;
}

const EMPTY: Prepared = { viewBox: "0 0 16 16", html: "", hasIds: false, mono: true };

const withIds = (p: Prepared, prefix: string) => (p.hasIds ? p.html.replace(/__ID__/g, prefix) : p.html);

/** Parsed markup by source, cloned into each icon: a tree or list mounts dozens of the same icon
 *  per frame, and parsing `innerHTML` for each one costs more than the rest of the row. */
const parsed = new Map<string, SVGSVGElement>();

function fillIcon(svg: SVGSVGElement, html: string, shared: boolean) {
  let source = shared ? parsed.get(html) : undefined;
  if (!source) {
    source = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    source.innerHTML = html;
    if (shared) parsed.set(html, source);
  }
  const doc = svg.ownerDocument;
  svg.replaceChildren(
    ...Array.from(source.childNodes, (n) =>
      doc === source.ownerDocument ? n.cloneNode(true) : doc.importNode(n, true),
    ),
  );
}

// ---------------------------------------------------------------------------

/** Largest `data:` image accepted as an icon (an avatar or a status badge a plugin fetched). */
const MAX_IMAGE_ICON = 64 * 1024;

/** A small raster image given as a `data:` URI (PNG, JPEG, GIF, WebP), shown in place of an icon. */
export function isImageIcon(name: string): boolean {
  return name.length <= MAX_IMAGE_ICON && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/.test(name);
}

/** An image of unknown origin shown as an icon, only ever through `<img>`. */
export interface LogoImage {
  light: string;
  dark: string;
  /** The icon shown when neither image loads. */
  fallback: string;
  /** Drawn in black: inverted in dark themes. */
  black?: boolean;
}

const LOGOS = new Map<string, LogoImage>();
const logoNames = new Map<string, string>();

/** The icon name that draws `image`: the same one for the same image, in this window only. */
export function logoIcon(image: LogoImage): string {
  const key = JSON.stringify([image.light, image.dark, image.fallback, !!image.black]);
  let name = logoNames.get(key);
  if (!name) {
    name = `logo:${logoNames.size}`;
    logoNames.set(key, name);
    LOGOS.set(name, image);
  }
  return name;
}

export interface IconProps {
  /**
   * Icon name; unknown names render the generic file icon. `symbol-<kind>` renders a symbol node icon,
   * and a raster `data:` image URI (see `isImageIcon`) renders that image.
   */
  name: IconName | (string & {});
  size?: number;
  className?: string;
  style?: CSSProperties;
  /** Accessible label; icons are decorative (aria-hidden) without one. */
  label?: string;
}

/** OpenIDEA's own brand icons follow Settings › Appearance › App icon, else the bundled mark. */
const BRAND_ICONS: ReadonlySet<string> = new Set(["openidea", "openidea-mark"]);

function AppIcon(props: IconProps) {
  const custom = useCustomAppIcon();
  if (!custom) return <SvgIcon {...props} />;
  const { size = 16, className, style, label } = props;
  return (
    <img
      className={clsx(styles.icon, styles.logo, className)}
      style={style}
      src={custom}
      width={size}
      height={size}
      alt={label ?? ""}
      aria-hidden={label ? undefined : true}
      draggable={false}
    />
  );
}

export function Icon(props: IconProps) {
  if (BRAND_ICONS.has(props.name)) return <AppIcon {...props} />;
  const logo = LOGOS.get(props.name);
  if (logo) return <LogoIcon {...props} logo={logo} />;
  return isImageIcon(props.name) ? <ImageIcon {...props} /> : <SvgIcon {...props} />;
}

function ImageIcon({ name, size = 16, className, style, label }: IconProps) {
  return (
    <img
      className={clsx(styles.icon, styles.image, className)}
      style={style}
      src={name}
      width={size}
      height={size}
      alt={label ?? ""}
      aria-hidden={label ? undefined : true}
      draggable={false}
    />
  );
}

function LogoIcon({ logo, ...props }: IconProps & { logo: LogoImage }) {
  const { size = 16, className, style, label } = props;
  const [failed, setFailed] = useState<readonly string[]>([]);
  const usable = (src: string) => !failed.includes(src);
  const light = [logo.light, logo.dark].find(usable);
  const dark = [logo.dark, logo.light].find(usable);
  if (!light || !dark) return <Icon {...props} name={logo.fallback} />;
  const image = (src: string, theme?: string) => (
    <img
      className={clsx(styles.icon, styles.logo, logo.black && styles.logoBlack, theme, className)}
      style={style}
      src={src}
      width={size}
      height={size}
      alt={label ?? ""}
      aria-hidden={label ? undefined : true}
      draggable={false}
      referrerPolicy="no-referrer"
      onError={() => setFailed((all) => [...all, src])}
    />
  );
  if (light === dark) return image(light);
  return (
    <>
      {image(light, styles.logoLight)}
      {image(dark, styles.logoDark)}
    </>
  );
}

function SvgIcon({ name, size = 16, className, style, label }: IconProps) {
  useFileIconRevision();
  const uid = useId();
  const path = iconPath(name);
  const p = (path && prepareFor(name, path, size >= 18)) || prepare(ICONS.file, size >= 18) || EMPTY;
  const html = useMemo(() => withIds(p, `i${uid.replace(/[^a-zA-Z0-9_-]/g, "")}-`), [p, uid]);
  const ref = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    // Markup with per-instance ids is unique to this icon: nothing to share.
    if (ref.current) fillIcon(ref.current, html, !p.hasIds);
  }, [html, p.hasIds]);
  if (!path && name.startsWith("symbol-")) {
    return <SymbolBadge kind={name.slice(7)} className={className} style={style} />;
  }
  return (
    <svg
      ref={ref}
      className={clsx(styles.icon, p.mono && styles.mono, className)}
      style={style}
      width={size}
      height={size}
      viewBox={p.viewBox}
      fill="none"
      aria-hidden={label ? undefined : true}
      role={label ? "img" : undefined}
      aria-label={label}
      focusable="false"
    />
  );
}

let markupSeq = 0;

/** SVG markup for non-React (CodeMirror DOM) callers; `null` when the name is unknown. */
export function iconMarkup(name: string, size = 16, className?: string): string | null {
  return markupAs(name, name, size, className);
}

function markupAs(name: string, shown: string, size: number, className?: string): string | null {
  const path = iconPath(name);
  const p = path && prepareFor(name, path, size >= 18);
  if (!p) return null;
  const cls = clsx(styles.icon, p.mono && styles.mono, className);
  const html = withIds(p, `m${++markupSeq}-`);
  return `<svg class="${cls}" ${markupData(shown, size, className)} width="${size}" height="${size}" viewBox="${p.viewBox}" fill="none" aria-hidden="true" focusable="false">${html}</svg>`;
}

const attr = (v: string) => v.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function markupData(name: string, size: number, className?: string) {
  const cls = className ? ` data-icon-class="${attr(className)}"` : "";
  return `data-icon="${attr(name)}" data-icon-size="${size}"${cls}`;
}

const renderedMarkup = new WeakMap<Element, { p: Prepared; className: string | undefined }>();

function resolveMarkupPrepared(name: string, size: number): Prepared | null {
  const path = iconPath(name);
  const direct = path && prepareFor(name, path, size >= 18);
  if (direct) return direct;
  if (name.startsWith("symbol-")) return null;
  return prepareFor("file", ICONS.file, size >= 18);
}

function repaintMarkup() {
  if (typeof document === "undefined") return;
  const themeChanged = themeRevision !== lastThemeRevision;
  lastThemeRevision = themeRevision;
  const selector = themeChanged ? "[data-icon][data-icon-size]" : "svg[data-icon][data-icon-size]:empty";
  for (const doc of workbenchDocuments()) {
    for (const el of doc.querySelectorAll<HTMLElement | SVGElement>(selector)) {
      const name = el.getAttribute("data-icon") ?? "";
      const size = Number(el.getAttribute("data-icon-size")) || 16;
      const className = el.getAttribute("data-icon-class") ?? undefined;
      const p = resolveMarkupPrepared(name, size);
      const isSvg = el.localName === "svg";
      if (p) {
        if (isSvg) {
          const prev = renderedMarkup.get(el);
          if ((prev && prev.p === p && prev.className === className) || (!p.html && !el.firstChild)) continue;
          const cls = clsx(styles.icon, p.mono && styles.mono, className);
          if (el.getAttribute("class") !== cls) el.setAttribute("class", cls);
          if (el.getAttribute("viewBox") !== p.viewBox) el.setAttribute("viewBox", p.viewBox);
          fillIcon(el as SVGSVGElement, withIds(p, `m${++markupSeq}-`), !p.hasIds);
          renderedMarkup.set(el, { p, className });
          continue;
        }
      } else if (!isSvg) {
        continue;
      }
      el.outerHTML = iconMarkupOrFallback(name, size, className);
    }
  }
}

useFileIconRevision.subscribe(repaintMarkup);

/**
 * Gutter icon markup in the 14px gutter column. The plain play glyph fills its canvas, so it is
 * drawn smaller; the other gutter icons (run-all, status badges, inheritance arrows, file types)
 * carry padding or compose several shapes and need the full 14px to look the same size.
 */
export function gutterIconMarkup(name: string): string | null {
  return iconMarkup(name, name === "gutter-run" ? 12 : 14);
}

/**
 * Like `iconMarkup`, but never `null`: what `<Icon>` renders for unknown names
 * (a symbol letter badge, else the generic file icon). Plain strings, so
 * CodeMirror callers need no React renderer.
 */
export function iconMarkupOrFallback(name: string, size = 16, className?: string): string {
  const html = iconMarkup(name, size, className);
  if (html !== null) return html;
  if (name.startsWith("symbol-")) {
    const kind = name.slice(7).replace(/[^\w-]/g, "");
    const letter = symbolLetter(kind).replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
    return `<span class="${styles.symbol}" ${markupData(name, size, className)} data-kind="${kind}" aria-hidden="true">${letter}</span>`;
  }
  return markupAs("file", name, size, className) ?? "";
}

export function hasIcon(name: string): boolean {
  return iconPath(name) !== undefined || name.startsWith("symbol-");
}

// ---------------------------------------------------------------------------
// Symbol kind badges

const SYMBOL_LETTERS: Record<SymbolKind, string> = {
  class: "C",
  interface: "I",
  enum: "E",
  struct: "S",
  trait: "T",
  method: "m",
  function: "ƒ",
  constructor: "c",
  field: "f",
  property: "p",
  variable: "v",
  constant: "K",
  parameter: "a",
  module: "M",
  namespace: "N",
  package: "P",
  type: "T",
  annotation: "@",
  "kotlin-class": "C",
  "kotlin-class-abstract": "C",
  "kotlin-interface": "I",
  "kotlin-enum": "E",
  "kotlin-annotation": "@",
  "kotlin-object": "O",
  keyword: "k",
  snippet: "~",
  file: "F",
  text: "t",
};

export function symbolLetter(kind: string): string {
  return SYMBOL_LETTERS[kind as SymbolKind] ?? kind.charAt(0) ?? "?";
}

/** Symbol kind icon (expui `nodes/*`), or a letter badge for kinds without one. */
export function SymbolBadge({
  kind,
  size = 16,
  className,
  style,
}: {
  kind: SymbolKind | (string & {});
  size?: number;
  className?: string;
  style?: CSSProperties;
}) {
  if (SYMBOL_ICONS[kind as SymbolKind]) {
    return <Icon name={`symbol-${kind}`} size={size} className={className} style={style} />;
  }
  return (
    <span className={clsx(styles.symbol, className)} style={style} data-kind={kind} aria-hidden>
      {symbolLetter(kind)}
    </span>
  );
}

// ---------------------------------------------------------------------------
// File type icons — the one place that maps file names to icons (project tree,
// editor tabs, Search Everywhere, recent files, VCS trees…). Lookup order: exact
// file name, name patterns, two-part extension (`gradle.kts`), extension.

/** `icon: "a b c"` → `{ a: icon, b: icon, c: icon }`. */
function table(groups: Partial<Record<IconName, string>>): Record<string, IconName> {
  const out: Record<string, IconName> = {};
  for (const [icon, keys] of Object.entries(groups) as [IconName, string][]) {
    for (const key of keys.split(/\s+/)) if (key) out[key] = icon;
  }
  return out;
}

/** Lower-case file names. */
const FILE_NAMES = table({
  "file-docker": "dockerfile containerfile",
  "file-makefile": "makefile gnumakefile bsdmakefile makefile.am makefile.in kbuild",
  "file-cmake": "cmakelists.txt cmakecache.txt",
  "file-perl": "makefile.pl build.pl cpanfile",
  "file-git": ".gitattributes .gitmodules .gitconfig .git-blame-ignore-revs .mailmap .worktreeinclude",
  "file-ignored":
    ".gitignore .gitignore_global .dockerignore .npmignore .prettierignore .eslintignore .stylelintignore .hgignore .ignore .rgignore " +
    ".fdignore .helmignore .vscodeignore .gcloudignore .slugignore .cfignore .bzrignore .containerignore",
  "file-config":
    ".editorconfig justfile procfile .npmrc .nvmrc .yarnrc .node-version .python-version .ruby-version " +
    ".tool-versions .browserslistrc .pypirc .flake8 .pylintrc pylintrc setup.cfg tox.ini pytest.ini mypy.ini " +
    ".coveragerc .hgrc hgrc credentials .jshintrc .gemrc .clang-format .clang-tidy .clangd .watchmanconfig .arcconfig",
  "file-npm": "package.json",
  "file-lock":
    "package-lock.json npm-shrinkwrap.json pnpm-lock.yaml bun.lockb deno.lock go.sum go.work.sum " + "package.resolved",
  "file-cargo": "cargo.toml",
  "file-cargo-lock": "cargo.lock",
  "file-gomod": "go.mod",
  "file-gowork": "go.work",
  "file-pyproject": "pyproject.toml",
  "file-pipenv": "pipfile",
  "file-python": "sconstruct sconscript",
  "file-ruby":
    "gemfile rakefile podfile vagrantfile brewfile guardfile fastfile appfile capfile dangerfile steepfile " +
    ".irbrc .pryrc",
  "file-shell":
    ".bashrc .bash_profile .bash_login .bash_logout .bash_aliases .profile .zshrc .zshenv .zprofile .zlogin " +
    ".zlogout .kshrc pkgbuild apkbuild .envrc",
  "file-dotenv": ".flaskenv",
  "file-gradle": "gradlew",
  "file-maven": "pom.xml mvnw",
  "file-jenkins": "jenkinsfile",
  "file-bazel": "build workspace .bazelrc .bazelversion",
  "file-terraform": ".terraformrc terraform.rc",
  "file-clojure": "deps.edn project.clj bb.edn",
  "file-erlang": "rebar.config sys.config",
  "file-r": ".rprofile",
  "file-lua": ".luacheckrc",
  "file-yaml": "citation.cff",
  "file-manifest": "manifest.mf",
  "file-readme": "readme readme.txt",
  "file-text": "authors notice codeowners contributors changelog",
});

/** Name patterns, tried in order (lower-case names). */
const NAME_PATTERNS: readonly (readonly [RegExp, IconName])[] = [
  [/\.(dockerignore|containerignore)$/, "file-ignored"],
  [/^(dockerfile|containerfile)[.-]/, "file-docker"],
  [/^.*compose.*\.ya?ml$/, "file-docker"],
  [/^\.env(\.|$)/, "file-dotenv"],
  [/^(licen[cs]e|copying)(-[\w.-]+|\.(md|txt|rst))?$/, "file-license"],
  [/^requirements([.-][\w.-]*)?\.(txt|in)$/, "file-requirements"],
  [/^(ts|js)config(\.[\w-]+)?\.json$/, "file-config"],
  [/\.config\.[cm]?[jt]s$/, "file-config"],
  [/^\.(eslintrc|prettierrc|stylelintrc|babelrc|swcrc|lintstagedrc|commitlintrc|markdownlintrc)(\.|$)/, "file-config"],
];

/** Lower-case extensions, including two-part ones (`gradle.kts`). */
const EXT_ICONS = table({
  "file-python": "py pyi pyw pyx pxd",
  "file-jupyter": "ipynb",
  "file-js": "js mjs cjs ejs",
  "file-jsx": "jsx",
  "file-ts": "ts mts cts",
  "file-tsx": "tsx",
  "file-arkts": "ets",
  "file-vue": "vue",
  "file-svelte": "svelte",
  "file-jsp": "jsp jspx jspf jsph tag tagf tagx",
  "file-gsp": "gsp",
  "file-razor": "cshtml razor",
  "file-freemarker": "ftl ftlh ftlx",
  "file-t4": "tt ttinclude",
  "file-cfml": "cfc cfm cfs",
  "file-astro": "astro",
  "file-json":
    "json jsonc json5 jsonl ndjson geojson topojson webmanifest har avsc code-workspace code-snippets map uproject uplugin xcstrings asmdef asmref",
  "file-md": "md mdx markdown mdown mkd mkdn mdwn ronn workbook",
  "file-word": "doc docx rtf odt",
  "file-pdf": "pdf",
  "file-rst": "rst",
  "file-yaml": "yaml yml asset scene unity prefab mat anim controller overridecontroller lighting shadervariants",
  "file-toml": "toml",
  "file-text": "txt text",
  "file-log": "log",
  "file-csv": "csv tsv",
  "file-html": "html htm shtml html.tmpl djhtml jinja jinja2 j2 twig",
  "file-xhtml": "xhtml",
  "file-css": "css pcss postcss",
  "file-uss": "uss",
  "file-less": "less",
  "file-sass": "sass",
  "file-scss": "scss",
  "file-xml":
    "xml xsl xslt plist entitlements xcprivacy csproj fsproj vbproj esproj sqlproj vcxproj dcproj shproj proj slnx props targets nuspec xaml axaml resx wsdl fxml iml jnlp rss atom " +
    "xliff xlf storyboard xib tld pom",
  "file-xsd": "xsd",
  "file-uxml": "uxml",
  "file-shell": "sh bash zsh ksh ash dash bats fish command",
  "file-powershell": "ps1 psm1 psd1 pssc psrc",
  "file-windows": "bat cmd exe",
  "file-sql": "sql ddl dml psql pgsql mysql",
  "file-graphql": "graphql graphqls gql",
  "file-proto": "proto txtpb textproto pbtxt textpb",
  "file-image": "png jpg jpeg gif svg webp ico icns bmp tif tiff avif",
  "file-archive": "zip tar gz tgz bz2 xz zst 7z rar jar war whl egg",
  "file-config": "ini cfg conf cnf inf reg url desktop service socket timer config xcconfig",
  "file-dotenv": "env",
  "file-lock": "lock lockb",
  "file-ignored": "dockerignore gitignore",
  "file-properties": "properties prefs strings",
  "file-font": "ttf otf woff woff2",
  "file-patch": "patch diff rej",
  "file-java": "java",
  class: "class",
  "file-kotlin": "kt",
  "file-kotlin-script": "kts",
  "file-groovy": "groovy gvy gy gsh",
  "file-gradle": "gradle",
  "file-gradle-kts": "gradle.kts",
  "file-scala": "scala sc sbt mill",
  "file-php": "php phtml php3 php4 php5 phps phpt",
  "file-perl": "pl pm pod psgi cgi t",
  "file-c": "c",
  "file-h": "h hpp hh hxx h++ cuh",
  "file-cpp": "cpp cc cxx c++ ipp tpp inl ixx cppm cu ino",
  "file-objc": "m",
  "file-objcpp": "mm",
  "file-csharp": "cs csx",
  "file-fsharp": "fs fsi fsx",
  "file-swift": "swift swiftinterface",
  "file-go": "go gotmpl tmpl gohtml",
  "file-rust": "rs",
  "file-ruby": "rb rake gemspec ru rbi jbuilder podspec erb rhtml",
  "file-lua": "lua luau rockspec",
  "file-zig": "zig zon",
  "file-odin": "odin",
  "file-gdscript": "gd",
  "file-godot": "tscn tres godot import",
  "file-gdshader": "gdshader gdshaderinc",
  "file-asm": "asm s",
  "file-wgsl": "wgsl wesl",
  "file-shader": "shader hlsl hlsli cginc compute",
  "file-asciidoc": "adoc asciidoc",
  "file-typst": "typ",
  "file-d": "d di",
  "file-gherkin": "feature",
  "file-prisma": "prisma",
  "file-slint": "slint",
  "file-dart": "dart",
  "file-elixir": "ex exs",
  "file-erlang": "erl hrl escript app.src",
  "file-gleam": "gleam",
  "file-haskell": "hs lhs hs-boot hsig",
  "file-ocaml": "ml mli mll mly",
  "file-clojure": "clj cljs cljc cljd edn bb",
  "file-julia": "jl",
  "file-r": "r rprofile",
  "file-nix": "nix",
  "file-latex": "tex ltx sty cls dtx ins bbx cbx bib",
  "file-docker": "dockerfile containerfile",
  "file-makefile": "mk mak make",
  "file-cmake": "cmake",
  "file-bazel": "bazel bzl",
  "file-terraform": "tf tofu tfvars tfcomponent.hcl tfdeploy.hcl tftest.hcl tfmock.hcl tfquery.hcl",
  "file-hcl": "hcl nomad pkr.hcl",
  "file-http": "http rest",
  "file-regexp": "regexp",
  "file-idl": "idl",
  "file-binary": "bin dat so dylib dll o a wasm pyc",
});

/** Source files for languages without a file-type icon. */
const CODE_EXT = new Set(["nim", "wit", "wat", "sol", "v", "sv"]);
const JINJA_EXT = new Set(["jinja", "jinja2", "j2"]);
const GENERIC_ICONS: ReadonlySet<IconName> = new Set(["file-text", "file-unknown", "file-code"]);

let iconOverride: ((fileName: string) => IconName | null) | null = null;

/** Lets the user's file type associations (Settings › File Types) pick icons first. */
export function setFileIconOverride(resolve: ((fileName: string) => IconName | null) | null) {
  iconOverride = resolve;
}

/** Icons for exact project paths (plugin `decorations.set-file-icon`), newest first: before filename globs. */
let pathIconProviders: ReadonlyArray<(path: string) => string | null> = [];

/** Icons for particular files (plugin `fileIcons`), newest first: after path providers, before the icon theme's. */
let fileIconProviders: ReadonlyArray<(fileName: string, path: string | null) => string | null> = [];

/** Bumps the file-icon revision so mounted trees and editor tabs re-resolve icons. */
export function bumpFileIconRevision() {
  themeRevision++;
  useFileIconRevision.setState((n) => n + 1, true);
}

/** Adds an exact-path icon provider for files and plain folders; the returned function removes it. */
export function addPathIconProvider(resolve: (path: string) => string | null): () => void {
  pathIconProviders = [resolve, ...pathIconProviders];
  bumpFileIconRevision();
  return () => {
    pathIconProviders = pathIconProviders.filter((p) => p !== resolve);
    bumpFileIconRevision();
  };
}

/** Adds a file icon provider (an `ext:` or built-in icon name or null); the returned function removes it. */
export function addFileIconProvider(resolve: (fileName: string, path: string | null) => string | null): () => void {
  fileIconProviders = [resolve, ...fileIconProviders];
  bumpFileIconRevision();
  return () => {
    fileIconProviders = fileIconProviders.filter((p) => p !== resolve);
    bumpFileIconRevision();
  };
}

/** Picks a file-type icon from a file name. */
export function fileIconName(fileName: string, path: string | null = null): IconName {
  const custom = iconOverride?.(fileName);
  if (custom) return custom;
  if (path) {
    const normalized = path.replace(/\\/g, "/");
    for (const provide of pathIconProviders) {
      const icon = provide(normalized);
      if (icon && iconPath(icon)) return icon as IconName;
    }
  }
  for (const provide of fileIconProviders) {
    const icon = provide(fileName, path);
    if (icon && iconPath(icon)) return icon as IconName;
  }
  const themed = fileIconTheme?.file(fileName, path);
  if (themed) return themed as IconName;
  // A file `go test` builds as a test: the name is case-sensitive, and `_…` / `.…` files are ignored.
  if (/^[^._].*_test\.go$/.test(fileName)) return "file-go-test";
  const lower = fileName.toLowerCase();
  const named = FILE_NAMES[lower] ?? NAME_PATTERNS.find(([re]) => re.test(lower))?.[1];
  if (named) return named;
  const dot = lower.lastIndexOf(".");
  if (dot <= 0) return "file-text";
  const ext = lower.slice(dot + 1);
  // A Jinja2 template has the icon of what it renders (`nginx.conf.j2`); HTML when the name doesn't tell.
  if (JINJA_EXT.has(ext)) {
    const inner = fileIconName(fileName.slice(0, dot));
    if (!GENERIC_ICONS.has(inner)) return inner;
  }
  const prev = lower.lastIndexOf(".", dot - 1);
  const ext2 = prev > 0 ? lower.slice(prev + 1) : undefined;
  const icon = (ext2 && EXT_ICONS[ext2]) || EXT_ICONS[ext];
  if (icon) return icon;
  if (CODE_EXT.has(ext)) return "file-code";
  return "file-unknown";
}

export type FolderKind =
  | "plain"
  | "source"
  | "test"
  | "resources"
  | "web"
  | "testResources"
  | "excluded"
  | "library"
  | "github"
  | "module"
  | "package"
  | "generatedSource"
  | "generatedTest"
  | "compiled"
  | "javadoc";

/** Folder icon by role (expui has no separate "open" folder glyph). */
export function folderIconName(kind: FolderKind = "plain"): IconName {
  switch (kind) {
    case "source":
      return "folder-source";
    case "test":
      return "folder-test";
    case "resources":
      return "folder-resources";
    case "web":
      return "folder-web";
    case "testResources":
      return "folder-test-resources";
    case "excluded":
      return "folder-excluded";
    case "library":
      return "folder-library";
    case "github":
      return "folder-github";
    case "module":
      return "module";
    case "package":
      return "package";
    case "generatedSource":
      return "folder-generated-source";
    case "generatedTest":
      return "folder-generated-test";
    case "compiled":
      return "folder-compiled";
    case "javadoc":
      return "folder-javadoc";
    default:
      return "folder";
  }
}

/** Validated built-in and registered, sanitized plugin icons. */
export function isIconName(name: string): name is IconName {
  return iconPath(name) !== undefined;
}
