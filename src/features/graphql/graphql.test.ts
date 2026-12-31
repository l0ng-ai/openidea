import { describe, expect, it } from "vitest";
import type { Diagnostic } from "@/bindings";
import {
  analyzeSchema,
  childNodes,
  endpointLines,
  expandEndpoint,
  discoverSchemas,
  formatBody,
  globToRegExp,
  httpRequestText,
  introspectionTarget,
  introspectionToSdl,
  isConfigFile,
  jsonWithoutTemplates,
  parseConfig,
  parseVariables,
  outsideRanges,
  parseYaml,
  projectNodes,
  queryContext,
  queryText,
  responseErrorCount,
  schemaStats,
  unresolvedTypes,
  type SchemaFile,
} from "./model";
import { configurationFor, endpointFor, schemaOf } from "./store";

describe("parseYaml", () => {
  it("reads nested maps, lists and flow lists", () => {
    expect(
      parseYaml(`# graphql-config
schema:
  - schema.graphql   # main
  - 'types/**/*.graphql'
documents: [a.graphql, "b.graphql"]
extensions:
  endpoints:
    default:
      url: http://localhost:4000/graphql
      headers:
        Authorization: Bearer x
`),
    ).toEqual({
      schema: ["schema.graphql", "types/**/*.graphql"],
      documents: ["a.graphql", "b.graphql"],
      extensions: {
        endpoints: {
          default: { url: "http://localhost:4000/graphql", headers: { Authorization: "Bearer x" } },
        },
      },
    });
  });

  it("reads lists of maps", () => {
    expect(parseYaml("items:\n  - name: a\n    url: x\n  - b\n")).toEqual({ items: [{ name: "a", url: "x" }, "b"] });
  });

  it("reads lists whose dashes line up with their key", () => {
    expect(
      parseYaml(`schema:
- a.graphql
- 'https://api.dev/graphql':
    headers:
      X: y
documents:
-
  name: q
  files:
  - q.graphql
- excluded:
  - old.graphql
  last: z
include: src
`),
    ).toEqual({
      schema: ["a.graphql", { "https://api.dev/graphql": { headers: { X: "y" } } }],
      documents: [
        { name: "q", files: ["q.graphql"] },
        { excluded: ["old.graphql"], last: "z" },
      ],
      include: "src",
    });
  });

  it("reads an unquoted key that holds colons", () => {
    expect(
      parseYaml(`schema:
  - https://api.dev:4000/graphql:
      headers:
        Authorization: Bearer x
  - http://localhost:4000/graphql
include: src
`),
    ).toEqual({
      schema: [
        { "https://api.dev:4000/graphql": { headers: { Authorization: "Bearer x" } } },
        "http://localhost:4000/graphql",
      ],
      include: "src",
    });
    expect(parseYaml("a:b: http://c:1/d\n")).toEqual({ "a:b": "http://c:1/d" });
  });

  it("reads list items with more than one space after the dash", () => {
    expect(parseYaml("items:\n-   name: a\n    url: x\n-   b\nlast: z\n")).toEqual({
      items: [{ name: "a", url: "x" }, "b"],
      last: "z",
    });
  });

  it("splits flow lists only at commas between items", () => {
    expect(parseYaml(`a: ["x/*.{graphql,gql}", 'p,q', y/{b,c}.gql, z]\nb: []\n`)).toEqual({
      a: ["x/*.{graphql,gql}", "p,q", "y/{b,c}.gql", "z"],
      b: [],
    });
  });

  it("does not take the next key or outer item as the value of an empty key", () => {
    expect(parseYaml("- a:\n- b: x\n")).toEqual([{ a: "" }, { b: "x" }]);
    expect(parseYaml("a:\nc: x\n")).toEqual({ a: "", c: "x" });
  });
});

