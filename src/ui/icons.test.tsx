import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { activateFeatures, featuresReady } from "@/features";
import { getAction } from "@/platform/actions";
import { useContributions } from "@/workbench/contributions";
import {
  Icon,
  ICON_NAMES,
  addPathIconProvider,
  SymbolBadge,
  fileIconName,
  hasIcon,
  iconMarkup,
  isIconName,
  logoIcon,
  iconMarkupOrFallback,
  registerExternalIcons,
  setFileIconTheme,
  themedFolderIconName,
} from "./icons";

describe("tool window icons", () => {
  let dispose: () => void = () => {};
  beforeAll(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    dispose = activateFeatures();
    await featuresReady();
    // Settings loads the language status widgets asynchronously in development.
    await vi.waitFor(() => expect(getAction("python.interpreterPopup")).toBeDefined());
  });
  afterAll(() => {
    dispose();
    vi.restoreAllMocks();
  });

  it("gives every built-in tool window its own existing icon", () => {
    const windows = [...useContributions.getState().toolWindows.values()];
    const ids = windows.map((w) => w.id);
    for (const id of [
      "project",
      "structure",
      "bookmarks",
      "find",
      "usages",
      "hierarchy",
      "problems",
      "commit",
      "git",
    ]) {
      expect(ids).toContain(id);
    }
    const icons = windows.map((w) => w.icon);
    for (const icon of icons) expect(hasIcon(icon), icon).toBe(true);
    expect(new Set(icons).size).toBe(icons.length);
  });

  it("renders every tool window icon monochrome at menu (16px) and stripe (20px) sizes", () => {
    const names = new Set<string>([
      ...[...useContributions.getState().toolWindows.values()].map((w) => w.icon),
      ...ICON_NAMES.filter((n) => n.startsWith("toolwindow-")),
    ]);
    for (const name of names) {
      for (const size of [16, 20]) {
        const html = iconMarkup(name, size) ?? "";
        expect(html, `${name}@${size}`).toContain("currentColor");
        expect(html, `${name}@${size}`).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      }
    }
  });
});

