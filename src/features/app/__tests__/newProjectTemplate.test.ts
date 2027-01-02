import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Field } from "@/platform/ipc";
import { effectiveValues, fieldError, isVisible, projectFolder, render } from "../newProjectTemplate";

const text = (id: string, defaultValue: string, pattern: string | null = null): Field => ({
  id,
  label: id,
  kind: { type: "text", pattern, placeholder: "", readonly: false },
  default: defaultValue,
  visible: {},
  hint: "",
  remember: false,
});

describe("new project field templates", () => {
  it("renders fields and filters like the backend", () => {
    const v = { group: "com.example", name: "My Cool-App" };
    expect(render("{{group}}.{{name|ident}}", v)).toBe("com.example.mycoolapp");
    expect(render("src/{{group|path}}/{{ name | pascal }}.java", v)).toBe("src/com/example/MyCoolApp.java");
    expect(render("{{name|kebab}} {{name|snake}}", v)).toBe("my-cool-app my_cool_app");
    expect(render("{{missing}}x", v)).toBe("x");
    expect(render("{{name|ident}}", { name: "1app" })).toBe("_1app");
    expect(render("{{name|kebab}}", { name: "myApp2" })).toBe("my-app2");
    expect(render("{{ns|json}}", { ns: "Acme\\Shop" })).toBe("Acme\\\\Shop");
    expect(render("{{name|c99}} {{name|bundle}}", { name: "My App+2" })).toBe("My_App_2 My-App-2");
    expect(render("{{name|c99}}", { name: "1st" })).toBe("_1st");
    const gav = { gav: "org.apache:maven-archetype-quickstart:1.5" };
    expect(render("{{gav|part:0}}", gav)).toBe("org.apache");
    expect(render("{{gav|part:1}}", gav)).toBe("maven-archetype-quickstart");
    expect(render("{{gav|part:2}}", gav)).toBe("1.5");
    expect(render("{{gav|part:3}}", gav)).toBe("");
    // Not a segment index: an unknown filter leaves the value as it is.
    expect(render("{{gav|part:x}}", gav)).toBe("org.apache:maven-archetype-quickstart:1.5");
    expect(render("{{missing|part:0}}", gav)).toBe("");
  });

  it("makes identifiers of keywords and leading digits", () => {
    const v = { java: "com.new.in._", kotlin: "in.co.switch.object", fine: "com.news.record" };
    expect(render("{{java|java-package}}", v)).toBe("com.new_.in.__");
    expect(render("{{kotlin|kotlin-package}}", v)).toBe("in_.co.switch.object_");
    expect(render("{{fine|java-package|kotlin-package}}", v)).toBe("com.news.record");
    const all = (template: string, names: string[]) => names.map((name) => render(template, { name }));
    expect(all("{{name|snake|cname}}", ["3d-engine", "new"])).toEqual(["lib3d_engine", "libnew"]);
    expect(all("{{name|snake|cname}}", ["engine-3d", "news"])).toEqual(["engine_3d", "news"]);
  });

  it("fills defaults in field order and keeps edited values", () => {
    const fields = [
      text("group", "com.example"),
      text("artifact", "{{name|kebab}}"),
      text("package", "{{group}}.{{artifact|ident}}"),
    ];
    expect(effectiveValues(fields, " My App ", {})).toEqual({
      name: "My App",
      group: "com.example",
      artifact: "my-app",
      package: "com.example.myapp",
    });
    expect(effectiveValues(fields, "x", { group: "org.acme" }).package).toBe("org.acme.x");
  });

  it("shows fields by their conditions and checks patterns", () => {
    const f = { ...text("cxx", "20"), visible: { lang: ["cpp"] } };
    expect(isVisible(f, { lang: "cpp" })).toBe(true);
    expect(isVisible(f, { lang: "c" })).toBe(false);
    const g = text("group", "", "^[a-z]+(\\.[a-z]+)*$");
    expect(fieldError(g, "com.example")).toBeNull();
    expect(fieldError(g, "com..example")).not.toBeNull();
  });

  it("names the project folder after a .NET solution only while one is created", () => {
    const solution: Field = { ...text("solution", "true"), kind: { type: "checkbox" } };
    const fields = [solution, { ...text("solution-name", "{{name}}"), visible: { solution: ["true"] } }];
    const folder = (edited: Record<string, string>) => projectFolder("{{solution-name}}", fields, "Shop", edited);
    expect(folder({})).toBe("Shop");
    expect(folder({ "solution-name": "Store" })).toBe("Store");
    // Unchecked, the hidden name isn't sent and the folder is the project's.
    expect(folder({ "solution-name": "Store", solution: "false" })).toBe("Shop");
    expect(folder({ "solution-name": "  " })).toBe("Shop");
    expect(projectFolder(null, fields, " Shop ", { "solution-name": "Store" })).toBe("Shop");
  });
});