describe("parseConfig", () => {
  it("reads schema pointers and endpoints from YAML", () => {
    const c = parseConfig(
      "graphql.config.yml",
      "schema: schema.graphql\nextensions:\n  endpoints:\n    local: http://localhost/graphql\n",
    );
    expect(c).toEqual({
      schema: ["schema.graphql"],
      documents: [],
      include: [],
      exclude: [],
      projects: [],
      endpoints: [{ name: "local", url: "http://localhost/graphql", headers: {} }],
      dynamic: false,
      variables: [],
    });
  });

  it("reads JSON, a `.graphqlrc` holding JSON and the legacy schemaPath", () => {
    expect(parseConfig("graphql.config.json", '{"schema":["a.graphql"]}').schema).toEqual(["a.graphql"]);
    expect(parseConfig(".graphqlrc", '{ "schemaPath": "s.graphqls" }').schema).toEqual(["s.graphqls"]);
  });

  it("reads the endpoints after an unindented schema list", () => {
    const text =
      "schema:\n- a.graphql\n- types/*.graphql\nextensions:\n  endpoints:\n    dev: http://localhost/graphql\n";
    expect(parseConfig(".graphqlrc.yml", text)).toMatchObject({
      schema: ["a.graphql", "types/*.graphql"],
      endpoints: [{ name: "dev", url: "http://localhost/graphql", headers: {} }],
    });
    expect(endpointLines(".graphqlrc.yml", text)).toEqual([{ endpoint: "dev", line: 5, project: null }]);
  });

  it("reads a schema URL with headers and the endpoints after it", () => {
    const text = `schema:
  - https://api.dev/graphql:
      headers:
        Authorization: Bearer \${TOKEN}
  - schema.graphql
extensions:
  endpoints:
    dev: http://localhost/graphql
`;
    expect(parseConfig(".graphqlrc.yml", text)).toEqual({
      schema: ["https://api.dev/graphql", "schema.graphql"],
      documents: [],
      include: [],
      exclude: [],
      projects: [],
      endpoints: [{ name: "dev", url: "http://localhost/graphql", headers: {} }],
      dynamic: false,
      variables: ["TOKEN"],
    });
    expect(endpointLines(".graphqlrc.yml", text)).toEqual([{ endpoint: "dev", line: 7, project: null }]);
  });

  it("does not take options lined up with a schema URL as pointers", () => {
    const text = "schema:\n  - https://api.dev/graphql:\n    headers:\n      X: y\n    method: POST\n  - a.graphql\n";
    expect(parseConfig(".graphqlrc.yml", text).schema).toEqual(["https://api.dev/graphql", "a.graphql"]);
  });

  it("takes the keys of a schema map as pointers", () => {
    expect(parseConfig(".graphqlrc.json", '{"schema":{"https://api.dev/graphql":{"headers":{}}}}').schema).toEqual([
      "https://api.dev/graphql",
    ]);
  });

  it.each(["js", "cjs", "mjs", "ts", "cts", "mts"])("finds .%s configs and does not evaluate them", (ext) => {
    for (const name of [`graphql.config.${ext}`, `.graphqlrc.${ext}`]) {
      expect(isConfigFile(name)).toBe(true);
      expect(parseConfig(name, "export default { schema: 'a.graphql' }")).toMatchObject({ dynamic: true, schema: [] });
    }
  });

  it("does not take other files for configs", () => {
    for (const name of ["graphql.config.d.ts", "graphql.config.test.ts", "my.graphqlrc.ts", ".graphqlrc.tsx"])
      expect(isConfigFile(name)).toBe(false);
  });

  it("survives broken configs", () => {
    expect(parseConfig("graphql.config.json", "{").schema).toEqual([]);
  });
});

describe("discoverSchemas", () => {
  it("runs against the readable config of a folder that also has a JS/TS one", () => {
    const yaml = "schema: schema.graphql\nextensions:\n  endpoints:\n    dev: http://localhost/graphql\n";
    const configs = [
      { path: "/p/.graphqlrc.ts", config: parseConfig(".graphqlrc.ts", "export default {}") },
      { path: "/p/graphql.config.yml", config: parseConfig("graphql.config.yml", yaml) },
    ];
    const projects = discoverSchemas("/p", configs, []);
    expect(schemaOf(projects, "/p/queries/q.graphql")).toMatchObject({
      configPath: "/p/graphql.config.yml",
      endpoints: [{ name: "dev" }],
    });
  });
});

describe("globToRegExp", () => {
  it("matches graphql-config globs", () => {
    expect(globToRegExp("**/*.graphql").test("schema.graphql")).toBe(true);
    expect(globToRegExp("**/*.graphql").test("a/b/c.graphql")).toBe(true);
    expect(globToRegExp("src/*.{graphql,gql}").test("src/q.gql")).toBe(true);
    expect(globToRegExp("src/*.graphql").test("src/a/q.graphql")).toBe(false);
    expect(globToRegExp("./schema.graphql").test("schema.graphql")).toBe(true);
    const nested = globToRegExp("{app/**,lib/{a,b}}/*.graphql");
    expect(["app/x/q.graphql", "lib/b/q.graphql", "lib/q.graphql"].map((p) => nested.test(p))).toEqual([
      true,
      true,
      false,
    ]);
    expect(globToRegExp("a{b,c}d,}.gql").test("acd,}.gql")).toBe(true);
    expect(globToRegExp("a{b.gql").test("a{b.gql")).toBe(true);
  });
});

