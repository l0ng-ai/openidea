import { afterEach, describe, expect, it } from "vitest";
import { presentationBadge, presentationIcon } from "./filePresentation";
import { iconMarkup, registerExternalIcons, setFileIconTheme } from "./icons";
import type { RootFolder } from "@/platform/languageSettings";
import type { JvmPresentation } from "@/platform/ipc";

const roots: RootFolder[] = [
  { path: "src/main/java", kind: "source", detectedFrom: "pom.xml" },
  { path: "src/test/java", kind: "test", detectedFrom: "pom.xml" },
  { path: "src/main/resources", kind: "resources", detectedFrom: "pom.xml" },
  { path: "src/test/resources", kind: "testResources", detectedFrom: "pom.xml" },
];
const type = (kind: JvmPresentation["kind"]): JvmPresentation => ({
  kind,
  springBoot: false,
  runnable: false,
  deprecated: false,
});
const icon = (path: string, info: JvmPresentation | null = null, spring = false) =>
  presentationIcon(`/p/${path}`, info, roots, "/p", spring);

describe("JVM file presentation", () => {
  it("keeps a Java exception icon in test sources", () => {
    expect(icon("src/test/java/Fixture.java", type("exception"))).toBe("exception");
  });
  it.each([
    ["class", "class"],
    ["abstractClass", "class-abstract"],
    ["interface", "interface"],
    ["enum", "enum"],
    ["record", "record"],
    ["annotation", "annotation"],
    ["exception", "exception"],
    ["object", "kotlin-object"],
  ] as const)("maps %s to %s", (kind, expected) => expect(icon("Foo.java", type(kind))).toBe(expected));
  it.each([
    ["class", "kotlin-class"],
    ["abstractClass", "kotlin-class-abstract"],
    ["interface", "kotlin-interface"],
    ["enum", "kotlin-enum"],
    ["annotation", "kotlin-annotation"],
    ["exception", "kotlin-class"],
    ["object", "kotlin-object"],
  ] as const)("maps %s in a Kotlin file to %s", (kind, expected) => expect(icon("Foo.kt", type(kind))).toBe(expected));
  it.each(["LIMIT.java", "AUDIT.java", "Contest.java"])("keeps the type icon of %s", (path) =>
    expect(icon(path, type("class"))).toBe("class"),
  );
  it.each(["FooTest.java", "FooTests.java", "FooIT.java", "FooTest.kt", "src/test/java/Anything.java"])(
    "marks test classes: %s",
    (path) => expect(icon(path, type("class"))).toBe("jvm-test"),
  );
  it("keeps files without declarations as file types and compiled classes as classes", () => {
    expect(icon("Foo.java", type(null))).toBe("file-java");
    expect(icon("FooTest.java", type(null))).toBe("file-java");
    expect(icon("Foo.kt")).toBe("file-kotlin");
    // A compiled class without a known declaration still shows as a class (#10577).
    expect(icon("Foo.class")).toBe("class");
    expect(icon("Contest.java", type("class"))).toBe("class");
  });
  it.each([
    ["application.yml", "spring-config-yaml"],
    ["application-dev.yaml", "spring-config-yaml"],
    ["bootstrap.properties", "spring-config-properties"],
    ["application-local.properties", "spring-config-properties"],
    ["bootstrap-local.yml", "spring-config-yaml"],
  ])("requires Spring or a resource root: %s", (name, expected) => {
    expect(icon(`src/main/resources/${name}`)).toBe(expected);
    expect(icon(`src/test/resources/${name}`)).toBe(expected);
    expect(icon(name, null, true)).toBe(expected);
    expect(icon(name)).not.toMatch(/^spring-config/);
  });
  describe("with an icon theme", () => {
    const svg = (d: string) => `<svg viewBox="0 0 16 16"><path d="${d}"/></svg>`;
    const boot = iconMarkup("spring-config")!;
    const withTheme = (overrides: Record<string, string>, run: () => void) => {
      const unregister = registerExternalIcons([
        ["ext:t/general", svg("M1 1h9z")],
        ["ext:t/yaml", svg("M2 2h9z")],
      ]);
      setFileIconTheme({ file: () => null, folder: () => null, icon: (name) => overrides[name] ?? null });
      try {
        run();
      } finally {
        setFileIconTheme(null);
        unregister();
      }
    };
    const markup = (path: string) => iconMarkup(presentationIcon(`/p/${path}`, null, roots, "/p", false))!;
    const strip = (html: string) => html.replace(/\bm\d+-/g, "").replace(/ data-icon="[^"]*"/, "");
    const yml = "src/main/resources/application.yml";
    const props = "src/main/resources/application.properties";

    it("renders both Spring config files like the Spring icon by default", () => {
      expect(strip(markup(yml))).toBe(strip(boot));
      expect(strip(markup(props))).toBe(strip(boot));
    });
    it("applies a spring-config override to both", () => {
      withTheme({ "spring-config": "ext:t/general" }, () => {
        expect(markup(yml)).toContain("M1 1h9z");
        expect(markup(props)).toContain("M1 1h9z");
      });
    });
    it("lets spring-config-yaml override YAML only", () => {
      withTheme({ "spring-config-yaml": "ext:t/yaml" }, () => {
        expect(markup(yml)).toContain("M2 2h9z");
        expect(strip(markup(props))).toBe(strip(boot));
      });
    });
    it("prefers the specific override over spring-config", () => {
      withTheme({ "spring-config": "ext:t/general", "spring-config-yaml": "ext:t/yaml" }, () => {
        expect(markup(yml)).toContain("M2 2h9z");
        expect(markup(props)).toContain("M1 1h9z");
      });
    });
    it("leaves YAML outside Spring projects alone", () => {
      withTheme({ "spring-config": "ext:t/general", "spring-config-yaml": "ext:t/yaml" }, () => {
        expect(icon("config/app.yaml")).not.toMatch(/^spring-config/);
        expect(icon("src/main/resources/other.yml")).not.toMatch(/^spring-config/);
        for (const path of ["config/application.yaml", "src/main/resources/other.yml"])
          expect(markup(path)).not.toMatch(/M[12] [12]h9z/);
      });
    });
  });
  it("uses the entire Boot icon on application classes", () => {
    expect(icon("App.java", { ...type("class"), springBoot: true, runnable: true })).toBe("spring-boot");
  });
});

