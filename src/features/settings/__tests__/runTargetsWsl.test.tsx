import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { distros } = vi.hoisted(() => ({ distros: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, wslDistros: distros } };
});

const { PageContext } = await import("../components/context");
const { RunTargetsEditor } = await import("../pages/RunTargetsBody");
const { useSettingsDialog } = await import("../model/staging");
const { DEFAULT_SETTINGS } = await import("../model/schema");
const { DEFAULT_RUN_TARGET, validateRunTargets } = await import("@/platform/remoteSettings");

const PAGE_CONTEXT = { pageId: "build.runTargets", scope: "global" } as const;

function mount(targets: unknown[]) {
  const settings = structuredClone(DEFAULT_SETTINGS) as typeof DEFAULT_SETTINGS & Record<string, unknown>;
  settings.runTargets = targets as typeof settings.runTargets;
  useSettingsDialog.setState({ base: structuredClone(settings), globalBase: settings, staged: {}, query: "" });
  render(
    <PageContext.Provider value={PAGE_CONTEXT}>
      <RunTargetsEditor />
    </PageContext.Provider>,
  );
}

const typeOptions = () => {
  fireEvent.click(screen.getByRole("button", { name: "Type" }));
  return screen.getAllByRole("option").map((o) => o.textContent);
};

beforeEach(() => {
  Object.assign(window, { __TAURI_INTERNALS__: { transformCallback: () => 1 } });
});
afterEach(() => {
  cleanup();
  distros.mockReset();
});

describe("WSL run targets", () => {
  it("are offered only when WSL has distributions", async () => {
    distros.mockResolvedValue({ status: "ok", data: [] });
    mount([{ ...DEFAULT_RUN_TARGET, id: "box", name: "Box" }]);
    await waitFor(() => expect(distros).toHaveBeenCalled());
    expect(typeOptions()).not.toContain("WSL");
  });

  it("pick the first distribution and show its fields", async () => {
    distros.mockResolvedValue({ status: "ok", data: ["Ubuntu-24.04", "Debian"] });
    mount([{ ...DEFAULT_RUN_TARGET, id: "box", name: "Box" }]);
    await waitFor(() => expect(typeOptions()).toContain("WSL"));
    fireEvent.click(screen.getByRole("option", { name: "WSL" }));
    expect(await screen.findByRole("button", { name: "WSL distribution" })).toHaveTextContent("Ubuntu-24.04");
    expect(screen.getByRole("textbox", { name: "Project folder in WSL" })).toHaveValue("");
    const staged = useSettingsDialog.getState().staged as Record<string, unknown>;
    expect(JSON.stringify(staged)).toContain('"distro":"Ubuntu-24.04"');
  });

  it("keep a distribution that is no longer installed", async () => {
    distros.mockResolvedValue({ status: "ok", data: [] });
    mount([{ ...DEFAULT_RUN_TARGET, kind: "wsl", id: "w", name: "W", distro: "Old" }]);
    expect(await screen.findByRole("button", { name: "WSL distribution" })).toHaveTextContent("Old (missing)");
    expect(typeOptions()).toContain("WSL");
  });

  it("are read back from settings", () => {
    expect(validateRunTargets([{ kind: "wsl", id: "w", distro: "Ubuntu", projectRoot: "/c/p" }])[0]).toMatchObject({
      kind: "wsl",
      distro: "Ubuntu",
      projectRoot: "/c/p",
    });
  });
});
