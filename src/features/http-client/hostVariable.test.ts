import { beforeEach, describe, expect, it, vi } from "vitest";
import { commands } from "@/platform/ipc";
import type { EndpointEntry } from "@/workbench/contributions";
import { endpointRequest } from "./endpoints";
import { applyHostVariable } from "./hostVariable";
import { useHttpClient } from "./store";

const PUBLIC = "/p/http-client.env.json";
const PRIVATE = "/p/http-client.private.env.json";
const SCRATCH = "/data/scratches/generated-requests.http";
const HOST = "http://localhost:8080";

vi.mock("@/platform/scratchesDir", () => ({ scratchesDir: async () => "/data/scratches" }));

const ok = <T>(data: T) => ({ status: "ok" as const, data });

let files: Record<string, string> = {};

const environments = (path: string): Record<string, Record<string, unknown>> => {
  try {
    return JSON.parse(files[path] ?? "{}");
  } catch {
    return {};
  }
};

beforeEach(() => {
  useHttpClient.setState({ envByFile: {} });
  vi.spyOn(commands, "fsReadText").mockImplementation(async (path) => {
    const text = files[path as string];
    if (text === undefined) throw new Error("not found");
    return ok(text);
  });
  vi.spyOn(commands, "httpEnvironments").mockImplementation(async () => ok(["dev", "prod"]));
  // The backend's order: private then public `env`, then private then public `$shared`.
  vi.spyOn(commands, "httpVariableDefinitions").mockImplementation(async (_, name, env) => {
    for (const key of [env!, "$shared"])
      for (const path of [PRIVATE, PUBLIC])
        if (environments(path)[key]?.[name] !== undefined) return ok([{ path, range: null as never }]);
    return ok([]);
  });
});

const json = (value: unknown) => JSON.stringify(value);
const shared = (variables: Record<string, string>) => ({ [PUBLIC]: json({ $shared: variables }) });
const several = {
  [PUBLIC]: json({ dev: { host: "localhost:9000" }, prod: { host: "https://api.example.com" } }),
};

interface Case {
  name: string;
  files: Record<string, string>;
  env?: string;
  host?: string;
  expected: string;
}

const cases: Case[] = [
  { name: "public file", files: shared({ host: "localhost:9000" }), expected: "http://{{host}}/users" },
  { name: "another name", files: shared({ baseUrl: "localhost:9000" }), expected: "http://{{baseUrl}}/users" },
  {
    name: "private file only",
    files: { [PRIVATE]: json({ dev: { host: "secret.internal" } }) },
    env: "dev",
    expected: "http://{{host}}/users",
  },
  { name: "absent", files: shared({ token: "x" }), expected: `${HOST}/users` },
  { name: "no environment files", files: {}, expected: `${HOST}/users` },
  { name: "value with scheme", files: shared({ host: "https://api.example.com" }), expected: "{{host}}/users" },
  { name: "trailing slash", files: shared({ host: "localhost:9000/" }), expected: "http://{{host}}users" },
  { name: "scheme and slash", files: shared({ host: "https://api.example.com/" }), expected: "{{host}}users" },
  { name: "several, dev (prod has a scheme)", files: several, env: "dev", expected: "{{host}}/users" },
  { name: "several, prod", files: several, env: "prod", expected: "{{host}}/users" },
  { name: "several, none selected", files: several, expected: `${HOST}/users` },
  {
    name: "private over public",
    files: { ...several, [PRIVATE]: json({ dev: { host: "https://private.example.com" } }) },
    env: "dev",
    expected: "{{host}}/users",
  },
  {
    name: "nested variable",
    files: shared({ host: "{{server}}", server: "https://api.example.com" }),
    expected: "{{host}}/users",
  },
  {
    name: "file variable over $shared",
    files: { ...shared({ host: "localhost:9000" }), [SCRATCH]: "@host = https://api.example.com\n" },
    expected: "{{host}}/users",
  },
  { name: "invalid JSON", files: { [PUBLIC]: '{ "$shared": { "host": ' }, expected: `${HOST}/users` },
  {
    name: "context path kept",
    files: shared({ host: "localhost:9000" }),
    host: `${HOST}/shop`,
    expected: "http://{{host}}/shop/users",
  },
  {
    name: "context path in the value",
    files: shared({ host: "https://api.example.com/shop/" }),
    host: `${HOST}/shop`,
    expected: "{{host}}users",
  },
  {
    name: "host named like the context path",
    files: shared({ host: "http://shop" }),
    host: `${HOST}/shop`,
    expected: "{{host}}/shop/users",
  },
  {
    name: "context path after a trailing slash",
    files: shared({ host: "localhost:9000/" }),
    host: `${HOST}/shop`,
    expected: "http://{{host}}shop/users",
  },
];

