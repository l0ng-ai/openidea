import { afterEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ fsEntryKind: vi.fn() }));
vi.mock("./ipc", async (original) => {
  const real = await original<typeof import("./ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

const { aiFeaturesEnabled, installAiPolicy, NOAI_CHANGED_KEY, noaiMarkerPath, useAiPolicy } =
  await import("./aiPolicy");
const { useProject } = await import("./project");
const { emitLocalIdeEvent } = await import("./ipc");

const missing = { status: "error" as const, error: { kind: "internal" as const, message: "missing", data: null } };
const found = { status: "ok" as const, data: "file" as const };

afterEach(() => {
  vi.clearAllMocks();
  useAiPolicy.setState({ projectNoai: false });
  useProject.setState({ project: null });
});

describe("AI policy", () => {
  it("turns AI features off only for a project with the .noai marker", () => {
    expect(aiFeaturesEnabled(false)).toBe(true);
    expect(aiFeaturesEnabled(true)).toBe(false);
  });

  it("builds the marker path for POSIX and Windows roots", () => {
    expect(noaiMarkerPath("/projects/demo")).toBe("/projects/demo/.noai");
    expect(noaiMarkerPath("/projects/demo/")).toBe("/projects/demo/.noai");
    expect(noaiMarkerPath("C:\\work\\demo")).toBe("C:\\work\\demo\\.noai");
  });
});

describe("live .noai detection", () => {
  it("probes the project root and reacts to adding and removing the marker", async () => {
    useProject.setState({ project: { root: "/projects/demo" } as never });
    ipc.fsEntryKind.mockResolvedValue(missing);
    const dispose = installAiPolicy();
    await vi.waitFor(() => expect(ipc.fsEntryKind).toHaveBeenCalledWith("/projects/demo/.noai"));
    await vi.waitFor(() => expect(useAiPolicy.getState().projectNoai).toBe(false));
    expect(aiFeaturesEnabled()).toBe(true);

    ipc.fsEntryKind.mockResolvedValue(found);
    emitLocalIdeEvent({ type: "fsChanged", created: ["/projects/demo/.noai"], modified: [], removed: [] });
    await vi.waitFor(() => expect(useAiPolicy.getState().projectNoai).toBe(true));
    expect(aiFeaturesEnabled()).toBe(false);

    ipc.fsEntryKind.mockResolvedValue(missing);
    emitLocalIdeEvent({ type: "settingsChanged", key: NOAI_CHANGED_KEY });
    await vi.waitFor(() => expect(useAiPolicy.getState().projectNoai).toBe(false));
    expect(aiFeaturesEnabled()).toBe(true);
    dispose();
  });
});