describe("file icons for code", () => {
  const theme = (fileIconsForCode: boolean | undefined) =>
    setFileIconTheme({
      file: (name) => (name.endsWith(".kt") ? "ext:t/kotlin" : name.endsWith(".java") ? "ext:t/java" : null),
      folder: () => null,
      fileIconsForCode,
    });
  const badge = (path: string, info: JvmPresentation | null) => presentationBadge(`/p/${path}`, info, roots, "/p");
  const boot = { ...type("class"), springBoot: true };
  const cases = [
    ["Foo.kt", type("class"), "kotlin-class", "ext:t/kotlin"],
    ["Api.java", type("interface"), "interface", "ext:t/java"],
    ["FooTest.java", type("class"), "jvm-test", "ext:t/java"],
    ["App.java", boot, "spring-boot", "ext:t/java"],
    ["Mode.kt", type("enum"), "kotlin-enum", "ext:t/kotlin"],
    ["Registry.kt", type("object"), "kotlin-object", "ext:t/kotlin"],
  ] as const;
  afterEach(() => setFileIconTheme(null));

  it.each(cases)("with the option on, %s shows the theme's file icon and a %s badge", (path, info, code, themed) => {
    theme(true);
    expect(icon(path, info)).toBe(themed);
    expect(badge(path, info)).toBe(code);
  });
  it.each(cases)("with the option off or unset, %s keeps its code icon", (path, info, code) => {
    theme(false);
    expect(icon(path, info)).toBe(code);
    expect(badge(path, info)).toBeNull();
    theme(undefined);
    expect(icon(path, info)).toBe(code);
  });
  it.each(cases)("without an icon theme, %s keeps its code icon", (path, info, code) => {
    expect(icon(path, info)).toBe(code);
    expect(badge(path, info)).toBeNull();
  });
  it("has no badge for files without a declaration or before the presentation loads", () => {
    theme(true);
    expect(icon("Foo.kt")).toBe("ext:t/kotlin");
    expect(badge("Foo.kt", null)).toBeNull();
    expect(badge("Foo.kt", type(null))).toBeNull();
  });
  it("leaves Spring configuration files alone", () => {
    theme(true);
    expect(icon("src/main/resources/application.yml")).toBe("spring-config-yaml");
  });
});
