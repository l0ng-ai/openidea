import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const log = vi.hoisted(() => ({ text: "", replyAfter: 0 }));
const ipc = vi.hoisted(() => ({
  runStart: vi.fn(() =>
    Promise.resolve({
      status: "ok" as const,
      data: { id: 9, configId: "c", name: "c", pid: 1, running: true, pty: false },
    }),
  ),
  // Answers like the backend: the text from `offset`, or the whole file once it is shorter than that.
  pluginRunLogTail: vi.fn(async (_plugin: string, _path: string, offset: number) => {
    const truncated = offset > log.text.length;
    const data = { content: log.text.slice(truncated ? 0 : offset), offset: log.text.length, truncated, exists: true };
    await new Promise((done) => setTimeout(done, log.replyAfter));
    return { status: "ok" as const, data };
  }),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

import type { RunConfig } from "@/platform/ipc";
import {
  PLUGIN_LOG_FILES_PARAM,
  provideNotificationService,
  provideToolWindowService,
  type ToolWindowService,
} from "@/workbench/contributions";
import { SessionPanel } from "./RunView";
import { resetRuns, startRun, type RunSession } from "./store";

const config: RunConfig = {
  id: "c",
  name: "Server",
  kind: "plugin:demo:server",
  command: "server",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
  params: { [PLUGIN_LOG_FILES_PARAM]: JSON.stringify([{ id: "server", title: "Server Log", path: "server.log" }]) },
};

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const shown = () => screen.queryAllByText(/^line \d$/).map((e) => e.textContent);

async function openLog() {
  const session: RunSession = { ...(await startRun(config))!, status: "running" };
  vi.useFakeTimers();
  const view = render(<SessionPanel session={session} />);
  fireEvent.click(screen.getByRole("tab", { name: "Server Log" }));
  return { finish: () => view.rerender(<SessionPanel session={{ ...session, status: "finished", exitCode: 0 }} />) };
}

beforeEach(() => {
  resetRuns();
  ipc.pluginRunLogTail.mockClear();
  provideToolWindowService({ show: vi.fn(), isVisible: () => true } as unknown as ToolWindowService);
  provideNotificationService({ notify: () => undefined });
});
afterEach(() => vi.useRealTimers());

describe("a plugin's log file in the Run tool window", () => {
  it("shows each line once when a read takes longer than the poll interval", async () => {
    log.text = "line 1\nline 2\n";
    log.replyAfter = 2000;
    await openLog();
    await wait(10_000);
    expect(shown()).toEqual(["line 1", "line 2"]);

    log.text += "line 3\n";
    await wait(10_000);
    expect(shown()).toEqual(["line 1", "line 2", "line 3"]);
  });

  it("reads the rest when the run ends during a slow read", async () => {
    log.text = "line 1\n";
    log.replyAfter = 2000;
    const { finish } = await openLog();
    await wait(500);
    log.text += "line 2\n";
    finish();
    await wait(10_000);
    expect(shown()).toEqual(["line 1", "line 2"]);
  });

  it("starts over when the file is truncated", async () => {
    log.text = "line 1\nline 2\n";
    log.replyAfter = 2000;
    await openLog();
    await wait(5000);
    log.text = "line 3\n";
    await wait(10_000);
    expect(shown()).toEqual(["line 3"]);
  });
});