describe("Icon", () => {
  it("resolves every name to an SVG asset", () => {
    for (const name of ICON_NAMES) expect(iconMarkup(name), name).toMatch(/^<svg/);
  });

  it("resolves literal icon names on built-in icons and buttons without the generic file fallback", () => {
    const src = path.resolve(import.meta.dirname, "..");
    const unknown: string[] = [];
    for (const file of fs.readdirSync(src, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".tsx") || file.endsWith(".test.tsx")) continue;
      const source = fs.readFileSync(path.join(src, file), "utf8");
      const literal = /<(?:Icon\b[^<>]*?\bname|(?:IconButton|Button|BarButton|ToolButton)\b[^<>]*?\bicon)="([\w-]+)"/g;
      for (const [, name] of source.matchAll(literal)) {
        if (name && !hasIcon(name)) unknown.push(file + " " + name);
      }
    }
    expect(unknown).toEqual([]);
  });

  it("uses the new UI edit glyph for Edit Source and distinct glyphs for related actions", () => {
    const glyph = (name: string) => iconMarkup(name)?.replace(/ data-icon="[^"]+"/, "");
    expect(glyph("edit-source")).toBe(glyph("edit"));
    for (const [name, other] of [
      ["move-to-window", "external-link"],
      ["diff-with-clipboard", "diff"],
      ["bulb-grey", "bulb"],
    ] as const) {
      expect(glyph(name)).toBeTruthy();
      expect(glyph(name)).not.toBe(glyph(other));
    }
  });

  it("rejects inherited object keys as icon names", () => {
    for (const name of ["__proto__", "constructor", "toString", "symbol-__proto__", "symbol-toString"]) {
      expect(isIconName(name), name).toBe(false);
      expect(iconMarkup(name), name).toBeNull();
    }
    expect(isIconName("symbol-constructor")).toBe(true);
  });

  it("draws Kotlin declarations with their own coloured icons, apart from the Java ones", () => {
    const kotlin = ["class", "class-abstract", "interface", "enum", "annotation", "object"].map((k) => `kotlin-${k}`);
    for (const name of [
      ...kotlin,
      ...["class", "class-abstract", "interface", "enum", "annotation", "object"].map((k) => `symbol-kotlin-${k}`),
    ]) {
      expect(isIconName(name), name).toBe(true);
      expect(iconMarkup(name), name).toContain("<svg");
    }
    expect(iconMarkup("kotlin-class")).not.toBe(iconMarkup("class"));
    expect(iconMarkup("symbol-kotlin-enum")).not.toBe(iconMarkup("symbol-enum"));
  });

  it("falls back like <Icon> for unknown names, without React", () => {
    const { container } = render(<Icon name="symbol-macro" />);
    const withoutData = (html: string) => html.replace(/ data-icon(?:-[a-z]+)?="[^"]*"/g, "");
    expect(withoutData(iconMarkupOrFallback("symbol-macro"))).toBe(container.innerHTML);
    const withoutIds = (html: string) => withoutData(html).replace(/\bm\d+-/g, "");
    expect(withoutIds(iconMarkupOrFallback("no-such-icon"))).toBe(withoutIds(iconMarkup("file")!));
  });

  it("keeps the requested name on markup so a theme change can repaint it", () => {
    expect(iconMarkupOrFallback("no-such-icon", 14, "x")).toContain(
      'data-icon="no-such-icon" data-icon-size="14" data-icon-class="x"',
    );
    expect(iconMarkupOrFallback("symbol-macro")).toContain('data-icon="symbol-macro"');
  });

  it("repaints markup outside React when the icon theme changes", () => {
    const unregister = registerExternalIcons([["ext:t/arrow", '<svg viewBox="0 0 16 16"><path d="M1 1h9z"/></svg>']]);
    document.body.innerHTML = `<div>${iconMarkupOrFallback("chevron-right", 14)}</div>`;
    const svg = document.body.querySelector("svg");
    setFileIconTheme({
      file: () => null,
      folder: () => null,
      icon: (n) => (n === "chevron-right" ? "ext:t/arrow" : null),
    });
    expect(document.body.querySelector("svg")).toBe(svg);
    expect(document.body.innerHTML).toContain("M1 1h9z");
    expect(document.body.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe("chevron-right");
    setFileIconTheme(null);
    expect(document.body.querySelector("svg")).toBe(svg);
    expect(document.body.innerHTML).not.toContain("M1 1h9z");
    unregister();
    document.body.innerHTML = "";
  });

  it("renders monochrome icons with currentColor and coloured ones with both theme variants", () => {
    const { container } = render(
      <>
        <Icon name="search" />
        <Icon name="file-python" />
      </>,
    );
    const [mono, colour] = container.querySelectorAll("svg");
    expect(mono!.innerHTML).toContain("currentColor");
    expect(mono!.innerHTML).not.toMatch(/#6C707E/i);
    expect(colour!.querySelectorAll("g")).toHaveLength(2);
  });

  it("draws a theme's Rerun and Stop icons in the filled button's foreground", () => {
    const unregister = registerExternalIcons([
      ["ext:t/rerun", '<svg viewBox="0 0 16 16"><path fill="#91B859" d="M1 1h9z"/></svg>'],
      ["ext:t/rerun-plain", '<svg viewBox="0 0 16 16"><path fill="#91B859" d="M2 2h9z"/></svg>'],
    ]);
    setFileIconTheme({
      file: () => null,
      folder: () => null,
      icon: (n) => (n === "rerun-filled" ? "ext:t/rerun" : n === "rerun" ? "ext:t/rerun-plain" : null),
    });
    const { container, unmount } = render(
      <>
        <Icon name="rerun-filled" />
        <Icon name="rerun" />
      </>,
    );
    const [filled, plain] = container.querySelectorAll("svg");
    expect(filled!.innerHTML).toContain("M1 1h9z");
    expect(filled!.innerHTML).toContain("currentColor");
    expect(filled!.innerHTML).not.toMatch(/#91B859/i);
    expect(plain!.innerHTML).toMatch(/#91B859/i);
    unmount();
    setFileIconTheme(null);
    unregister();
    // The built-in ones are white already.
    expect(iconMarkup("stop-filled")).toContain('stroke="white"');
  });

  it("preserves the dedicated read/write palettes in both themes", () => {
    for (const [name, light, dark] of [
      ["show-read-access", "#369650", "#57965C"],
      ["show-write-access", "#DB3B4B", "#DB5C5C"],
    ] as const) {
      const { container, unmount } = render(<Icon name={name} size={16} />);
      const svg = container.querySelector("svg")!;
      expect(svg.getAttribute("width")).toBe("16");
      expect(svg.querySelectorAll("g")).toHaveLength(2);
      expect(svg.innerHTML).toContain(light);
      expect(svg.innerHTML).toContain(dark);
      unmount();
    }
  });

  it("keeps the Skills action monochrome without changing the editor intention bulb", () => {
    const { container } = render(
      <>
        <Icon name="skills" />
        <Icon name="bulb" />
      </>,
    );
    const [skills, intention] = container.querySelectorAll("svg");
    expect(skills!.innerHTML).toContain('stroke="currentColor"');
    expect(skills!.innerHTML).not.toMatch(/#[0-9a-f]{6}/i);
    expect(intention!.innerHTML).toContain("#FFAF0F");
  });

  it("uses a theme-coloured agent resume action without changing the debugger resume icon", () => {
    const { container } = render(
      <>
        <Icon name="agent-resume" />
        <Icon name="resume" />
      </>,
    );
    const [agent, debuggerIcon] = container.querySelectorAll("svg");
    expect(agent!.innerHTML).toContain('stroke="currentColor"');
    expect(agent!.innerHTML).not.toMatch(/#[0-9a-f]{6}/i);
    expect(debuggerIcon!.innerHTML).toContain("#208A3C");
  });

  it("uses the 20px variant for large tool window icons", () => {
    const { container } = render(<Icon name="toolwindow-project" size={20} />);
    expect(container.querySelector("svg")!.getAttribute("viewBox")).toBe("0 0 20 20");
  });

  it("makes element ids unique per instance", () => {
    const { container } = render(
      <>
        <Icon name="sun" />
        <Icon name="sun" />
      </>,
    );
    const ids = [...container.querySelectorAll("[id]")].map((e) => e.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    for (const ref of container.innerHTML.matchAll(/url\(#([^)]+)\)/g)) expect(ids).toContain(ref[1]);
  });

  it("falls back to a letter badge for symbol kinds without a node icon", () => {
    const { container } = render(
      <>
        <SymbolBadge kind="class" />
        <SymbolBadge kind="keyword" />
      </>,
    );
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.textContent).toBe("k");
  });
});

describe("fileIconName", () => {
  it.each([
    ["API.java", "file-java"],
    ["API.class", "class"],
    ["API$Status.class", "class"],
    ["main.py", "file-python"],
    ["requirements.txt", "file-requirements"],
    ["requirements-dev.txt", "file-requirements"],
    ["pyproject.toml", "file-pyproject"],
    ["Pipfile", "file-pipenv"],
    ["notebook.ipynb", "file-jupyter"],
    ["index.js", "file-js"],
    ["index.ejs", "file-js"],
    ["App.jsx", "file-jsx"],
    ["api.ts", "file-ts"],
    ["Index.ets", "file-arkts"],
    ["types.d.ts", "file-ts"],
    ["App.TSX", "file-tsx"],
    // Jinja2 templates: the icon of what they render, HTML when the name doesn't tell.
    ["base.jinja", "file-html"],
    ["page.html.j2", "file-html"],
    ["nginx.conf.j2", "file-config"],
    ["values.yaml.jinja2", "file-yaml"],
    ["page.html.twig", "file-html"],
    ["package.json", "file-npm"],
    ["package-lock.json", "file-lock"],
    ["yarn.lock", "file-lock"],
    ["pnpm-lock.yaml", "file-lock"],
    ["Cargo.toml", "file-cargo"],
    ["Cargo.lock", "file-cargo-lock"],
    ["poetry.lock", "file-lock"],
    ["Gemfile", "file-ruby"],
    ["Gemfile.lock", "file-lock"],
    ["go.mod", "file-gomod"],
    ["go.sum", "file-lock"],
    ["go.work", "file-gowork"],
    ["tsconfig.json", "file-config"],
    ["tsconfig.app.json", "file-config"],
    ["vite.config.ts", "file-config"],
    ["eslint.config.mjs", "file-config"],
    [".prettierrc", "file-config"],
    [".eslintrc.json", "file-config"],
    ["data.json", "file-json"],
    ["README.md", "file-md"],
    ["README", "file-readme"],
    ["LICENSE", "file-license"],
    ["LICENSE-MIT", "file-license"],
    ["license.ts", "file-ts"],
    ["CHANGELOG", "file-text"],
    ["config.yml", "file-yaml"],
    ["config.toml", "file-toml"],
    ["schema.sql", "file-sql"],
    ["schema.graphql", "file-graphql"],
    ["api.proto", "file-proto"],
    ["main.go", "file-go"],
    ["cart_test.go", "file-go-test"],
    // Only what `go test` builds as a test file: case-sensitive, not a file it ignores (`_…`, `.…`).
    ["Cart_TEST.go", "file-go"],
    ["_test.go", "file-go"],
    [".cart_test.go", "file-go"],
    ["test.go", "file-go"],
    ["cart_test.go.tmpl", "file-go"],
    ["page.gotmpl", "file-go"],
    ["page.gohtml", "file-go"],
    ["message.tmpl", "file-go"],
    ["docker-stack.yaml.go.tmpl", "file-go"],
    ["main.c", "file-c"],
    ["util.h", "file-h"],
    ["util.hpp", "file-h"],
    ["main.cpp", "file-cpp"],
    ["main.cc", "file-cpp"],
    ["Program.cs", "file-csharp"],
    ["lib.rs", "file-rust"],
    ["Main.kt", "file-kotlin"],
    ["script.kts", "file-kotlin-script"],
    ["build.gradle", "file-gradle"],
    ["build.gradle.kts", "file-gradle-kts"],
    ["pom.xml", "file-maven"],
    ["App.swift", "file-swift"],
    ["App.entitlements", "file-xml"],
    ["PrivacyInfo.xcprivacy", "file-xml"],
    ["Localizable.xcstrings", "file-json"],
    ["Debug.xcconfig", "file-config"],
    ["Localizable.strings", "file-properties"],
    ["app.rb", "file-ruby"],
    ["init.lua", "file-lua"],
    ["build.zig", "file-zig"],
    ["main.odin", "file-odin"],
    ["main.gleam", "file-gleam"],
    ["main.dart", "file-dart"],
    ["App.vue", "file-vue"],
    ["App.svelte", "file-svelte"],
    ["index.jsp", "file-jsp"],
    ["footer.jspf", "file-jsp"],
    ["card.tag", "file-jsp"],
    ["show.gsp", "file-gsp"],
    ["Index.cshtml", "file-razor"],
    ["Counter.razor", "file-razor"],
    ["orders.ftl", "file-freemarker"],
    ["Model.tt", "file-t4"],
    ["Shared.ttinclude", "file-t4"],
    ["Application.cfc", "file-cfml"],
    ["index.cfm", "file-cfml"],
    ["build.cfs", "file-cfml"],
    ["styles.scss", "file-scss"],
    ["Theme.uss", "file-uss"],
    ["Window.uxml", "file-uxml"],
    ["styles.sass", "file-sass"],
    ["styles.less", "file-less"],
    ["Dockerfile", "file-docker"],
    ["Dockerfile.dev", "file-docker"],
    ["api.Dockerfile", "file-docker"],
    ["docker-compose.yml", "file-docker"],
    ["compose.yaml", "file-docker"],
    [".dockerignore", "file-ignored"],
    ["Dockerfile.dockerignore", "file-ignored"],
    ["Dockerfile.dev.dockerignore", "file-ignored"],
    ["Containerfile.containerignore", "file-ignored"],
    ["dockerignore", "file-text"],
    ["Makefile", "file-makefile"],
    ["rules.mk", "file-makefile"],
    ["CMakeLists.txt", "file-cmake"],
    ["toolchain.cmake", "file-cmake"],
    ["main.tf", "file-terraform"],
    ["network.tfcomponent.hcl", "file-terraform"],
    ["prod.tfdeploy.hcl", "file-terraform"],
    ["web.tftest.hcl", "file-terraform"],
    ["aws.tfmock.hcl", "file-terraform"],
    ["find.tfquery.hcl", "file-terraform"],
    ["config.hcl", "file-hcl"],
    ["Jenkinsfile", "file-jenkins"],
    ["BUILD.bazel", "file-bazel"],
    [".gitignore", "file-ignored"],
    [".editorconfig", "file-config"],
    [".env", "file-dotenv"],
    [".env.example", "file-dotenv"],
    [".envrc", "file-shell"],
    ["run.sh", "file-shell"],
    ["build.ps1", "file-powershell"],
    ["build.bat", "file-windows"],
    ["run.cmd", "file-windows"],
    ["server.log", "file-log"],
    ["paper.tex", "file-latex"],
    ["photo.PNG", "file-image"],
    ["main.sol", "file-code"],
    [".vimrc", "file-text"],
    ["data.xyz", "file-unknown"],
  ])("%s → %s", (file, icon) => {
    expect(fileIconName(file)).toBe(icon);
  });

  it("gives every built-in filename and extension association a specific icon", () => {
    const dir = path.join(process.cwd(), "languages");
    const list = (src: string, key: string) =>
      [...(new RegExp(`^${key}\\s*=\\s*\\[([^\\]]*)\\]`, "m").exec(src)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(
        (m) => m[1]!,
      );
    const generic = new Set(["file-unknown", "file-code", "file-text"]);
    const misses: string[] = [];
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".toml"))) {
      if (file === "plaintext.toml") continue;
      // Framework tables describe associations that require project context.
      const src = fs.readFileSync(path.join(dir, file), "utf8").split(/^\[/m, 1)[0]!;
      const names = [
        ...list(src, "extensions").map((e) => `name.${e}`),
        ...list(src, "filenames").map((n) => n.replace("*", "x")),
      ];
      for (const name of names) if (generic.has(fileIconName(name))) misses.push(`${file}: ${name}`);
    }
    expect(misses).toEqual([]);
  });

  it("never shows two file types with the same glyph", () => {
    const aliases = new Set(["file"]);
    const seen = new Map<string, string>();
    for (const name of ICON_NAMES.filter((n) => n.startsWith("file") && !aliases.has(n))) {
      const markup = iconMarkup(name)!.replace(/\bm\d+-/g, "");
      expect(seen.get(markup), name).toBeUndefined();
      seen.set(markup, name);
    }
  });
});

describe("image icons", () => {
  const png =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

  it("renders a raster data URI as an image of the icon's size", () => {
    const { container } = render(<Icon name={png} size={14} />);
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe(png);
    expect([img.width, img.height]).toEqual([14, 14]);
    expect(container.querySelector("svg")).toBeNull();
  });

  it("falls back to the file icon for other URIs and oversized images", () => {
    for (const name of [
      "https://example.com/avatar.png",
      "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      `data:image/png;base64,${"A".repeat(70 * 1024)}`,
      "data:image/png;base64,not base64!",
    ]) {
      const { container, unmount } = render(<Icon name={name} />);
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("svg")).toBeTruthy();
      unmount();
    }
  });
});

describe("themed folder icons", () => {
  const removers: Array<() => void> = [];
  afterEach(() => {
    removers.splice(0).forEach((remove) => remove());
    setFileIconTheme(null);
  });

  it("asks the theme for the role icon and returns its name match, or null to keep the role icon", () => {
    const folder = vi.fn(
      (name: string, _expanded: boolean, _open?: boolean, _path?: string | null, role?: string | null) =>
        role === "package" && name === "api" ? "folder-github" : null,
    );
    setFileIconTheme({ file: () => null, folder });
    expect(themedFolderIconName("api", true, true, "/p/api", "package")).toBe("folder-github");
    expect(folder).toHaveBeenLastCalledWith("api", true, true, "/p/api", "package");
    expect(themedFolderIconName("api", false, false, "/p/api", "folder-source")).toBeNull();
    expect(themedFolderIconName("other", false, false, "/p/other", "package")).toBeNull();
  });

  it("returns null for a role without an icon theme", () => {
    expect(themedFolderIconName("api", false, false, "/p/api", "package")).toBeNull();
  });

  it("does not ask plugin path icon providers about folders with a role, but still does for plain ones", () => {
    const provide = vi.fn((path: string) => (path === "/p/api" ? "folder-resources" : null));
    removers.push(addPathIconProvider(provide));
    setFileIconTheme({
      file: () => null,
      folder: (_name, _expanded, _open, _path, role) => (role ? "folder-github" : null),
    });
    expect(themedFolderIconName("api", false, false, "/p/api")).toBe("folder-resources");
    expect(provide).toHaveBeenCalledWith("/p/api");
    provide.mockClear();
    expect(themedFolderIconName("api", false, false, "/p/api", "package")).toBe("folder-github");
    expect(provide).not.toHaveBeenCalled();
  });

  it("keeps the role icon for a folder with a role when only a path provider knows it", () => {
    removers.push(addPathIconProvider(() => "folder-resources"));
    expect(themedFolderIconName("api", false, false, "/p/api", "package")).toBeNull();
    setFileIconTheme({ file: () => null, folder: () => null });
    expect(themedFolderIconName("api", false, false, "/p/api", "package")).toBeNull();
    expect(themedFolderIconName("api", false, false, "/p/api")).toBe("folder-resources");
  });
});

describe("logo images", () => {
  const image = (name: string) => `data:image/svg+xml;base64,${btoa(name)}`;
  const sources = (root: HTMLElement) => [...root.querySelectorAll("img")].map((img) => img.getAttribute("src"));

  it("draws an SVG through <img>, never as markup, at the icon's size", () => {
    const light = image("<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>");
    const { container } = render(
      <Icon name={logoIcon({ light, dark: light, fallback: "file" })} size={14} label="Mine" className="own" />,
    );
    expect(container.querySelector("svg")).toBeNull();
    const img = container.querySelector("img")!;
    expect([img.width, img.height, img.alt, img.classList.contains("own")]).toEqual([14, 14, "Mine", true]);
    expect(sources(container)).toEqual([light]);
  });

  it("falls back per image, then to the fallback icon", () => {
    const [light, dark] = [image("light"), image("dark")];
    const { container } = render(<Icon name={logoIcon({ light, dark, fallback: "agent-claude" })} size={14} />);
    expect(sources(container)).toEqual([light, dark]);
    fireEvent.error(container.querySelectorAll("img")[1]!);
    expect(sources(container)).toEqual([light]);
    fireEvent.error(container.querySelector("img")!);
    expect(sources(container)).toEqual([]);
    const fallback = render(<Icon name="agent-claude" size={14} />);
    expect(container.innerHTML).toBe(fallback.container.innerHTML);
  });

  it("falls back through another image", () => {
    const inner = logoIcon({ light: "https://x/a.svg", dark: "https://x/a.svg", fallback: "file", black: true });
    const { container } = render(<Icon name={logoIcon({ light: image("a"), dark: image("a"), fallback: inner })} />);
    fireEvent.error(container.querySelector("img")!);
    expect(sources(container)).toEqual(["https://x/a.svg"]);
    expect(container.querySelector("img")!.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iconMarkup(inner)).toContain("<svg");
  });
});
