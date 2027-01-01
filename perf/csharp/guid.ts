import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Server } from "../../smoke/server.ts";
import { median } from "../lib/stats.ts";
import { relativePath, type OpenideaServerTool } from "./tools.ts";
import type { TargetSpec, TrialMetrics } from "./types.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitForTasksIdle(active: Set<number>, timeoutMs = 30_000) {
  const deadline = performance.now() + timeoutMs;
  let quietSince = performance.now();
  for (;;) {
    if (active.size === 0) {
      if (performance.now() - quietSince >= 200) return;
    } else {
      quietSince = performance.now();
    }
    if (performance.now() >= deadline) throw new Error(`project tasks did not settle within ${timeoutMs} ms`);
    // oxlint-disable-next-line no-await-in-loop -- sequential idle poll; concurrent probes would keep the server busy
    await sleep(50);
  }
}

export interface GuidTrialResult {
  metrics: TrialMetrics;
  guidLatenciesMs: number[];
  checks: Record<string, boolean | string>;
}

const GUID_REPEATS = 5;

export async function measureGuidTrial(options: {
  server: OpenideaServerTool;
  target: TargetSpec;
  root: string;
}): Promise<GuidTrialResult> {
  const { server: tool, target, root } = options;
  const repeats = GUID_REPEATS;
  const home = mkdtempSync(join(tmpdir(), "openidea-csharp-guid-"));
  const previous = process.env.OPENIDEA_SERVER;
  process.env.OPENIDEA_SERVER = tool.command;
  let server: Server | null = null;
  try {
    server = await Server.start(home);
    const activeTasks = new Set<number>();
    server.onEvent = (_window, raw) => {
      const event = raw as { type?: string; id?: number; done?: boolean };
      if (event.type !== "task" || typeof event.id !== "number") return;
      if (event.done) activeTasks.delete(event.id);
      else activeTasks.add(event.id);
    };
    await server.invoke("project_trust_set", { path: root, trusted: true, folder: false });
    await server.invoke("open_project", { path: root });
    await waitForTasksIdle(activeTasks);

    const document = (await server.invoke("doc_open", { path: join(root, target.guid.docFile) })) as { id: number };
    const latencies: number[] = [];
    for (let index = 0; index < repeats; index++) {
      const started = performance.now();
      // oxlint-disable-next-line no-await-in-loop -- first and follow-up lookups are timed one after another
      const result = await server.invoke("lsp_goto", {
        doc: document.id,
        pos: { line: target.guid.position.line, col: target.guid.position.character },
        kind: "definition",
        exact: null,
      });
      latencies.push(performance.now() - started);
      const locations = Array.isArray(result) ? (result as Array<{ path?: unknown }>) : [];
      const paths = locations
        .map((location) => (typeof location.path === "string" ? location.path : null))
        .filter((path): path is string => path !== null)
        .map((path) => relativePath(root, path));
      if (!paths.includes(target.guid.expectedFile)) {
        throw new Error(
          `GUID definition resolved to ${paths.join(", ") || "nothing"}, expected ${target.guid.expectedFile}`,
        );
      }
    }
    return {
      metrics: {
        guidDefinitionFirstMs: latencies[0]!,
        guidDefinitionWarmMs: median(latencies.slice(1)),
      },
      guidLatenciesMs: latencies,
      checks: { guidDefinition: target.guid.expectedFile },
    };
  } finally {
    try {
      await server?.close();
    } finally {
      if (previous === undefined) delete process.env.OPENIDEA_SERVER;
      else process.env.OPENIDEA_SERVER = previous;
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}
