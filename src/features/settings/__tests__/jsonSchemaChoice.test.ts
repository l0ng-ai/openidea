import { describe, expect, it } from "vitest";
import {
  assigned,
  excludesByGlob,
  filePattern,
  isAssigned,
  mappingsInEffect,
  ownSchema,
  schemaKey,
  schemaLabel,
  unassigned,
} from "../languages/jsonSchemaChoice";

const ROOT = "/work/my app";
const mapping = (name: string, schema: string, ...files: string[]) => ({ name, schema, files });
const app = mapping("App", "schemas/app.json", "config/*.json");
const other = mapping("Other", "https://example.com/other.json", "a.json", "b.json");

describe("schemaKey", () => {
  it.each([
    ["schemas/app.json", "file:///work/my%20app/schemas/app.json", ROOT],
    ["./schemas\\app.json", "file:///work/my%20app/schemas/app.json", ROOT],
    ["/etc/s.json", "file:///etc/s.json", ROOT],
    ["s.json", "file:///c%3A/work/s.json", "C:\\work"],
    ["https://example.com/a b.json#", "https://example.com/a%20b.json", ROOT],
    ["HTTPS://Example.com/App.json", "https://example.com/App.json", ROOT],
    ["https://example.com", "https://example.com/", ROOT],
    ["http://json-schema.org/draft-07/schema#", "https://json-schema.org/draft-07/schema", ROOT],
    ["s.json", "file://server/share/app/s.json", "\\\\server\\share\\app"],
  ])("is the same for %s and the reported %s", (schema, reported, root) => {
    expect(schemaKey(schema, root)).toBe(schemaKey(reported, root));
  });

  it("tells schemas apart and accepts malformed encoding", () => {
    expect(schemaKey("app.json", ROOT)).not.toBe(schemaKey("schemas/app.json", ROOT));
    expect(schemaKey("https://example.com/100%.json", ROOT)).toBe("https://example.com/100%.json");
  });
});

it.each([
  ["https://www.schemastore.org/github-workflow.json", "github-workflow"],
  ["https://turbo.build/schema.json", "turbo.build"],
  ["https://example.com/", "example.com"],
  ["https://json-schema.org/draft-07/schema#", "json-schema.org"],
  ["file:///work/my%20app/app.schema.json", "app"],
  ["schemas/app.json", "app"],
])("labels %s as %s", (schema, label) => {
  expect(schemaLabel(schema)).toBe(label);
});

it("names a file whose name holds glob characters", () => {
  expect(filePattern("config/a.json")).toBe("config/a.json");
  expect(filePattern("pages/[id]{x}*.json")).toBe("pages/?id??x??.json");
  expect(filePattern("(group)/!a.json")).toBe("?group?/!a.json");
  expect(filePattern("a^b|c.json")).toBe("a?b?c.json");
  expect(filePattern("!a.json")).toBe("?a.json");
});