describe("analyzeSchema", () => {
  const text = `
"""
type NotAType
"""
type Query { a(x: In): Int, color: Color }
# type Commented
extend type Query { b: [Missing!]! }
enum Color { RED }
input In { x: Int, d: Date }
scalar Date
union U = Query | Gone
directive @auth on FIELD_DEFINITION
`;

  it("counts definitions as IDEA's summary does, not comments or descriptions", () => {
    const a = analyzeSchema(text);
    expect(a.stats).toEqual({ types: 3, inputs: 1, enums: 1, directives: 1 });
    expect(a.defined.sort()).toEqual(["Color", "Date", "In", "Query", "U"]);
  });

  it("reports types used but defined nowhere, at their position", () => {
    const file: SchemaFile = { path: "/p/s.graphql", ...analyzeSchema(text) };
    const [project] = discoverSchemas("/p", [], [file]);
    const errors = unresolvedTypes(project!).map((e) => [e.diagnostic.message, e.diagnostic.range.start]);
    expect(errors).toEqual([
      ["The field type 'Missing' is not present when resolving type 'Query'", { line: 6, col: 24 }],
      ["The field type 'Gone' is not present when resolving type 'U'", { line: 10, col: 18 }],
    ]);
    expect(schemaStats(project!).types).toBe(3);
  });

  const missing = (schema: string) => {
    const [project] = discoverSchemas("/p", [], [{ path: "/p/s.graphql", ...analyzeSchema(schema) }]);
    return unresolvedTypes(project!).map(({ diagnostic: d }) => [d.message.split("'")[1], d.range.start]);
  };

  it("does not take directives and their arguments as types", () => {
    const schema = `
directive @auth(requires: Role = ADMIN) repeatable on OBJECT | FIELD_DEFINITION
enum Role { ADMIN }
interface Node { id: ID! }
type User implements Node @key(fields: "id", resolvable: false) @auth(requires: ADMIN) { id: ID! }
type Query @auth(rule: {role: ADMIN}) {
  me(id: ID @auth(requires: ADMIN)): User @auth (
    requires: ADMIN
  )
  gone: Missing @cacheControl(maxAge: 5, scope: PRIVATE)
}
extend union Found @tag(name: "x")
extend union Found @tag(name: "y") = User | Gone
`;
    expect(missing(schema)).toEqual([
      ["Missing", { line: 9, col: 8 }],
      ["Gone", { line: 12, col: 44 }],
    ]);
    expect(analyzeSchema(schema).stats).toEqual({ types: 3, inputs: 0, enums: 1, directives: 1 });
  });

  it("does not take the fields of a default value as types, and reads on after it", () => {
    const schema = `
enum Status { ACTIVE }
input Filter { status: Status = ACTIVE, inner: Filter = {status: ACTIVE} }
type Query {
  users(filter: Filter = {inner: {status: ACTIVE}}, any: [Filter!] = [{status: ACTIVE}, {}]): String
  gone: Missing
}
`;
    expect(missing(schema)).toEqual([["Missing", { line: 5, col: 8 }]]);
  });

  it.each([
    ["a default value", "type Query { a(f: F = {s: ): Int }\ninput F { s(x: Int): Int }", ["Query", "F"]],
    ["a directive's arguments", "type A { a: ID @x(r: B }\ntype C { c(x: ID): ID }", ["A", "C"]],
    ["a directive on a scalar", "scalar A @x(\ntype C { c(x: ID): ID }", ["A", "C"]],
    ["a directive's name", "scalar A @\ntype C { c: ID }", ["A", "C"]],
  ])("keeps the definitions below %s that is still being typed", (_what, schema, defined) => {
    expect(analyzeSchema(schema).defined).toEqual(defined);
  });

  it("does not read an enum value named like a keyword as a definition", () => {
    expect(analyzeSchema("enum Shape { union @deprecated circle square }").defined).toEqual(["Shape"]);
  });

  it("reads an escaped triple quote as part of a description", () => {
    const schema = `
"""
Write \\""" to quote: type Fake { a: Nope }
"""
type Query { a: Int }
`;
    expect(missing(schema)).toEqual([]);
    expect(analyzeSchema(schema).defined).toEqual(["Query"]);
  });
});

