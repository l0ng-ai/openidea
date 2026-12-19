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
  { name: "several, dev", files: several, env: "dev", expected: "http://{{host}}/users" },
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
