import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_FILE_COLORS,
  fileColorCss,
  fileColorOf,
  ownFileColor,
  validateFileColors,
  withOwnFileColor,
} from "./fileColors";
import { validateProjectStructure } from "./languageSettings";
import { useProject } from "./project";
import { projectModules, useProjectRoots } from "./projectRoots";
import { filePatternRegExp, inScope, parseScope, scopeError, type ScopeContext } from "./scopes";

const ctx = (scopes: ScopeContext["scopes"] = [], extra: Partial<ScopeContext> = {}): ScopeContext => ({
  roots: [
    { path: "src/test", kind: "test" },
    { path: "build", kind: "excluded" },
  ] as never,
  modules: [
    { name: "p", path: "" },
    { name: "web", path: "web" },
  ],
  scopes,
  ...extra,
});

beforeEach(() => {
  useProject.setState({ project: { name: "p", root: "/p", trusted: true, settings: {} } as never });
});

describe("file patterns", () => {
  const m = (pattern: string, path: string) => filePatternRegExp(pattern).test(path);

  it("reads * within a name, ** and a trailing * as one name, // as any folders", () => {
    expect(m("src/*", "src/a.ts")).toBe(true);
    expect(m("src/*", "src/a/b.ts")).toBe(false);
    // A `*` followed by more of the name matches across folders.
    expect(m("src/*.ts", "src/a/b.ts")).toBe(true);
    expect(m("src/**.ts", "src/a/b.ts")).toBe(false);
    expect(m("src//*", "src/a/b/c.ts")).toBe(true);
    expect(m("src//*", "lib/a.ts")).toBe(false);
    expect(m("*.md", "README.md")).toBe(true);
    expect(m("*.md", "README.mdx")).toBe(false);
    // Folders end in `/`.
    expect(m("src//*", "src/a/")).toBe(true);
    // A trailing `/` means everything below it, as in the backend scope
    // pattern (`file:src/`), not a file or folder named `src` alone.
    expect(m("src/", "src/deep/a.rs")).toBe(true);
    expect(m("src/", "src/")).toBe(true);
    expect(m("src/", "src")).toBe(false);
    expect(m("src/", "srcx/a.rs")).toBe(false);
  });
});