const file = (path: string): SchemaFile => ({
  path,
  stats: { types: 0, inputs: 0, enums: 0, directives: 0 },
  defined: [],
  references: [],
});
const files = [file("/p/schema.graphql"), file("/p/api/user.graphqls"), file("/p/web/query.graphql")];

describe("discoverSchemas", () => {
  it("puts every file in the default schema without a config", () => {
    const p = discoverSchemas("/p", [], files)[0]!;
    expect(p.configPath).toBeNull();
    expect(p.files.map((f) => f.path)).toEqual(["/p/api/user.graphqls", "/p/schema.graphql", "/p/web/query.graphql"]);
  });

  it("picks a config's files by its globs, relative to its folder", () => {
    const p = discoverSchemas(
      "/p",
      [
        {
          path: "/p/api/.graphqlrc.yml",
          config: parseConfig(".graphqlrc.yml", "schema: ['*.graphqls', 'https://x.dev/graphql']"),
        },
      ],
      files,
    )[0]!;
    expect(p.root).toBe("/p/api");
    expect(p.files.map((f) => f.path)).toEqual(["/p/api/user.graphqls"]);
    expect(p.remote).toEqual(["https://x.dev/graphql"]);
  });
});

describe("a config with projects", () => {
  const yaml = `projects:
  # the public API
  app:
    schema: app/schema.graphql
    documents: app/src/**/*.graphql
    extensions:
      endpoints:
        default: http://localhost:4000/graphql
  admin:
    schema:
    - admin/*.graphqls
    include: admin/**
    exclude: admin/old/**
    extensions:
      endpoints:
        default:
          url: http://localhost:5000/graphql
        app: http://localhost:5001/graphql
`;
  const json = JSON.stringify(
    {
      projects: {
        app: { schema: "a.graphql", extensions: { endpoints: { default: "http://a" } } },
        admin: { schema: "b.graphql", extensions: { endpoints: { default: { url: "http://b" } } } },
      },
    },
    null,
    2,
  );
  const discover = (text: string, paths: string[] = [], path = "/p/.graphqlrc.yml") =>
    discoverSchemas("/p", [{ path, config: parseConfig(".graphqlrc.yml", text) }], paths.map(file));

  it("is one schema per project, with its own files and endpoints", () => {
    const projects = discover(yaml, ["/p/app/schema.graphql", "/p/admin/user.graphqls", "/p/other.graphql"]);
    expect(projects.map((p) => [p.name, p.files.map((f) => f.path), p.endpoints.map((e) => e.url)])).toEqual([
      ["app", ["/p/app/schema.graphql"], ["http://localhost:4000/graphql"]],
      ["admin", ["/p/admin/user.graphqls"], ["http://localhost:5000/graphql", "http://localhost:5001/graphql"]],
    ]);
    expect(new Set(projects.map((p) => p.key)).size).toBe(2);
  });

  it.each([
    ["/p/app/schema.graphql", "app"],
    ["/p/app/src/a/q.graphql", "app"],
    ["/p/admin/user.graphqls", "admin"],
    ["/p/admin/q.graphql", "admin"],
    // In no project: the first one without include and exclude.
    ["/p/admin/old/q.graphql", "app"],
    ["/p/q.graphql", "app"],
  ])("finds the project of %s", (path, name) => {
    expect(schemaOf(discover(yaml, ["/p/app/schema.graphql", "/p/admin/user.graphqls"]), path)?.name).toBe(name);
  });

  it("has no schema for a file outside projects that all name their files", () => {
    const projects = discover("projects:\n  a:\n    include: a/**\n  b:\n    include: b/**\n");
    expect(schemaOf(projects, "/p/b/q.graphql")?.name).toBe("b");
    expect(schemaOf(projects, "/p/c/q.graphql")).toBeNull();
    expect(configurationFor(projects, "/p/c/q.graphql")).toBe("/p/.graphqlrc.yml");
  });

  it("does not look for a file's project in a config of another folder", () => {
    const projects = [...discover(yaml), ...discover("schema: s.graphql", [], "/p/app/.graphqlrc.yml")];
    expect(schemaOf(projects, "/p/app/src/q.graphql")).toMatchObject({ configPath: "/p/app/.graphqlrc.yml" });
  });

  it("takes what a project leaves out from the top level", () => {
    const text = `schema: base.graphql
documents: '**/*.graphql'
extensions:
  endpoints:
    dev: http://dev
projects:
  own:
    schema: own.graphql
    extensions:
      endpoints:
        dev: http://own
  bare:
  same:
    schema:
    documents: same/**
`;
    expect(discover(text).map((p) => [p.name, p.pointers, p.endpoints.map((e) => e.url)])).toEqual([
      ["own", ["own.graphql"], ["http://own"]],
      ["bare", ["base.graphql"], ["http://dev"]],
      ["same", ["base.graphql"], ["http://dev"]],
    ]);
    expect(endpointLines(".graphqlrc.yml", text)).toEqual([
      { endpoint: "dev", line: 10, project: "own" },
      { endpoint: "dev", line: 4, project: "bare" },
    ]);
  });

  it("marks each project's endpoints, also when their names repeat", () => {
    expect(endpointLines(".graphqlrc.yml", yaml)).toEqual([
      { endpoint: "default", line: 7, project: "app" },
      { endpoint: "default", line: 15, project: "admin" },
      { endpoint: "app", line: 17, project: "admin" },
    ]);
    const lines = json.split("\n");
    expect(endpointLines("graphql.config.json", json).map((e) => [e.project, lines[e.line]!.trim()])).toEqual([
      ["app", '"default": "http://a"'],
      ["admin", '"default": {'],
    ]);
  });

  it("does not give every file to the first project for a glob at the top level", () => {
    const projects = discover(
      "documents: '**/*.graphql'\nprojects:\n  a:\n    schema: a/*.graphql\n  b:\n    schema: b/*.graphql\n",
      ["/p/a/s.graphql", "/p/b/s.graphql"],
    );
    expect(schemaOf(projects, "/p/b/s.graphql")?.name).toBe("b");
  });

  it("finds the projects below an endpoint called projects", () => {
    const text = `extensions:
  endpoints:
    projects: http://x
    dev: http://y
projects:
  app:
    extensions:
      endpoints:
        local: http://z
`;
    expect(endpointLines(".graphqlrc.yml", text)).toEqual([{ endpoint: "local", line: 8, project: "app" }]);
  });

  it("runs a file against the endpoint of its own project", () => {
    const projects = discover(`projects:
  app:
    documents: app/**
    extensions:
      endpoints:
        dev: http://app
  admin:
    documents: admin/**
    extensions:
      endpoints:
        dev: http://admin
        prod: http://admin-prod
`);
    const url = (path: string, endpointBySchema = {}) => endpointFor({ projects, endpointBySchema }, path)?.url;
    expect(url("/p/app/q.graphql")).toBe("http://app");
    expect(url("/p/admin/q.graphql")).toBe("http://admin");
    const chosen = { [schemaOf(projects, "/p/admin/q.graphql")!.key]: "prod" };
    expect(url("/p/admin/q.graphql", chosen)).toBe("http://admin-prod");
    expect(url("/p/app/q.graphql", chosen)).toBe("http://app");
  });

  it("does not introspect two projects into one default file", () => {
    const targets = discover("projects:\n  a:\n    include: a/**\n  web/b:\n    schema: b/*.graphql\n");
    expect(targets.map(introspectionTarget)).toEqual(["/p/a.schema.graphql", "/p/web-b.schema.graphql"]);
    expect(schemaOf(targets, "/p/web-b.schema.graphql")?.name).toBe("web/b");
    expect(introspectionTarget(discover("projects:\n  商店:\n    include: a/**\n")[0]!)).toBe("/p/商店.schema.graphql");
    expect(introspectionTarget(discover(yaml)[0]!)).toBe("/p/app/schema.graphql");
  });

  it.each(["projects:\n", "projects: x\n", "projects:\n  - a\n"])("reads %j as a single project", (text) => {
    expect(discover(`schema: s.graphql\n${text}`)).toMatchObject([{ name: null, pointers: ["s.graphql"] }]);
  });
});

