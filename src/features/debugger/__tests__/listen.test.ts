import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "@/bindings";
import type { LaunchConfig, RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";

const ipc = vi.hoisted(() => ({ runContainerXdebug: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
const session = vi.hoisted(() => ({ startSession: vi.fn(), stopSession: vi.fn() }));
vi.mock("../state", async (original) => ({ ...(await original<typeof import("../state")>()), ...session }));

const { listeningSession, togglePhpListening, XDEBUG_PORT } = await import("../listen");
const { useDebug } = await import("../state");

const ok = <T>(data: T) => Promise.resolve({ status: "ok", data });

function setProject(runTarget?: string) {
  useProject.setState({
    project: { root: "/p" } as never,
    settings: { languages: runTarget === undefined ? {} : { php: { runTarget } } } as unknown as Settings,
  });
}

/** The launch and run configuration the last start passed. */
function started(): { launch: LaunchConfig; runConfig: RunConfig } {
  const [launch, options] = session.startSession.mock.calls.at(-1)!;
  return { launch, runConfig: options.runConfig };
}

beforeEach(() => {
  vi.clearAllMocks();
  useDebug.setState({ sessions: {}, active: null });
});

describe("Listen for PHP Debug Connections", () => {
  it("starts php-debug listening on Xdebug's port, without a run configuration or a tool window", async () => {
    setProject();
    await togglePhpListening();
    const { launch, runConfig } = started();
    expect(launch.adapter).toBe("php-debug");
    expect(launch.request).toBe("launch");
    expect(JSON.parse(launch.extraJson!)).toMatchObject({ port: XDEBUG_PORT, pathMappings: {} });
    expect(runConfig).toMatchObject({ kind: "php-remote", debugAdapter: "php-debug" });
    expect(session.startSession.mock.calls[0]![1].show).toBeUndefined();
    expect(runConfig.openToolWindow).toBe(false);
    expect(ipc.runContainerXdebug).not.toHaveBeenCalled();
  });

  it("maps the folders a container run target mounts", async () => {
    setProject("compose");
    ipc.runContainerXdebug.mockReturnValue(ok({ port: 50123, mounts: [["/var/www/html", "/p"]] }));
    await togglePhpListening();
    expect(ipc.runContainerXdebug).toHaveBeenCalledWith("compose");
    const extra = JSON.parse(started().launch.extraJson!);
    // Xdebug in the container still connects to its usual port, not the free one.
    expect(extra).toMatchObject({ port: XDEBUG_PORT, pathMappings: { "/var/www/html": "/p" } });
  });

  it("listens without mappings when the run target is not a container", async () => {
    setProject("wsl");
    ipc.runContainerXdebug.mockReturnValue(
      Promise.resolve({ status: "error", error: { kind: "invalidInput", message: "not a container", data: null } }),
    );
    await togglePhpListening();
    expect(JSON.parse(started().launch.extraJson!).pathMappings).toEqual({});
  });

  it("stops the session that listens", async () => {
    setProject();
    await togglePhpListening();
    const runConfig = started().runConfig;
    useDebug.setState({
      sessions: { 7: { id: 7, status: "running", runConfig } as never, 8: { id: 8, status: "running" } as never },
    });
    expect(listeningSession()?.id).toBe(7);
    await togglePhpListening();
    expect(session.stopSession).toHaveBeenCalledWith(7);
    expect(session.startSession).toHaveBeenCalledTimes(1);
    // A finished listening session does not count.
    useDebug.setState({ sessions: { 7: { id: 7, status: "terminated", runConfig } as never } });
    expect(listeningSession()).toBeNull();
  });
});
