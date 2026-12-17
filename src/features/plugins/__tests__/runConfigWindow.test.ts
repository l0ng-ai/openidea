import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  logError: vi.fn(),
  refreshPlugins: vi.fn(async () => {}),
  listeners: new Set<(event: { type: string }) => void>(),
}));

vi.mock("@/platform/errorLog", () => ({
  logError: mocks.logError,
}));

vi.mock("../backend", () => ({
  pluginsBackend: () => ({
    onEvent: (fn: (event: { type: string }) => void) => {
      mocks.listeners.add(fn);
      return () => mocks.listeners.delete(fn);
    },
  }),
}));

vi.mock("../store", () => ({
  refreshPlugins: mocks.refreshPlugins,
  setActivePluginTheme: vi.fn(),
}));

vi.mock("../projection", () => ({
  defineUiPoint: () => () => {},
}));

vi.mock("../runTargets", () => ({
  refreshRunTargets: vi.fn(async () => {}),
  startRunTargets: () => () => {},
}));

vi.mock("../themeRuntime", () => ({
  syncPluginProjection: () => () => {},
  trackPluginTheme: () => () => {},
}));

vi.mock("../iconThemes", () => ({
  trackIconTheme: () => () => {},
}));

vi.mock("../views/runConfigForm", () => ({
  projectRunConfigType: vi.fn(),
}));

import { activateRunConfigPlugins } from "../runConfigWindow";

describe("activateRunConfigPlugins", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.logError.mockClear();
    mocks.refreshPlugins.mockReset();
    mocks.refreshPlugins.mockResolvedValue(undefined);
    mocks.listeners.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("logs refreshPlugins failures on activation and debounced commandsChanged events", async () => {
    const err = new Error("plugin list unavailable");
    mocks.refreshPlugins.mockRejectedValue(err);

    const dispose = activateRunConfigPlugins();
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.logError).toHaveBeenCalledWith("cannot refresh run configuration plugins", err);

    mocks.logError.mockClear();
    for (const listener of mocks.listeners) listener({ type: "commandsChanged" });
    await vi.advanceTimersByTimeAsync(30);
    expect(mocks.logError).toHaveBeenCalledWith("cannot refresh run configuration plugins", err);

    dispose();
  });
});
