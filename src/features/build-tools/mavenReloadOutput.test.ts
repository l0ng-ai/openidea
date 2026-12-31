import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BuildModel, ProjectInfo } from "@/bindings";
import { useProject } from "@/platform/project";
import { resetBuild, syncTool, useBuild } from "./store";
import { useSyncLog } from "./syncLog";

const roots = ["/ws/a", "/ws/b", "/ws/c"];
const model = {
  gradle: [],
  maven: {
    syncedAt: 1,
    stale: false,
    syncError: null,
    profiles: [],
    projects: roots.map((projectRoot) => ({ projectRoot })),
  },
} as unknown as BuildModel;

/** The callbacks of the page: Tauri drops what it sends to one that is no longer registered. */
const callbacks = new Map<number, (payload: unknown) => void>();
/** The member whose last messages arrive only after the next member's sync started. */
let slow: string | null;
/** The progress shown at the end of each request, and after late messages arrived. */
let shown: (string | undefined)[];

beforeEach(() => {
  let next = 1;
  let late: (() => void) | null = null;
  slow = null;
  shown = [];
  const note = () => shown.push(useBuild.getState().syncing.maven?.message);
  vi.stubGlobal("__TAURI_INTERNALS__", {
    transformCallback: (callback: (payload: unknown) => void) => {
      callbacks.set(next, callback);
      return next++;
    },
    unregisterCallback: (id: number) => callbacks.delete(id),
    async invoke(command: string, args: { buildDir: string; onProgress: { id: number } }) {
      if (command === "run_configs") return [];
      if (command !== "build_sync") return null;
      let index = 0;
      const send = (payload: object) => callbacks.get(args.onProgress.id)?.({ index: index++, ...payload });
      const progress = (message: string, line: string | null = null) =>
        send({ message: { fraction: null, build: null, event: null, message, line } });
      progress(`Reading ${args.buildDir}`);
      if (late) {
        late();
        late = null;
        note();
      }
      const rest = () => {
        progress("", `output of ${args.buildDir}`);
        progress(`Downloading for ${args.buildDir}`);
        // The backend's channel is dropped when the command returns.
        send({ end: true });
      };
      if (args.buildDir === slow) late = rest;
      else rest();
      note();
      return model;
    },
  });
  useProject.setState({
    project: { root: "/ws", trusted: true, workspace: { version: 1, name: "ws", projects: roots } } as ProjectInfo,
  });
  useBuild.setState({ root: "/ws", model });
});

afterEach(() => {
  resetBuild();
  callbacks.clear();
  vi.unstubAllGlobals();
});

const output = () => useSyncLog.getState().logs.maven?.lines.map((line) => line.text);

it("shows the output and progress of every workspace member when all Maven projects are reloaded", async () => {
  await syncTool("maven");
  expect(output()).toEqual(roots.map((root) => `output of ${root}`));
  expect(shown).toEqual(roots.map((root) => `Downloading for ${root}`));
  // Every member's channel ended.
  expect(callbacks.size).toBe(0);
});

it("keeps the progress of the member that syncs when the previous one's messages arrive late", async () => {
  slow = "/ws/b";
  await syncTool("maven");
  expect(output()).toEqual(roots.map((root) => `output of ${root}`));
  expect(shown).toEqual(["Downloading for /ws/a", "Reading /ws/b", "Reading /ws/c", "Downloading for /ws/c"]);
});
