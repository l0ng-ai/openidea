import { afterEach, describe, expect, it, vi } from "vitest";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { nodeEndpointsOf, nodeRouteIndex, registerNodeEndpointProvider } from "./routeIndex";

const scanSources = vi.spyOn(commands, "nodeRouteSources");
const readText = vi.spyOn(commands, "fsReadText");
const entryKind = vi.spyOn(commands, "fsEntryKind");
const readTexts = vi.spyOn(commands, "fsReadTexts");

const APP = `import express from "express";
import usersRouter from "./routes/users";
const app = express();
app.use("/api", usersRouter);
`;
const users = (path: string) => `import { Router } from "express";
const router = Router();
router.get("${path}", listUsers);
export default router;
`;

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  scanSources.mockReset();
  readText.mockReset();
  entryKind.mockReset();
  provideEditorService({} as EditorService);
  readTexts.mockReset();
  useProject.setState({ project: null });
});

const urls = async () => (await nodeRouteIndex("/p")).map((e) => `${e.method} ${e.url}`);
const changed = (kind: "created" | "modified" | "removed", path: string) =>
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], [kind]: [ipcPath(path)] });
const ok = (data: string) => ({ status: "ok" as const, data });
const missing = { status: "error" as const, error: { kind: "notFound", message: "no such file" } as never };