describe("Android generator", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../../../../generators/android.toml"), "utf8");
  const packageField = text("package", "", /^pattern = '(.+)'$/m.exec(source)?.[1] ?? null);
  const template = /^default = "(.+)"$/m.exec(source.slice(source.indexOf('id = "package"')))?.[1] ?? "";
  const namePattern = /^name-pattern = '(.+)'$/m.exec(source)?.[1] ?? "";

  it.each([
    ["com.example.myapplication", true],
    ["org.acme.game2", true],
    ["com.Example.App_1", true],
    ["myapplication", false], // one segment: not an application ID
    ["com.example.", false],
    ["com..example", false],
    [".com.example", false],
    ["com.example.1app", false], // a segment starts with a digit
    ["com.example._app", false],
    ["com.example.my-app", false],
    ["com.example.my app", false],
    ["com.example.café", false],
    ["com.example.object", false], // Kotlin keyword
    ["com.example.fun.app", false],
    ["int.example.app", false], // Java keyword
    ["com.example.objects", true], // a keyword prefix is fine
    ["com.example.interfacekit", true],
    ["", false],
  ])("package name %j valid: %s", (value, valid) => {
    expect(fieldError(packageField, value) === null).toBe(valid);
  });

  it("has a valid default for a project named like a keyword", () => {
    for (const name of ["Switch", "object", "in"])
      expect(fieldError(packageField, render(template, { name }))).toBeNull();
  });

  it.each([
    ["My Application", true],
    ["2048 game", true],
    ["my-app_2", true],
    ["Café", true],
    [" leading space", false],
    ["-dash", false],
    ["a/b", false],
    ['quote"s', false],
    ["amp&", false],
  ])("project name %j valid: %s", (value, valid) => {
    expect(new RegExp(namePattern, "u").test(value)).toBe(valid);
  });
});

describe.each([
  ["java", ["switch", "new", "default", "_"], ["in", "object", "record"]],
  ["kotlin", ["in", "object", "when", "typeof"], ["switch", "new", "default"]],
  ["ktor", ["in", "object", "when", "typeof"], ["switch", "new", "default"]],
])("%s generator package", (id, keywords, allowed) => {
  const source = readFileSync(resolve(import.meta.dirname, `../../../../generators/${id}.toml`), "utf8");
  const section = source.slice(source.indexOf('id = "package"'));
  const field = text("package", "", /^pattern = '(.+)'$/m.exec(section)?.[1] ?? null);
  const template = /^default = "(.+)"$/m.exec(section)?.[1] ?? "";
  const valid = (value: string) => fieldError(field, value) === null;

  it("can't have a keyword as a segment", () => {
    for (const k of keywords) {
      expect([k, `com.${k}`, `${k}.app`, `com.${k}.app`].filter(valid)).toEqual([]);
      expect([`com.${k}s`, `com.my${k}`, `com.${k}_`].filter((v) => !valid(v))).toEqual([]);
    }
    expect(allowed.filter((k) => !valid(`com.example.${k}`))).toEqual([]);
    expect(["com..app", "com.example.", "com.1app", "com.my-app"].filter(valid)).toEqual([]);
  });

  it("has a valid default whatever the group and the name", () => {
    for (const word of [...keywords, ...allowed, "3d"]) {
      const artifact = word.toUpperCase();
      const group = word === "3d" ? "com.acme" : `${word}.acme`;
      expect(valid(render(template, { group, artifact, name: artifact }))).toBe(true);
    }
    for (const word of allowed)
      expect(render(template, { group: `com.${word}`, artifact: word, name: word })).toBe(`com.${word}.${word}`);
  });
});