describe("tree", () => {
  const diag = (severity: Diagnostic["severity"]): Diagnostic => ({
    range: { start: { line: 1, col: 2 }, end: { line: 1, col: 4 } },
    severity,
    message: "Unknown type",
    source: "graphql",
    code: null,
  });

  it("shows IDEA's sections: summary, errors and endpoints", () => {
    const root = projectNodes(discoverSchemas("/p", [], []))[0]!;
    const none = () => [];
    const [summary, errors, endpoints] = childNodes(root, none)!;
    expect([summary!.kind, errors!.kind, endpoints!.kind]).toEqual(["summary", "errors", "endpoints"]);
    expect(childNodes(summary!, none)).toEqual([]);
    expect(childNodes(errors!, none)?.map((n) => n.kind)).toEqual(["noErrors"]);
    expect(childNodes(endpoints!, none)?.map((n) => n.kind)).toEqual(["noEndpoints"]);
  });

  it("lists errors and warnings of the schema's files", () => {
    const root = projectNodes(discoverSchemas("/p", [], files))[0]!;
    const errors = childNodes(root, () => [])![1]!;
    const found = childNodes(errors, (path) =>
      path === "/p/schema.graphql" ? [diag("error"), diag("hint"), diag("warning")] : [],
    );
    expect(found?.map((n) => (n.kind === "error" ? n.diagnostic.severity : n.kind))).toEqual(["error", "warning"]);
  });
});