describe("generated request host", () => {
  it.each(cases)("$name", async (c) => {
    files = c.files;
    if (c.env) useHttpClient.setState({ envByFile: { [SCRATCH]: c.env } });
    const host = c.host ?? HOST;
    await expect(applyHostVariable([`### users\nGET ${host}/users\n`], host)).resolves.toEqual([
      `### users\nGET ${c.expected}\n`,
    ]);
  });

  /** The URL a run in `env` sends: the value substituted, `http://` added to a bare address. */
  const sent = (block: string, env: string) => {
    const url = block
      .split(" ")
      .at(-1)!
      .trim()
      .replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
        for (const key of [env, "$shared"])
          for (const path of [PRIVATE, PUBLIC]) {
            const value = environments(path)[key]?.[name];
            if (typeof value === "string") return value;
          }
        return `{{${name}}}`;
      });
    return url.includes("://") ? url : `http://${url}`;
  };

  const switches: [string, Record<string, string>, string?][] = [
    ["no scheme to scheme", { dev: "localhost:9000", prod: "https://api.example.com" }],
    ["scheme to no scheme", { dev: "https://api.example.com", prod: "localhost:9000" }],
    ["all without a scheme", { dev: "localhost:9000", prod: "api.internal" }],
    ["slash to no slash", { dev: "localhost:9000/", prod: "api.internal" }],
    ["all with a slash", { dev: "localhost:9000/", prod: "https://api.example.com/" }],
    ["context path in one value", { dev: "localhost:9000", prod: "https://api.example.com/shop" }, "/shop"],
    ["https default, mixed schemes", { dev: "localhost:9000", prod: "http://api.internal" }, "https"],
    ["$shared differs from an environment", { $shared: "localhost:9000", prod: "https://api.example.com" }],
  ];

  it.each(switches)("survives switching environments: %s", async (_, values, option) => {
    const context = option?.startsWith("/") ? option : "";
    const host = option === "https" ? "https://localhost:7001" : `${HOST}${context}`;
    files = { [PUBLIC]: json(Object.fromEntries(Object.entries(values).map(([env, v]) => [env, { host: v }]))) };
    vi.mocked(commands.httpEnvironments).mockImplementation(async () => ok(["dev", "prod"]));
    for (const generatedIn of ["dev", "prod"]) {
      useHttpClient.setState({ envByFile: { [SCRATCH]: generatedIn } });
      // oxlint-disable-next-line no-await-in-loop -- the selection changes between runs
      const [block] = await applyHostVariable([`GET ${host}/users\n`], host);
      // Literal when no text fits every environment.
      if (!block!.includes("{{")) {
        expect(block).toBe(`GET ${host}/users\n`);
        continue;
      }
      for (const env of ["dev", "prod"]) {
        const value = (values[env] ?? values.$shared)!;
        const origin = value.includes("://") ? value : `${option === "https" ? "https" : "http"}://${value}`;
        const base = origin.replace(/\/+$/, "");
        expect(sent(block!, env)).toBe(`${base}${base.endsWith(context) ? "" : context}/users`);
      }
    }
  });

  const route: EndpointEntry = {
    method: "GET",
    url: "/users",
    framework: "ASP.NET Core",
    controller: "",
    methodName: "",
    path: "/p/Controllers/UsersController.cs",
    rel: "",
    line: 0,
    col: 0,
  };

  it("uses the implicit default profile only for Spring endpoints", async () => {
    files = {
      "/p/src/main/resources/application.properties": "server.port=7000\nserver.servlet.context-path=/api",
      "/p/src/main/resources/application-default.yml": "server:\n  port: 8000",
    };
    const spring = { ...route, framework: undefined, path: "/p/src/main/java/Users.java" };
    await expect(endpointRequest(spring)).resolves.toContain("GET http://localhost:8000/api/users");
    const base = "GET http://localhost:7000/api/users";
    await expect(endpointRequest({ ...spring, framework: "JAX-RS" })).resolves.toContain(base);
    await expect(endpointRequest({ ...spring, framework: "Micronaut" })).resolves.toContain(base);
    await expect(endpointRequest({ ...spring, pluginId: "demo" })).resolves.toContain(base);
  });

  it("keeps the ASP.NET default, and its scheme with a variable", async () => {
    files = {};
    await expect(endpointRequest(route)).resolves.toContain("GET http://localhost:5000/users");
    files = {
      "/p/Controllers/Properties/launchSettings.json": json({
        profiles: { app: { commandName: "Project", applicationUrl: "https://localhost:7001" } },
      }),
    };
    await expect(endpointRequest(route)).resolves.toContain("GET https://localhost:7001/users");
    Object.assign(files, shared({ host: "localhost:9000" }));
    await expect(endpointRequest(route)).resolves.toContain("GET https://{{host}}/users");
  });
});
