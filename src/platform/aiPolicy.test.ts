import { afterEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ fsEntryKind: vi.fn() }));
vi.mock("./ipc", async (original) => {
  const real = await original<typeof import("./ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

const { aiDisabledReason, aiFeaturesEnabled, globalAiEnabled, installAiPolicy, noaiMarkerPath, useAiPolicy } =
  await import("./aiPolicy");
const { useProject } = await import("./project");
const { emitLocalIdeEvent } = await import("./ipc");

const settings = (enabled: boolean) => ({ ai: { enabled } }) as never;
const missing = { status: "error" as const, error: { kind: "internal" as const, message: "missing", data: null } };
const found = { status: "ok" as const, data: "file" as const };

afterEach(() => {
  vi.clearAllMocks();
  useAiPolicy.setState({ projectNoai: false });
  useProject.setState({ project: null, settings: null });
});

describe("AI policy precedence", () => {
  it("defaults the global switch to on", () => {
    expect(globalAiEnabled(null)).toBe(true);
    expect(globalAiEnabled(settings(true))).toBe(true);
    expect(globalAiEnabled(settings(false))).toBe(false);
    expect(aiFeaturesEnabled(settings(true), false)).toBe(true);
    expect(aiDisabledReason(settings(true), false)).toBeNull();
  });

  it("turns off globally and by project marker, and the global off wins over an on setting", () => {
    expect(aiFeaturesEnabled(settings(false), false)).toBe(false);
    expect(aiFeaturesEnabled(settings(true), true)).toBe(false);
    expect(aiFeaturesEnabled(settings(false), true)).toBe(false);
    expect(aiDisabledReason(settings(false), false)).toContain("Settings");
    expect(aiDisabledReason(settings(true), true)).toContain(".noai");
    expect(aiDisabledReason(settings(true), false)).toBeNull();
  });

  it("builds the marker path for POSIX and Windows roots", () => {
    expect(noaiMarkerPath("/projects/demo")).toBe("/projects/demo/.noai");
    expect(noaiMarkerPath("/projects/demo/")).toBe("/projects/demo/.noai");
    expect(noaiMarkerPath("C:\\work\\demo")).toBe("C:\\work\\demo\\.noai");
  });
});

describe("live .noai detection", () => {
  it("probes the project root and reacts to adding and removing the marker", async () => {
    useProject.setState({ project: { root: "/projects/demo" } as never, settings: settings(true) });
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
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: ["/projects/demo/.noai"] });
    await vi.waitFor(() => expect(useAiPolicy.getState().projectNoai).toBe(false));
    expect(aiFeaturesEnabled()).toBe(true);
    dispose();
  });
});
