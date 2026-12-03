import { afterEach, describe, expect, it } from "vitest";
import { presentationBadge, presentationIcon } from "./filePresentation";
import { setFileIconTheme } from "./icons";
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
  it.each(["LIMIT.java", "AUDIT.java", "Contest.java"])("keeps the type icon of %s", (path) =>
    expect(icon(path, type("class"))).toBe("class"),
  );
  it.each(["FooTest.java", "FooTests.java", "FooIT.java", "FooTest.kt", "src/test/java/Anything.java"])(
    "marks test classes: %s",
    (path) => expect(icon(path, type("class"))).toBe("jvm-test"),
  );
  it("keeps files without declarations and binaries as file types", () => {
    expect(icon("Foo.java", type(null))).toBe("file-java");
    expect(icon("FooTest.java", type(null))).toBe("file-java");
    expect(icon("Foo.kt")).toBe("file-kotlin");
    expect(icon("Foo.class")).toBe("file-binary");
    expect(icon("Contest.java", type("class"))).toBe("class");
  });
  it.each(["application.yml", "application-dev.yaml", "bootstrap.properties", "bootstrap-local.yml"])(
    "requires Spring or a resource root: %s",
    (name) => {
      expect(icon(`src/main/resources/${name}`)).toBe("spring-config");
      expect(icon(`src/test/resources/${name}`)).toBe("spring-config");
      expect(icon(name, null, true)).toBe("spring-config");
      expect(icon(name)).not.toBe("spring-config");
    },
  );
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
    ["Foo.kt", type("class"), "class", "ext:t/kotlin"],
    ["Api.java", type("interface"), "interface", "ext:t/java"],
    ["FooTest.java", type("class"), "jvm-test", "ext:t/java"],
    ["App.java", boot, "spring-boot", "ext:t/java"],
    ["Mode.kt", type("enum"), "enum", "ext:t/kotlin"],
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
    expect(icon("src/main/resources/application.yml")).toBe("spring-config");
  });
});