describe("scope expressions", () => {
  it("combines file patterns with !, && and || in precedence order", () => {
    const scope = { name: "TS", pattern: "file:src//*.ts && !file:*.test.ts || file:README.md" };
    const c = ctx([scope]);
    expect(inScope("TS", "/p/src/a/b.ts", c)).toBe(true);
    expect(inScope("TS", "/p/src/a/b.test.ts", c)).toBe(false);
    expect(inScope("TS", "/p/README.md", c)).toBe(true);
    expect(inScope("TS", "/elsewhere/src/a.ts", c)).toBe(false);
  });

  it("limits a pattern to a module", () => {
    const c = ctx([{ name: "Web", pattern: "file[web]:*.ts" }]);
    expect(inScope("Web", "/p/web/app.ts", c)).toBe(true);
    expect(inScope("Web", "/p/src/app.ts", c)).toBe(false);
  });

  it("matches absolute module paths on POSIX and Windows drives", () => {
    useProject.setState({
      project: {
        name: "ws",
        root: "/ws",
        trusted: true,
        settings: {},
        workspace: { version: 1, name: "ws", projects: ["/ws/app", "/ws/svc"] },
      } as never,
    });
    const posix = ctx([{ name: "Svc", pattern: "file[svc]:*.java" }], {
      modules: [
        { name: "app", path: "/ws/app" },
        { name: "svc", path: "/ws/svc" },
      ],
    });
    expect(inScope("Svc", "/ws/svc/src/App.java", posix)).toBe(true);
    expect(inScope("Svc", "/ws/app/src/App.java", posix)).toBe(false);

    useProject.setState({
      project: {
        name: "ws",
        root: "C:/ws",
        trusted: true,
        settings: {},
        workspace: { version: 1, name: "ws", projects: ["C:/ws/app", "C:/ws/svc"] },
      } as never,
    });
    const win = ctx([{ name: "Svc", pattern: "file[svc]:*.java" }], {
      modules: [
        { name: "app", path: "C:/ws/app" },
        { name: "svc", path: "C:/ws/svc" },
      ],
    });
    expect(inScope("Svc", "C:/ws/svc/src/App.java", win)).toBe(true);
    expect(inScope("Svc", "C:/ws/app/src/App.java", win)).toBe(false);
  });

  it("keeps subproject and root module scopes matching when synced from a subproject folder", () => {
    // Opened at `/checkout/composite/app` while Gradle reports ancestor `composite` as plain `Gradle`,
    // in-project `app` as `Gradle`, child `app:lib` as `lib/Gradle`, and sibling included build `svc`.
    useProject.setState({
      project: { name: "app", root: "/checkout/composite/app", trusted: true, settings: {} } as never,
    });
    const modules = projectModules(
      [
        { path: "checkout/composite/src/main/java", kind: "source", detectedFrom: "Gradle" },
        { path: "src/main/java", kind: "source", detectedFrom: "Gradle" },
        { path: "lib/src/main/java", kind: "source", detectedFrom: "lib/Gradle" },
        { path: "checkout/svc/src/main/java", kind: "source", detectedFrom: "/checkout/svc/Gradle" },
      ],
      "app",
    );
    expect(modules).toEqual([
      { path: "", name: "app" },
      { path: "/checkout/svc", name: "svc" },
      { path: "lib", name: "lib" },
    ]);
    const c = ctx(
      [
        { name: "App", pattern: "file[app]:*.java" },
        { name: "Lib", pattern: "file[lib]:*.java" },
      ],
      { modules },
    );
    expect(inScope("Lib", "/checkout/composite/app/lib/src/main/java/A.java", c)).toBe(true);
    expect(inScope("App", "/checkout/composite/app/src/main/java/B.java", c)).toBe(true);
    expect(inScope("Lib", "/checkout/composite/app/src/main/java/B.java", c)).toBe(false);
    expect(inScope("App", "/checkout/composite/app/lib/src/main/java/A.java", c)).toBe(false);
  });

  it("reports where a pattern goes wrong", () => {
    const error = (pattern: string) => scopeError({ name: "S", pattern }, []);
    expect(error("file:a && (file:b")).toEqual({ message: "')' expected", at: 17 });
    expect(error("src/*")).toEqual({ message: "'file:' expected", at: 0 });
    expect(error("file:")).toEqual({ message: "Pattern expected", at: 5 });
    expect(error("file:a)")).toEqual({ message: "Unexpected text", at: 6 });
    expect(error("src:")).toEqual({ message: "Pattern expected", at: 4 });
    expect(error("src:com/acme//*")).toEqual({ message: "Unexpected text", at: 7 });
    expect(error("src[web:a")).toEqual({ message: "']' expected", at: 3 });
    expect(error("file:a || $ ")).toEqual({ message: "Scope name expected", at: 11 });
    expect(() => parseScope("(file:a || file:b) && !file:c")).not.toThrow();
  });

  describe("package patterns", () => {
    const roots = [
      { path: "", kind: "source" },
      { path: "src/main/java", kind: "source" },
      { path: "src/main/resources", kind: "resource" },
      { path: "src/test/java", kind: "test" },
      { path: "web/src", kind: "source" },
      { path: "build", kind: "excluded" },
    ] as never;
    const has = (pattern: string, path: string, dir = false, r = roots) =>
      inScope("S", `/p/${path}`, ctx([{ name: "S", pattern }], { roots: r }), dir);

    it("match the package and name of a file in a source root", () => {
      expect(has("src:com.acme.*", "src/main/java/com/acme/App.java")).toBe(true);
      expect(has("src:com.acme.*", "src/main/java/com/acme/api/Client.java")).toBe(false);
      expect(has("src:com.acme..*", "src/main/java/com/acme/App.java")).toBe(true);
      expect(has("src:com.acme..*", "src/main/java/com/acme/api/v1/Client.java")).toBe(true);
      expect(has("src:com.acme..*", "src/main/java/com/acmex/App.java")).toBe(false);
      expect(has("src:com.acme..*", "src/main/java/comXacme/App.java")).toBe(false);
      expect(has("src:com.acme.App", "src/main/java/com/acme/App.java")).toBe(true);
      expect(has("src:*..*Service", "src/main/java/com/acme/api/UserService.java")).toBe(true);
      expect(has("src:com.acme..*", "src/main/resources/com/acme/messages.properties")).toBe(true);
      expect(has("src:App", "src/main/java/App.java")).toBe(true);
    });

    it("tell source from test roots", () => {
      expect(has("src:com.acme..*", "src/test/java/com/acme/AppTest.java")).toBe(false);
      expect(has("test:com.acme..*", "src/test/java/com/acme/AppTest.java")).toBe(true);
      expect(has("test:com.acme..*", "src/main/java/com/acme/App.java")).toBe(false);
    });

    it("skip excluded folders and files outside the roots", () => {
      expect(has("src:com..*", "build/com/acme/App.java")).toBe(false);
      expect(has("src:com..*", "com/acme/App.java")).toBe(true);
      const nested = [{ path: "src/main/java", kind: "source" }] as never;
      expect(has("src:com..*", "com/acme/App.java", false, nested)).toBe(false);
      expect(has("!src:com..*", "com/acme/App.java", false, nested)).toBe(true);
    });

    it("match the folders of the packages", () => {
      expect(has("src:com.acme..*", "src/main/java/com/acme", true)).toBe(true);
      expect(has("src:com.acme..*", "src/main/java/com/acme/api", true)).toBe(true);
      expect(has("src:com.acme..*", "src/main/java/com", true)).toBe(false);
      expect(has("src:com.acme..*", "src/main/java", true)).toBe(false);
    });

    it("take off only the last extension, as IDEA does", () => {
      expect(has("src:api.*", "web/src/api/user.service.ts")).toBe(false);
      expect(has("src:api.user.service", "web/src/api/user.service.ts")).toBe(true);
      expect(has("src:api..*", "web/src/api/user.service.ts")).toBe(true);
    });

    it("match in a linked build, a workspace's project and an attached project", () => {
      const scopes = [
        { name: "Src", pattern: "src:com.acme..*" },
        { name: "Test", pattern: "test:com.acme..*" },
      ];
      const linked = ctx(scopes, {
        roots: [{ path: "sdk/src/main/java", kind: "source", detectedFrom: "/sdk/pom.xml" }] as never,
        modules: [{ name: "sdk", path: "/sdk" }],
      });
      expect(inScope("Src", "/sdk/src/main/java/com/acme/A.java", linked)).toBe(true);
      expect(inScope("Src", "/other/src/main/java/com/acme/A.java", linked)).toBe(false);

      useProject.setState({
        project: {
          name: "ws",
          root: "/ws",
          trusted: true,
          workspace: { version: 1, name: "ws", projects: ["/ws/app", "/lib"] },
        } as never,
      });
      useProjectRoots.setState({
        root: "/ws",
        attached: [
          {
            root: "/lib",
            structure: validateProjectStructure({}),
            detected: [{ path: "java", kind: "test" }] as never,
          },
        ],
      });
      const workspace = ctx(scopes, { roots: [{ path: "app/src", kind: "source" }] as never });
      expect(inScope("Src", "/ws/app/src/com/acme/A.java", workspace)).toBe(true);
      expect(inScope("Test", "/lib/java/com/acme/A.java", workspace)).toBe(true);
      expect(inScope("Src", "/lib/java/com/acme/A.java", workspace)).toBe(false);
      useProjectRoots.setState({ root: null, attached: [] });
    });

    it("can be limited to a module and combined with file patterns", () => {
      expect(has("src[web]:api..*", "web/src/api/client.ts")).toBe(true);
      expect(has("src[p]:api..*", "web/src/api/client.ts")).toBe(false);
      expect(has("src:com.acme..* && !file:*Impl.java", "src/main/java/com/acme/AppImpl.java")).toBe(false);
    });
  });

  describe("references to other scopes", () => {
    const scopes = [
      { name: "API", pattern: "file:src/api//*" },
      { name: "My Docs", pattern: "file:*.md" },
      { name: "Both", pattern: "$API||$My Docs && !$Tests" },
      { name: "Not API", pattern: "$Project Files && !$API" },
      { name: "Loop", pattern: "file:a || $Loop 2" },
      { name: "Loop 2", pattern: "$Loop" },
      { name: "Uses Loop", pattern: "$Loop" },
      { name: "Gone", pattern: "$Removed || file:a" },
      { name: "Bare", pattern: "*.md" },
      { name: "Uses Bare", pattern: "!$Bare" },
      { name: "Outside", pattern: "$Non-Project Files && !$Docs" },
      { name: "Docs", pattern: "file:*.md" },
      { name: "Not docs", pattern: "!file:*.md" },
      { name: "Not tests", pattern: "!$Tests" },
    ];
    const c = ctx(scopes);

    it("match what the scope of that name does", () => {
      expect(inScope("Both", "/p/src/api/a.ts", c)).toBe(true);
      expect(inScope("Both", "/p/README.md", c)).toBe(true);
      expect(inScope("Both", "/p/src/test/README.md", c)).toBe(false);
      expect(inScope("Both", "/p/src/a.ts", c)).toBe(false);
      expect(inScope("Not API", "/p/src/a.ts", c)).toBe(true);
      expect(inScope("Not API", "/p/src/api/a.ts", c)).toBe(false);
      expect(inScope("Not API", "/p/build/a.ts", c)).toBe(false);
    });

    it("match outside the project folder too", () => {
      expect(inScope("Outside", "/lib/a.ts", c)).toBe(true);
      expect(inScope("Outside", "/p/src/a.ts", c)).toBe(false);
      // A negated term alone stays within the project.
      expect(inScope("Not tests", "/lib/a.ts", c)).toBe(false);
      expect(inScope("Not tests", "/p/src/a.ts", c)).toBe(true);
      expect(inScope("Not docs", "/lib/a.ts", c)).toBe(false);
      expect(inScope("Not docs", "/p/src/a.ts", c)).toBe(true);
    });

    it("end at a loop or a missing scope", () => {
      expect(inScope("Loop", "/p/a", c)).toBe(true);
      expect(inScope("Loop 2", "/p/a", c)).toBe(true);
      expect(inScope("Loop", "/p/b", c)).toBe(false);
      expect(inScope("Gone", "/p/a", c)).toBe(true);
      expect(inScope("Gone", "/p/b", c)).toBe(false);
    });

    it("are reported when they lead nowhere or back", () => {
      const errorOf = (name: string) =>
        scopeError(
          scopes.find((s) => s.name === name)!,
          scopes,
        );
      expect(errorOf("Both")).toBeNull();
      expect(errorOf("Not API")).toBeNull();
      expect(errorOf("Loop")).toEqual({ message: "The scope refers to itself", at: 10 });
      expect(errorOf("Loop 2")).toEqual({ message: "The scope refers to itself", at: 0 });
      expect(errorOf("Uses Loop")).toBeNull();
      expect(errorOf("Uses Bare")).toEqual({ message: "The scope has no valid pattern", at: 1 });
      expect(errorOf("Gone")).toEqual({ message: "Unknown scope", at: 0 });
    });
  });

  it("knows the built-in scopes", () => {
    const c = ctx([], { ownFolders: ["/scratches"] });
    expect(inScope("Tests", "/p/src/test/A.java", c)).toBe(true);
    expect(inScope("Production", "/p/src/main/A.java", c)).toBe(true);
    expect(inScope("Project Files", "/p/build/out.class", c)).toBe(false);
    expect(inScope("Non-Project Files", "/lib/rt.jar", c)).toBe(true);
    expect(inScope("Non-Project Files", "/scratches/a.sql", c)).toBe(false);
    expect(inScope("Non-Project Files", "/p/a.ts", c)).toBe(false);
    // An archive in the project is a project file; its entries are not.
    expect(inScope("Non-Project Files", "/p/charts/app.tgz", c)).toBe(false);
    expect(inScope("Non-Project Files", "/p/charts/app.tgz!/app/values.yaml", c)).toBe(true);
    expect(inScope("Project Files", "/p/charts/app.tgz!/app/values.yaml", c)).toBe(false);
    expect(inScope("Non-Project Files", "/p/odd!/a.ts", c)).toBe(false);
  });

  it("counts a linked build's module outside the project folder as project files", () => {
    const c = ctx([], {
      roots: [
        { path: "sdk/src/main/java", kind: "source", detectedFrom: "/sdk/pom.xml" },
        { path: "sdk/src/test/java", kind: "test", detectedFrom: "/sdk/pom.xml" },
        { path: "sdk/target", kind: "excluded", detectedFrom: "/sdk/pom.xml" },
      ] as never,
      modules: [
        { name: "p", path: "" },
        { name: "sdk", path: "/sdk" },
      ],
    });
    expect(inScope("Non-Project Files", "/sdk/pom.xml", c)).toBe(false);
    expect(inScope("Project Files", "/sdk/pom.xml", c)).toBe(true);
    expect(inScope("Production", "/sdk/src/main/java/A.java", c)).toBe(true);
    expect(inScope("Tests", "/sdk/src/test/java/ATest.java", c)).toBe(true);
    expect(inScope("Project Files", "/sdk/target/A.class", c)).toBe(false);
    expect(inScope("Non-Project Files", "/sdkx/a.ts", c)).toBe(true);
  });
});