describe("queries", () => {
  it("runs the selection, else the document", () => {
    expect(queryText("  { a }\n", null)).toBe("{ a }");
    expect(queryText("{ a } { b }", { from: 6, to: 11 })).toBe("{ b }");
    expect(queryText("{ a }", { from: 2, to: 2 })).toBe("{ a }");
  });

  it("runs the operation around the caret with the fragments it uses, as IDEA does", () => {
    const doc = `# { not: "this" }
query A { ...F }
query B($id: ID!) { node(id: $id) { ... on User { name } ...G } }
fragment F on Query { x }
fragment G on Node { id ...H }
fragment H on Node { "}" }
`;
    const inB = doc.indexOf("node(");
    expect(queryText(doc, { from: inB, to: inB })).toBe(
      'query B($id: ID!) { node(id: $id) { ... on User { name } ...G } }\n\nfragment G on Node { id ...H }\n\nfragment H on Node { "}" }',
    );
    const inA = doc.indexOf("...F");
    expect(queryText(doc, { from: inA, to: inA })).toBe("query A { ...F }\n\nfragment F on Query { x }");
    // Outside every operation (in the comment): the whole document.
    expect(queryText(doc, { from: 3, to: 3 })).toBe(doc.trim());
  });

  it("reports what was sent so the rest can be greyed out", () => {
    const doc = "query A { a }\nquery B { b }\n";
    expect(queryContext(doc, { from: 2, to: 5 }).ranges).toEqual([{ from: 2, to: 5 }]);
    const inB = doc.indexOf("b }");
    expect(queryContext(doc, { from: inB, to: inB }).ranges).toEqual([{ from: 14, to: 27 }]);
    expect(outsideRanges(doc.length, [{ from: 14, to: 27 }])).toEqual([
      { from: 0, to: 14 },
      { from: 27, to: 28 },
    ]);
  });

  it("counts the errors of a GraphQL response", () => {
    expect(responseErrorCount('{"errors":[{"message":"a"},{"message":"b"}]}')).toBe(2);
    expect(responseErrorCount('{"data":{}}')).toBe(0);
    expect(responseErrorCount("<html>")).toBe(0);
  });

  it("escapes braces in strings so the HTTP client does not expand them", () => {
    const json = jsonWithoutTemplates({ query: "{ a { b }}", variables: { o: { p: 1 } } });
    expect(json).not.toContain("{{");
    expect(JSON.parse(json)).toEqual({ query: "{ a { b }}", variables: { o: { p: 1 } } });
  });

  it("reads variables as a JSON object", () => {
    expect(parseVariables("  ")).toEqual({ variables: null });
    expect(parseVariables('{"code":"VN"}')).toMatchObject({
      variables: { t: "obj", entries: [["code", { t: "str", v: "VN" }]] },
    });
    expect("error" in parseVariables("[1]")).toBe(true);
    expect("error" in parseVariables("{")).toBe(true);
  });

  it("sends variable numbers with their exact digits in the outgoing body", () => {
    const parsed = parseVariables('{"id":9007199254740993,"amount":1.0000000000000000002}');
    expect("variables" in parsed && parsed.variables).toMatchObject({
      t: "obj",
      entries: [
        ["id", { t: "num", text: "9007199254740993" }],
        ["amount", { t: "num", text: "1.0000000000000000002" }],
      ],
    });
    if (!("variables" in parsed)) return;
    const request = httpRequestText(
      { name: "x", url: "http://h/graphql", headers: {} },
      "{ a }",
      parsed.variables ?? null,
    );
    const body = request.slice(request.indexOf("\n\n") + 2);
    expect(body).toBe(
      '{"query":"\\u007b a \\u007d","variables":{"id":9007199254740993,"amount":1.0000000000000000002}}\n',
    );
  });

  it("posts the query as JSON with the endpoint's headers", () => {
    expect(
      httpRequestText({ name: "x", url: "http://h/graphql", headers: { Authorization: "Bearer t" } }, "{ a }"),
    ).toBe(
      'POST http://h/graphql\nContent-Type: application/json\nAuthorization: Bearer t\n\n{"query":"\\u007b a \\u007d"}\n',
    );
  });

  it("keeps repeated keys inside the formatted response data", () => {
    expect(formatBody('{"data":{"name":"first","name":"second"}}')).toBe(
      '{\n  "data": {\n    "name": "first",\n    "name": "second"\n  }\n}',
    );
  });

  it("formats a response body with numeric values kept exact", () => {
    expect(formatBody('{"id":9007199254740993,"amount":1.0000000000000000002}')).toBe(
      '{\n  "id": 9007199254740993,\n  "amount": 1.0000000000000000002\n}',
    );
    expect(formatBody("{oops")).toBe("{oops");
    expect(formatBody(null)).toBe("");
  });

  it("uses the schema listing the file, else the closest config folder", () => {
    const projects = discoverSchemas(
      "/p",
      [
        {
          path: "/p/.graphqlrc.yml",
          config: parseConfig(".graphqlrc.json", '{"schema":["schema.graphql"]}'),
        },
        {
          path: "/p/api/.graphqlrc.yml",
          config: parseConfig(".graphqlrc.json", '{"schema":["*.graphqls"]}'),
        },
      ],
      files,
    );
    expect(schemaOf(projects, "/p/schema.graphql")?.configPath).toBe("/p/.graphqlrc.yml");
    expect(schemaOf(projects, "/p/api/ops/q.graphql")?.configPath).toBe("/p/api/.graphqlrc.yml");
  });
});

