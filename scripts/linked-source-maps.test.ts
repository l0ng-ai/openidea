import { createServer, type ViteDevServer } from "vite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { linkedSourceMapsPlugin, linkSourceMap } from "./linked-source-maps.ts";

const INLINED = "\n//# sourceMappingURL=data:application/json;base64,e30=";

it("replaces an inlined map with a link", () => {
  expect(linkSourceMap(`a();${INLINED}`, "/a.ts")).toBe("a();\n//# sourceMappingURL=/a.ts?source-map");
  expect(linkSourceMap(`a();${INLINED}\n`, "/a.ts?t=1")).toBe("a();\n//# sourceMappingURL=/a.ts?t=1&source-map");
});

it("leaves other scripts as they are", () => {
  for (const code of ["a();", "a();\n//# sourceMappingURL=a.js.map", `a();${INLINED}\nb();`])
    expect(linkSourceMap(code, "/a.ts")).toBe(code);
});

let root: string;
let server: ViteDevServer;
let base: string;
beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "linked-maps-"));
  writeFileSync(path.join(root, "a.ts"), "export const a: number = 1;\n");
  server = await createServer({
    root,
    configFile: false,
    logLevel: "silent",
    server: { port: 0, host: "127.0.0.1", ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    plugins: [linkedSourceMapsPlugin()],
  });
  await server.listen();
  const address = server.httpServer!.address();
  base = `http://127.0.0.1:${typeof address === "object" ? address!.port : 0}`;
});
afterAll(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

it("serves the script with a link, and its map there", async () => {
  const code = await (await fetch(`${base}/a.ts`)).text();
  const link = /sourceMappingURL=(\S+)$/.exec(code)?.[1];
  expect(link).toBe("/a.ts?source-map");
  const map = (await (await fetch(base + link)).json()) as { sourcesContent: string[] };
  expect(map.sourcesContent).toEqual(["export const a: number = 1;\n"]);
});

it("keeps a cached script with a link, but not one cached with an inlined map", async () => {
  const etag = (await fetch(`${base}/a.ts`)).headers.get("etag")!;
  expect(etag).toMatch(/-linked"$/);
  const status = async (tag: string) => (await fetch(`${base}/a.ts`, { headers: { "if-none-match": tag } })).status;
  expect(await status(etag)).toBe(304);
  expect(await status(etag.replace("-linked", ""))).toBe(200);
});