describe("file colors", () => {
  it("colours tests green and non-project files yellow by default; the first matching scope wins", () => {
    const c = ctx([{ name: "Docs", pattern: "file:*.md" }]);
    expect(fileColorOf("/p/src/test/A.java", DEFAULT_FILE_COLORS, c)).toBe("var(--file-color-green)");
    expect(fileColorOf("/lib/A.java", DEFAULT_FILE_COLORS, c)).toBe("var(--file-color-yellow)");
    expect(fileColorOf("/p/src/A.java", DEFAULT_FILE_COLORS, c)).toBeUndefined();
    const s = validateFileColors({
      colors: [
        { scope: "Docs", color: "#112233" },
        { scope: "Project Files", color: "Blue" },
      ],
    });
    expect(fileColorOf("/p/a.md", s, c)).toBe("#112233");
    expect(fileColorOf("/p/a.ts", s, c)).toBe("var(--file-color-blue)");
    expect(fileColorOf("/p/a.ts", { ...s, enabled: false }, c)).toBeUndefined();
  });

  it("ignores colours it can't draw", () => {
    expect(fileColorCss("red; background: url(x)")).toBeUndefined();
    expect(fileColorCss("Gray")).toBe("var(--file-color-gray)");
  });
});

describe("a file or folder's own colour", () => {
  it("adds a scope of the path ahead of the other colours, and removes both again", () => {
    const set = withOwnFileColor({}, "src/api", true, "rose")!;
    expect(set.scopes).toEqual([{ name: "src/api", pattern: "file:src/api//*" }]);
    expect(set.fileColors.colors[0]).toEqual({ scope: "src/api", color: "rose" });
    expect(set.fileColors.colors.slice(1)).toEqual(DEFAULT_FILE_COLORS.colors);
    expect(ownFileColor("src/api", true, set)).toBe("rose");
    const c = ctx(set.scopes);
    // Everything in the folder, including its tests, takes the folder's colour.
    expect(fileColorOf("/p/src/api/x_test.go", set.fileColors, c)).toBe("var(--file-color-rose)");
    expect(fileColorOf("/p/src/api", set.fileColors, c, true)).toBe("var(--file-color-rose)");
    expect(fileColorOf("/p/src/apix/a.go", set.fileColors, c)).toBeUndefined();

    const recolored = withOwnFileColor(set, "src/api", true, "blue")!;
    expect(recolored.fileColors.colors.filter((x) => x.scope === "src/api")).toHaveLength(1);
    const cleared = withOwnFileColor(set, "src/api", true, null)!;
    expect(cleared.scopes).toEqual([]);
    expect(cleared.fileColors.colors).toEqual(DEFAULT_FILE_COLORS.colors);
  });

  it("is not offered for paths a pattern can't name", () => {
    expect(withOwnFileColor({}, "my docs", true, "blue")).toBeNull();
    expect(withOwnFileColor({}, "", true, "blue")).toBeNull();
  });
});