describe("introspection", () => {
  const ref = (name: string, kind = "OBJECT") => ({ kind, name, ofType: null });
  const nonNull = (t: object) => ({ kind: "NON_NULL", name: null, ofType: t });
  const list = (t: object) => ({ kind: "LIST", name: null, ofType: t });
  const body = JSON.stringify({
    data: {
      __schema: {
        queryType: { name: "Query" },
        mutationType: null,
        subscriptionType: null,
        directives: [{ name: "include", locations: ["FIELD"], args: [] }],
        types: [
          {
            kind: "OBJECT",
            name: "Query",
            description: "Root",
            interfaces: [],
            fields: [
              {
                name: "countries",
                args: [{ name: "filter", type: ref("Filter", "INPUT_OBJECT"), defaultValue: null }],
                type: nonNull(list(nonNull(ref("Country")))),
              },
              {
                name: "old",
                args: [],
                type: ref("String", "SCALAR"),
                isDeprecated: true,
                deprecationReason: "Use countries",
              },
            ],
          },
          {
            kind: "OBJECT",
            name: "Country",
            interfaces: [],
            fields: [{ name: "code", args: [], type: nonNull(ref("ID", "SCALAR")) }],
          },
          {
            kind: "INPUT_OBJECT",
            name: "Filter",
            inputFields: [{ name: "code", type: ref("String", "SCALAR"), defaultValue: '"VN"' }],
          },
          { kind: "ENUM", name: "Color", enumValues: [{ name: "RED" }] },
          { kind: "SCALAR", name: "String" },
          { kind: "OBJECT", name: "__Type", fields: [] },
        ],
      },
    },
  });

  it("prints the schema as IDEA writes it: header, kinds then names, sorted fields", () => {
    expect(introspectionToSdl(body)).toBe(`# This file was generated. Do not edit manually.

schema {
    query: Query
}

type Country {
    code: ID!
}

"Root"
type Query {
    countries(filter: Filter): [Country!]!
    old: String @deprecated(reason: "Use countries")
}

enum Color {
    RED
}

input Filter {
    code: String = "VN"
}
`);
  });

  it("fails on a response without a schema", () => {
    expect(() => introspectionToSdl('{"errors":[{"message":"Introspection disabled"}]}')).toThrow(
      "Introspection disabled",
    );
  });

  it("writes to the config's first schema file, else schema.graphql", () => {
    const [p] = discoverSchemas(
      "/p",
      [
        {
          path: "/p/graphql.config.yml",
          config: parseConfig(".graphqlrc.json", '{"schema":["types/*.graphqls","./api.graphql"]}'),
        },
      ],
      [],
    );
    expect(introspectionTarget(p!)).toBe("/p/api.graphql");
    const [d] = discoverSchemas("/p", [], []);
    expect(introspectionTarget(d!)).toBe("/p/schema.graphql");
  });
});