describe("choosing a schema", () => {
  it("moves a file named in one mapping to another", () => {
    const next = assigned([app, other], "schemas/app.json", "a.json", [other], ROOT);
    expect(next[0]!.files).toEqual(["config/*.json", "a.json"]);
    expect(next[1]!.files).toEqual(["b.json"]);
  });

  it("leaves the file out of a mapping that takes it with a glob", () => {
    const next = assigned([app, other], other.schema, "config/x.json", [app], ROOT);
    expect(next[0]!.files).toEqual(["config/*.json", "!config/x.json"]);
    expect(next[1]!.files).toEqual(["a.json", "b.json", "config/x.json"]);
    // Back to the first: its exclusion goes, and nothing is listed twice.
    const back = assigned(next, app.schema, "config/x.json", [next[1]!], ROOT);
    expect(back[0]!.files).toEqual(["config/*.json", "config/x.json"]);
    expect(back[1]!.files).toEqual(other.files);
    expect(assigned(back, app.schema, "config/x.json", [back[0]!], ROOT)).toEqual(back);
  });

  it("leaves the file out of a glob mapping the server has not reported yet, once", () => {
    const next = assigned([app, other], other.schema, "config/x.json", [], ROOT);
    expect(next[0]!.files).toEqual(["config/*.json", "!config/x.json"]);
    expect(assigned(next, other.schema, "config/x.json", [], ROOT)).toEqual(next);
    expect(assigned([app, other], other.schema, "src/x.json", [], ROOT)[0]).toEqual(app);
  });

  it.each([
    ["{dev,prod}/*.yaml", "dev/a.yaml", true],
    ["**/a.yaml", "x/y/a.yaml", true],
    ["**/a.yaml", "a.yaml", true],
    ["conf[ab]/?.yaml", "confa/x.yaml", true],
    ["conf[!ab]/x.yaml", "confa/x.yaml", false],
    ["*.yaml", "dev/a.yaml", false],
    ["a.y*ml", "abyaml", false],
    ["[.yaml", "a.yaml", false],
  ])("knows whether %s takes %s", (glob, path, taken) => {
    const next = assigned([mapping("Glob", "g.json", glob), other], other.schema, path, [], ROOT);
    expect(next[0]!.files).toEqual(taken ? [glob, `!${path}`] : [glob]);
  });

  it("leaves the file out of an extended glob in effect", () => {
    const extended = mapping("App", app.schema, "@(app|web).yaml");
    const effect = mappingsInEffect([extended], ["file:///work/my%20app/schemas/app.json"], "app.yaml", ROOT);
    expect(assigned([extended, other], other.schema, "app.yaml", effect, ROOT)[0]!.files).toContain("!app.yaml");
  });

  it("sees a glob exclusion that would win over the file's own entry", () => {
    const strict = mapping("App", "s.json", "config/*.yaml", "!config/x*.yaml", "!config/b.yaml");
    expect(excludesByGlob(strict, "config/x1.yaml")).toBe(true);
    expect(excludesByGlob(strict, "config/a.yaml")).toBe(false);
    expect(excludesByGlob(strict, "config/b.yaml")).toBe(false);
  });

  it("does not exclude the file from a second mapping of the same schema", () => {
    const twin = mapping("Twin", "./schemas/app.json", "config/**");
    const next = assigned([app, twin], app.schema, "config/x.json", [app, twin], ROOT);
    expect(next[1]).toEqual(twin);
  });

  it("reads entries as the backend does", () => {
    const loose = mapping("Loose", "l.json", " ./a.json ", "! a.json", "/a.json", ".\\a.json", "a.json.bak");
    expect(unassigned([loose], "a.json")[0]!.files).toEqual(["a.json.bak"]);
  });

  it("adds a mapping with a free name for a new schema", () => {
    const taken = [mapping("app", "x.json"), mapping("app 2", "")];
    const next = assigned(taken, "https://example.com/app.json", "a.json", [], ROOT);
    expect(next).toEqual([...taken, mapping("app 3", "https://example.com/app.json", "a.json")]);
  });

  it("goes back to globs and built-in schemas", () => {
    const chosen = assigned([app, other], other.schema, "config/x.json", [app], ROOT);
    expect(isAssigned(chosen, "config/x.json")).toBe(true);
    const next = unassigned(chosen, "config/x.json");
    expect(next).toEqual([app, other]);
    expect(isAssigned(next, "config/x.json")).toBe(false);
  });
});

describe("mappingsInEffect", () => {
  const url = "file:///work/my%20app/schemas/app.json";
  it("finds the mappings behind the reported schemas", () => {
    expect(mappingsInEffect([app, other], [url], "config/x.json", ROOT)).toEqual([app]);
    expect(mappingsInEffect([app, other], [], "config/x.json", ROOT)).toEqual([]);
  });

  it("does not credit a mapping of other files, or an unfinished one", () => {
    // The built-in mapping gave the file this schema.
    expect(mappingsInEffect([other], [other.schema], "c.json", ROOT)).toEqual([]);
    const excluding = mapping("App", app.schema, "config/*.json", "!config/x.json");
    expect(mappingsInEffect([excluding], [url], "config/x.json", ROOT)).toEqual([]);
    expect(mappingsInEffect([mapping("Empty", " ", "*.json")], ["file:///work/my%20app/"], "a.json", ROOT)).toEqual([]);
  });
});

describe("ownSchema", () => {
  it.each([
    ["json", '{ "$schema": "./s.json" }', '"./s.json"'],
    ["jsonc", '// {\n{ /* } */ "a": { "b": "}" },\n "$schema" : "x" }', '"x"'],
    ["yaml", "# yaml-language-server: $schema=s.json\na: 1", "s.json"],
    ["yaml", "# $schema: s.json\na: 1", "s.json"],
    ["yaml", "%YAML 1.2\n---\n\n# Settings\n# yaml-language-server: $schema=s.json", "s.json"],
    ["yaml", "$schema: s.json\na: 1", "s.json"],
    ["yaml", '"$schema": s.json', "s.json"],
  ])("finds it in %s %s", (language, text, schema) => {
    expect(ownSchema(language, text)).toBe(schema);
  });

  it.each([
    ["json", '{ "a": { "$schema": "x" } }'],
    ["json", '[{ "$schema": "x" }]'],
    ["json", '{ "a": "$schema", "b": "x" }'],
    ["json", '{ "$schema": { "type": "string" } }'],
    ["jsonc", '{ // "$schema": "x"\n}'],
    ["yaml", "a:\n  $schema: x"],
    ["yaml", "# see $schema=x"],
    ["yaml", "a: 1\n# yaml-language-server: $schema=x"],
    ["yaml", "#yaml-language-server: $schema=x"],
    ["yaml", "$schema:\na: 1"],
  ])("finds none in %s %s", (language, text) => {
    expect(ownSchema(language, text)).toBeNull();
  });
});