describe("the Node.js endpoint provider", () => {
  it("reads the project for a file only when it may declare a route", async () => {
    dispose = registerNodeEndpointProvider();
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        {
          path: ipcPath("/p/src/app.ts"),
          text: 'import express from "express";\nimport { addUsers } from "./users";\nconst app = express();\naddUsers(app);\n',
        },
      ],
    });
    readTexts.mockResolvedValue({ status: "ok", data: [] });
    expect(await nodeEndpointsOf("/p", ipcPath("/p/src/view.ts"), "export const a = [1].map(String);")).toEqual([]);
    expect(scanSources).not.toHaveBeenCalled();
    // On an app it is given, without naming the framework.
    const text = 'export function addUsers(app) {\n  app.get("/users", list);\n}\n';
    expect(await nodeEndpointsOf("/p", ipcPath("/p/src/users.ts"), text)).toMatchObject([
      { method: "GET", url: "/users" },
    ]);
  });

  it("scans once, then re-reads only changed JS/TS files and ignores node_modules, dist and build", async () => {
    dispose = registerNodeEndpointProvider();
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("/p/src/app.ts"), text: APP },
        { path: ipcPath("/p/src/routes/users.ts"), text: users("/users") },
        { path: ipcPath("/p/node_modules/express/index.js"), text: users("/ignored") },
        { path: ipcPath("/p/dist/app.js"), text: users("/ignored-dist") },
        { path: ipcPath("/p/build/app.js"), text: users("/ignored-build") },
      ],
    });
    expect(await urls()).toEqual(["GET /api/users"]);
    expect(scanSources).toHaveBeenCalledTimes(1);

    readText.mockResolvedValue(ok(users("/members")));
    changed("modified", "/p/src/routes/users.ts");
    expect(await urls()).toEqual(["GET /api/members"]);
    expect(readText).toHaveBeenCalledTimes(1);

    // Non-JS/TS files and build/package directories never trigger reads.
    for (const p of ["/p/README.md", "/p/node_modules/foo/a.js", "/p/dist/a.js", "/p/build/a.js"]) {
      changed("modified", p);
    }
    expect(await urls()).toEqual(["GET /api/members"]);
    expect(readText).toHaveBeenCalledTimes(1);

    // Removing a file drops its routes without rescanning the project.
    readText.mockResolvedValue(missing);
    changed("removed", "/p/src/routes/users.ts");
    expect(await urls()).toEqual([]);
    expect(scanSources).toHaveBeenCalledTimes(1);
  });

  it("drops a deleted file without reading the text an editor may still hold, also for a file importing it", async () => {
    provideEditorService({ openPaths: () => [path] } as unknown as EditorService);
    entryKind.mockResolvedValue({ status: "error", error: { kind: "notFound", message: "no such file" } as never });
    dispose = registerNodeEndpointProvider();
    const path = "/p/src/routes/users.ts";
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("/p/src/app.ts"), text: APP },
        { path: ipcPath(path), text: users("/users") },
      ],
    });
    expect(await urls()).toEqual(["GET /api/users"]);
    readText.mockResolvedValue(ok(users("/draft")));
    readTexts.mockImplementation(async (paths) => ({
      status: "ok",
      data: paths.map((p) => (p === ipcPath(path) ? users("/draft") : null)),
    }));
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [],
      modified: [],
      removed: ["/p/src/routes", "/p/src/routes/users.ts"].map(ipcPath),
    });
    expect(await urls()).toEqual([]);
    // So many changes at once that the project is scanned again.
    scanSources.mockResolvedValue({ status: "ok", data: [{ path: ipcPath("/p/src/app.ts"), text: APP }] });
    const others = Array.from({ length: 51 }, (_, i) => ipcPath(`/p/other/f${i}.ts`));
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: others, removed: [] });
    expect(await urls()).toEqual([]);
    expect(scanSources).toHaveBeenCalledTimes(2);
    expect(readText).not.toHaveBeenCalled();

    // The file is back and no event said so (its folder was detached meanwhile): the next scan finds it.
    entryKind.mockResolvedValue({ status: "ok", data: "file" });
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: others, removed: [] });
    expect(await urls()).toEqual(["GET /api/draft"]);
  });

  it("loads referenced relative imports in batches for constants and plain-JS Fastify plugins while skipping unrelated imports", async () => {
    dispose = registerNodeEndpointProvider();
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        {
          path: ipcPath("/p/src/server.ts"),
          text: `import Fastify from "fastify";
import { PREFIX } from "./config";
import itemsPlugin from "./plugins/items";
import { logger } from "./logger";
import "./styles.css";
const app = Fastify();
app.register(itemsPlugin, { prefix: PREFIX });
`,
        },
      ],
    });
    const configPath = ipcPath("/p/src/config.ts");
    const pluginPath = ipcPath("/p/src/plugins/items.js");
    readTexts.mockImplementation(async (paths) => ({
      status: "ok",
      data: paths.map((p) => {
        if (p === configPath) return 'export const PREFIX = "/v1";\n';
        if (p === pluginPath) return 'export default async function (f) {\n  f.get("/items", listItems);\n}\n';
        return null;
      }),
    }));

    expect(await urls()).toEqual(["GET /v1/items"]);
    // Batched in one IPC call, never probing unrelated `./logger` or `./styles.css`.
    expect(readTexts).toHaveBeenCalledTimes(1);
    const probed = readTexts.mock.calls[0]![0];
    expect(probed.some((p) => p.includes("logger") || p.includes("styles.css"))).toBe(false);

    expect(await urls()).toEqual(["GET /v1/items"]);
    expect(readTexts).toHaveBeenCalledTimes(1);

    // Editing the auxiliary constant file refreshes the mounted prefix.
    readText.mockImplementation(async (path) => (path === configPath ? ok('export const PREFIX = "/v2";\n') : missing));
    changed("modified", configPath);
    expect(await urls()).toEqual(["GET /v2/items"]);
  });

  it("skips IPC in Restricted Mode and keeps gutterMemo warm across unrelated file saves", async () => {
    dispose = registerNodeEndpointProvider();
    useProject.setState({ project: { root: "/p", name: "p", trusted: false, settings: {}, isGit: false } });
    expect(await nodeRouteIndex("/p")).toEqual([]);
    expect(await nodeEndpointsOf("/p", ipcPath("/p/src/app.ts"), APP)).toEqual([]);
    expect(scanSources).not.toHaveBeenCalled();

    useProject.setState({ project: { root: "/p", name: "p", trusted: true, settings: {}, isGit: false } });
    scanSources.mockResolvedValue({
      status: "ok",
      data: [{ path: ipcPath("/p/src/app.ts"), text: APP }],
    });
    readTexts.mockResolvedValue({ status: "ok", data: [] });

    const edited = `\n${users("/users/:id")}`;
    const first = await nodeEndpointsOf("/p", ipcPath("/p/src/routes/users.ts"), edited);
    expect(first.map((e) => e.url)).toEqual(["/api/users/{id}"]);

    // Opening or saving an unrelated non-route file keeps gutterMemo warm and returns [] immediately.
    expect(await nodeEndpointsOf("/p", ipcPath("/p/src/ui/Button.tsx"), "export const Button = () => <div/>;")).toEqual(
      [],
    );
    readText.mockResolvedValue(ok("export const x = 1;\n"));
    changed("modified", "/p/src/ui/Button.tsx");
    const afterUnrelated = await nodeEndpointsOf("/p", ipcPath("/p/src/routes/users.ts"), edited);
    expect(afterUnrelated).toBe(first);
  });

  it("serves live editor gutter routes with mounted prefixes and memoizes until text or project files change", async () => {
    dispose = registerNodeEndpointProvider();
    scanSources.mockResolvedValue({
      status: "ok",
      data: [{ path: ipcPath("/p/src/app.ts"), text: APP }],
    });
    readTexts.mockResolvedValue({ status: "ok", data: [] });
    const edited = `\n${users("/users/:id")}`;
    const first = await nodeEndpointsOf("/p", ipcPath("/p/src/routes/users.ts"), edited);
    expect(first.map((e) => `${e.method} ${e.url} ${e.line}`)).toEqual(["GET /api/users/{id} 3"]);
    expect(await nodeEndpointsOf("/p", ipcPath("/p/dist/users.ts"), edited)).toEqual([]);

    const second = await nodeEndpointsOf("/p", ipcPath("/p/src/routes/users.ts"), edited);
    expect(second).toBe(first);

    readText.mockResolvedValue(ok(APP.replace("/api", "/v2")));
    changed("modified", "/p/src/app.ts");
    const third = await nodeEndpointsOf("/p", ipcPath("/p/src/routes/users.ts"), edited);
    expect(third.map((e) => e.url)).toEqual(["/v2/users/{id}"]);
  });

  it("keeps edits arriving while the initial scan is still in flight", async () => {
    dispose = registerNodeEndpointProvider();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    scanSources.mockImplementation(async () => {
      await gate;
      return {
        status: "ok",
        data: [
          { path: ipcPath("/p/src/app.ts"), text: APP },
          { path: ipcPath("/p/src/routes/users.ts"), text: users("/old") },
        ],
      };
    });
    readText.mockResolvedValue(ok(users("/new")));

    const pendingIndex = urls();
    changed("modified", "/p/src/routes/users.ts");
    release();
    expect(await pendingIndex).toEqual(["GET /api/new"]);
  });

  it("discards stale fsReadTexts batch results when fsChanged modifies an auxiliary file in flight", async () => {
    dispose = registerNodeEndpointProvider();
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        {
          path: ipcPath("/p/src/server.ts"),
          text: `import Fastify from "fastify";
import { PREFIX } from "./config";
const app = Fastify();
app.register(async (f) => { f.get("/items", listItems); }, { prefix: PREFIX });
`,
        },
      ],
    });
    const configPath = ipcPath("/p/src/config.ts");
    let releaseBatch!: () => void;
    const batchGate = new Promise<void>((resolve) => (releaseBatch = resolve));
    readTexts.mockImplementationOnce(async (paths) => {
      await batchGate;
      return { status: "ok", data: paths.map((p) => (p === configPath ? 'export const PREFIX = "/v1";\n' : null)) };
    });
    readText.mockImplementation(async (p) => (p === configPath ? ok('export const PREFIX = "/v2";\n') : missing));

    const first = urls();
    await vi.waitFor(() => expect(readTexts).toHaveBeenCalledTimes(1));
    // File changes to `/v2` while the slower `fsReadTexts` batch still holds `/v1`.
    changed("modified", configPath);
    const second = urls();
    releaseBatch();
    await first;
    expect(await second).toEqual(["GET /v2/items"]);
    expect(await urls()).toEqual(["GET /v2/items"]);
  });
});