describe("endpointLines", () => {
  it("tells an endpoint from one whose name goes on after a colon", () => {
    const yaml = "extensions:\n  endpoints:\n    dev:eu: http://eu/g\n    dev: http://d/g\n";
    expect(endpointLines(".graphqlrc.yml", yaml)).toEqual([
      { endpoint: "dev:eu", line: 2, project: null },
      { endpoint: "dev", line: 3, project: null },
    ]);
    const json = '{"extensions":{\n"endpoints":{\n"dev":"http://d/g"}}}';
    expect(endpointLines(".graphqlrc.json", json)).toEqual([{ endpoint: "dev", line: 2, project: null }]);
  });

  it("finds each endpoint's line in YAML and JSON configs", () => {
    const yaml = `schema: s.graphql
extensions:
  endpoints:
    countries:
      url: https://c/
    local: http://l/
`;
    expect(endpointLines("graphql.config.yml", yaml)).toEqual([
      { endpoint: "countries", line: 3, project: null },
      { endpoint: "local", line: 5, project: null },
    ]);
    const json = `{
  "extensions": {
    "endpoints": {
      "dev": "http://d/"
    }
  }
}`;
    expect(endpointLines("graphql.config.json", json)).toEqual([{ endpoint: "dev", line: 3, project: null }]);
    expect(endpointLines("graphql.config.yml", "schema: s.graphql")).toEqual([]);
  });
});

describe("environment variables", () => {
  it("lists the ${NAME} variables a config uses and expands endpoints with them", () => {
    const c = parseConfig(
      "graphql.config.yml",
      `extensions:
  endpoints:
    api:
      url: \${API_URL:http://localhost:4000}/graphql
      headers:
        Authorization: Bearer \${TOKEN}
`,
    );
    expect(c.variables).toEqual(["API_URL", "TOKEN"]);
    const api = c.endpoints[0]!;
    expect(expandEndpoint(api, { TOKEN: "t" })).toEqual({
      name: "api",
      url: "http://localhost:4000/graphql",
      headers: { Authorization: "Bearer t" },
    });
    expect(expandEndpoint(api, { API_URL: "https://x.dev" }).url).toBe("https://x.dev/graphql");
  });
});

describe("environment variables dialog", () => {
  it("copies and pastes values as NAME=value lines", async () => {
    const { formatEnvironment, parseEnvironment } = await import("./EnvironmentDialog");
    const names = ["API_TOKEN", "COUNTRIES_HOST"];
    expect(formatEnvironment(names, { API_TOKEN: "t" })).toBe("API_TOKEN=t\nCOUNTRIES_HOST=");
    expect(parseEnvironment("# comment\nAPI_TOKEN = a=b\r\nOTHER=x\nCOUNTRIES_HOST=https://h\n", names)).toEqual({
      API_TOKEN: "a=b",
      COUNTRIES_HOST: "https://h",
    });
  });
});

describe("running an endpoint with environment variables", () => {
  it("needs the variables that have neither a value nor a default", async () => {
    const { missingVariables } = await import("./model");
    const endpoint = {
      name: "env",
      url: "${HOST:https://h}/graphql",
      headers: { Authorization: "Bearer ${TOKEN}", "X-Team": "${TEAM}" },
    };
    expect(missingVariables(endpoint, {})).toEqual(["TOKEN", "TEAM"]);
    expect(missingVariables(endpoint, { TOKEN: "t" })).toEqual(["TEAM"]);
    expect(missingVariables(endpoint, { TOKEN: "t", TEAM: "a" })).toEqual([]);
    // An empty value counts as not set.
    expect(missingVariables(endpoint, { TOKEN: "", TEAM: "a" })).toEqual(["TOKEN"]);
  });

  it("shows sizes as IDEA does", async () => {
    const { formatSize } = await import("./model");
    expect(formatSize(286)).toBe("286 bytes");
    expect(formatSize(1741)).toBe("1.7 kb");
  });
});
