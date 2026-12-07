import { afterEach, describe, expect, it } from "vitest";
import { folderKind, outputFolderKind } from "./folderKind";
import { validateProjectStructure, type RootFolder } from "@/platform/languageSettings";
import { directoryIconName } from "@/ui/folderPresentation";
import { setFileIconTheme, type IconName } from "@/ui/icons";
import { iconResolver } from "@/features/plugins/iconThemeResolver";
const build = {
  modules: new Map([
    ["", "maven"],
    ["app", "gradle"],
  ] as const),
  spring: false,
};
const roots: RootFolder[] = [
  { path: "src/main/java", kind: "source", detectedFrom: "pom.xml" },
  { path: "src/test/java", kind: "test", detectedFrom: "pom.xml" },
  { path: "src/main/resources", kind: "resources", detectedFrom: "pom.xml" },
  { path: "src/test/resources", kind: "testResources", detectedFrom: "pom.xml" },
];
const kind = (rel: string, excluded = false, rs = roots) =>
  folderKind({ path: `/p/${rel}`, excluded }, rs, "/p", build);
describe("JVM folder presentation", () => {
  it.each([
    ["src/main/java", "source"],
    ["src/test/java", "test"],
    ["src/main/resources", "resources"],
    ["src/test/resources", "testResources"],
    ["src/main/java/com/example", "package"],
    ["src/test/java/com", "package"],
    ["src/main/resources/templates", "plain"],
    ["plain", "plain"],
  ])("%s: %s", (path, expected) => expect(kind(path)).toBe(expected));
  it.each([
    ["target/generated-sources", "generatedSource"],
    ["target/generated-test-sources", "generatedTest"],
    ["app/build/generated", "generatedSource"],
    ["app/build/classes/kotlin", "compiled"],
    ["target/classes", "compiled"],
    ["target/site/apidocs", "javadoc"],
    ["app/build/docs/javadoc", "javadoc"],
  ])("%s: %s", (path, expected) => {
    expect(kind(path)).toBe(expected);
    expect(kind(path, true)).toBe("excluded");
    expect(outputFolderKind(path, new Map())).toBeNull();
  });
  it("shows packages below source sets a Gradle sync or an Eclipse .classpath reported", () => {
    const noModules = { modules: new Map(), spring: false };
    for (const detectedFrom of ["Gradle", "lib/Gradle", "lib/.classpath"]) {
      const rs: RootFolder[] = [{ path: "lib/src", kind: "source", detectedFrom }];
      expect(folderKind({ path: "/p/lib/src/com/example", excluded: false }, rs, "/p", noModules)).toBe("package");
    }
  });
  it("shows packages below custom marked JVM source roots", () => {
    expect(kind("custom/com/example", false, [{ path: "custom", kind: "source", detectedFrom: null }])).toBe("package");
  });
  it("keeps marks and generated source roots ahead of output and exclusion", () => {
    expect(
      kind("target/generated-sources", true, [
        { path: "target/generated-sources", kind: "source", detectedFrom: "pom.xml" },
      ]),
    ).toBe("source");
    expect(kind("target/classes", false, [{ path: "target/classes", kind: "test", detectedFrom: null }])).toBe("test");
    expect(
      kind("src/main/java/com", false, [...roots, { path: "src/main/java/com", kind: "excluded", detectedFrom: null }]),
    ).toBe("excluded");
  });
  it.each(["generated-sources", "src/main/java/classes", "other/build/generated", "build/generated"])(
    "does not guess output roles for %s",
    (path) => expect(outputFolderKind(path, build.modules)).toBeNull(),
  );
  it("isolates output folder detection for attached workspace members from the primary relative key space", () => {
    const emptyStructure = validateProjectStructure(undefined);
    const attached = [
      { root: "/other", structure: emptyStructure, detected: [] },
      { root: "/web", structure: emptyStructure, detected: [] },
    ];
    expect(
      directoryIconName({
        path: "/other/target/generated-sources/gen",
        root: "/p",
        roots: [],
        attached,
        build: {
          modules: new Map([
            ["", "gradle"],
            ["/other", "maven"],
          ]),
          spring: false,
        },
      }),
    ).toBe("folder-generated-source");
    expect(
      directoryIconName({
        path: "/web/target/classes",
        root: "/p",
        roots: [],
        attached,
        build: {
          modules: new Map([
            ["", "maven"],
            ["/other", "maven"],
          ]),
          spring: false,
        },
      }),
    ).toBe("folder");
  });
});

describe("icon theme names for folders with a role", () => {
  const themed = (icon: string) => `ext:t/${icon}`;
  const NAMES = {
    java: "folder-java",
    example: "folder-example",
    build: "folder-build",
    app: "folder-app",
    p: "folder-project",
    docs: "folder-docs",
  };
  const useTheme = (
    roleFolderNames?: string[],
    folderNames: Record<string, string> = NAMES,
    overrides: Record<string, string> = {},
  ) =>
    setFileIconTheme(
      iconResolver(
        { file: "file", folder: "folder", fileExtensions: {}, fileNames: {}, folderNames, roleFolderNames, overrides },
        themed,
        () => true,
      ),
    );
  const icon = (path: string, excluded = false) =>
    directoryIconName({ path: `/p/${path}`, root: "/p", roots, build, excluded });
  const ROLE_FOLDERS: Array<[string, string, boolean, IconName, string]> = [
    ["JVM package", "src/main/java/com/example", false, "package", "folder-example"],
    ["source root", "src/main/java", false, "folder-source", "folder-java"],
    ["excluded folder", "build", true, "folder-excluded", "folder-build"],
    ["Gradle module", "app", false, "gradle-module", "folder-app"],
  ];
  afterEach(() => setFileIconTheme(null));

  it.each(ROLE_FOLDERS)("%s: the themed name when its role is listed", (_label, path, excluded, role, named) => {
    useTheme([role]);
    expect(icon(path, excluded)).toBe(themed(named));
  });

  it.each(ROLE_FOLDERS)("%s: the role icon when its role is not listed", (_label, path, excluded, role) => {
    useTheme(["folder-library"]);
    expect(icon(path, excluded)).toBe(role);
    useTheme([]);
    expect(icon(path, excluded)).toBe(role);
    useTheme(undefined);
    expect(icon(path, excluded)).toBe(role);
  });

  it.each(ROLE_FOLDERS)(
    "%s: the theme's folder when the name is unknown and the theme has no icon for the role",
    (_label, path, excluded, role) => {
      useTheme([role], { docs: "folder-docs" });
      expect(icon(path, excluded)).toBe(themed("folder"));
    },
  );

  it.each(ROLE_FOLDERS)(
    "%s: the role icon when the name is unknown and the theme overrides the role",
    (_label, path, excluded, role) => {
      useTheme([role], { docs: "folder-docs" }, { [role]: "custom-role" });
      expect(icon(path, excluded)).toBe(role);
    },
  );

  it("shows the theme's folder for a module the theme lists but does not name, unless it overrides the role", () => {
    const modules = new Map([["lib", "gradle"]] as const);
    const moduleIcon = () =>
      directoryIconName({ path: "/p/lib", root: "/p", roots: [], build: { modules, spring: false } });
    useTheme(["gradle-module"]);
    expect(moduleIcon()).toBe(themed("folder"));
    useTheme(["gradle-module"], NAMES, { "gradle-module": "custom-role" });
    expect(moduleIcon()).toBe("gradle-module");
  });

  it("names a build root with its project icon only when the theme lists it", () => {
    useTheme(["maven-project"]);
    expect(directoryIconName({ path: "/p", root: "/p", roots, build })).toBe(themed("folder-project"));
    useTheme(["gradle-module"]);
    expect(directoryIconName({ path: "/p", root: "/p", roots, build })).toBe("maven-project");
  });

  it("names plain folders whether or not roles are listed", () => {
    useTheme(["package"]);
    expect(icon("docs")).toBe(themed("folder-docs"));
    useTheme(undefined);
    expect(icon("docs")).toBe(themed("folder-docs"));
    expect(icon("other")).toBe(themed("folder"));
  });

  it("falls back to the built-in role icons without an icon theme", () => {
    expect(icon("src/main/java/com/example")).toBe("package");
    expect(icon("docs")).toBe("folder");
  });
});
