import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContainerPython } from "@/bindings";

const mocks = vi.hoisted(() => ({
  container: vi.fn(),
  refresh: vi.fn(),
  packages: vi.fn(),
  effective: vi.fn(),
  cancel: vi.fn(),
  distros: vi.fn(async () => ({ status: "ok", data: ["Ubuntu"] })),
  pythons: vi.fn(async () => ({ status: "ok", data: ["/usr/bin/python3"] })),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      sdkDetect: vi.fn(async () => ({ status: "ok", data: [] })),
      sdkContainerPython: mocks.container,
      sdkContainerPythonRefresh: mocks.refresh,
      sdkPythonPackages: mocks.packages,
      sdkPythonEffective: mocks.effective,
      cancelRequest: mocks.cancel,
      wslDistros: mocks.distros,
      sdkWslPythons: mocks.pythons,
      sdkPythonHatchEnvs: vi.fn(async () => ({ status: "ok", data: [] })),
    },
  };
});

const { PageContext } = await import("../components/context");
const { PythonInterpreterPage } = await import("../languages/PythonInterpreterPage");
const { interpreterTarget, targetChoices, useSdks } = await import("../languages/api");
const { DEFAULT_SETTINGS } = await import("../model/schema");
const { useSettingsDialog } = await import("../model/staging");
const { DEFAULT_RUN_TARGET } = await import("@/platform/remoteSettings");

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const SNAPSHOT: ContainerPython = {
  target: "web",
  name: "Compose web",
  version: "3.12.7",
  executable: "/usr/local/bin/python",
  image: "sha256:0123456789abcdef",
  folders: ["/cache/web/0123/fs/usr/local/lib/python3.12/site-packages"],
  packages: [
    { name: "Django", version: "5.1.3" },
    { name: "asgiref", version: "3.8.1" },
  ],
  stubsPython: null,
  updating: false,
};
const TARGETS = [
  { ...DEFAULT_RUN_TARGET, kind: "compose" as const, id: "web", name: "Compose web", service: "web" },
  { ...DEFAULT_RUN_TARGET, kind: "ssh" as const, id: "box", name: "Build box" },
];
const PYTHON_INTERPRETER_CONTEXT = { pageId: "python.interpreter", scope: "project" } as const;

function mount(interpreter: string, inherited = false) {
  const settings = structuredClone(DEFAULT_SETTINGS) as typeof DEFAULT_SETTINGS & Record<string, unknown>;
  settings.languages.python.interpreter = interpreter;
  settings.runTargets = TARGETS;
  const global = structuredClone(DEFAULT_SETTINGS) as typeof DEFAULT_SETTINGS & Record<string, unknown>;
  if (inherited) global.runTargets = TARGETS;
  useSettingsDialog.setState({ base: settings, globalBase: global, staged: {}, query: "" });
  render(
    <PageContext.Provider value={PYTHON_INTERPRETER_CONTEXT}>
      <PythonInterpreterPage />
    </PageContext.Provider>,
  );
}

beforeEach(() => {
  Object.assign(window, { __TAURI_INTERNALS__: { transformCallback: () => 1 } });
  useSdks.setState({ byKind: { python: [] }, loading: {}, errors: {} });
  mocks.container.mockResolvedValue(ok(SNAPSHOT));
  mocks.refresh.mockResolvedValue(ok(SNAPSHOT));
  mocks.effective.mockResolvedValue(ok(null));
  mocks.packages.mockResolvedValue(ok([]));
  mocks.cancel.mockResolvedValue(ok(null));
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("run target interpreter", () => {
  it("names Docker and Compose targets only", () => {
    expect(targetChoices(TARGETS)).toEqual([
      { value: "target:web", label: "Compose web", verbatim: true, detail: "Docker Compose service web" },
    ]);
    expect(interpreterTarget(" target:web ")).toBe("web");
    for (const local of ["", "target:", "/usr/bin/python3", null]) expect(interpreterTarget(local)).toBeNull();
  });

  it("lists the snapshot's packages read-only", async () => {
    mount("target:web");
    expect(await screen.findByText("Django")).toBeInTheDocument();
    expect(screen.getByText("Compose web — Python 3.12.7 · 0123456789ab")).toBeInTheDocument();
    expect(screen.getByText(/read-only here/)).toBeInTheDocument();
    for (const name of ["Install", "Uninstall", "Upgrade"]) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
    expect(mocks.packages).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Copy Libraries from the Container Again" }));
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
  });

  it("adds a WSL interpreter's run target to the IDE-wide list only", async () => {
    const { useProject } = await import("@/platform/project");
    useProject.setState({ project: { root: "/p" } } as never);
    mount("", true);
    fireEvent.click(screen.getByRole("button", { name: "Add Interpreter…" }));
    fireEvent.click(await screen.findByRole("button", { name: "WSL" }));
    await screen.findByPlaceholderText("/usr/bin/python3");
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    const staged = Object.values(useSettingsDialog.getState().staged) as {
      scope: string;
      key: string;
      value: unknown;
    }[];
    const targets = staged.filter((c) => c.key === "runTargets");
    expect(targets.map((c) => c.scope)).toEqual(["global"]);
    const added = (targets[0]?.value as { id: string }[] | undefined)?.at(-1);
    expect(added).toMatchObject({ kind: "wsl", distro: "Ubuntu", python: "/usr/bin/python3" });
    expect(staged.find((c) => c.key === "languages.python.interpreter")?.value).toBe(`target:${added?.id}`);
  });

  it("offers the container targets in the interpreter list", async () => {
    mount("");
    fireEvent.click(screen.getByRole("button", { name: "Python interpreter" }));
    expect(await screen.findByRole("option", { name: /Compose web/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Build box/ })).toBeNull();
    expect(mocks.container).not.toHaveBeenCalled();
  });
});

describe("newer versions", () => {
  const INSTALLED = [
    { name: "requests", version: "2.34.2" },
    { name: "six", version: "1.15.0" },
  ];
  const listing = (outdated: () => Promise<unknown>) =>
    mocks.packages.mockImplementation((_python: string, wantOutdated: boolean) =>
      wantOutdated ? outdated() : Promise.resolve(ok(INSTALLED)),
    );

  it("marks the packages that have a newer release once the list shows", async () => {
    mocks.effective.mockResolvedValue(ok("/p/.venv/bin/python"));
    listing(async () => ok([{ name: "six", version: "1.15.0", latestVersion: "1.17.0" }]));
    mount("");
    expect(await screen.findByTitle("Upgrade available: 1.17.0")).toHaveTextContent("1.17.0");
    expect(screen.getByRole("row", { name: "requests 2.34.2" })).toBeInTheDocument();
    expect(screen.getByRole("row", { name: "six 1.15.0 1.17.0" })).toBeInTheDocument();
    expect(mocks.packages.mock.calls.map((c) => c[1])).toEqual([false, true]);
  });

  it("keeps the list and says so when the check fails", async () => {
    mocks.effective.mockResolvedValue(ok("/p/.venv/bin/python"));
    listing(async () => ({ status: "error", error: { kind: "unavailable", message: "no network" } }));
    mount("");
    expect(await screen.findByText("Could not check for newer versions of the packages.")).toBeInTheDocument();
    expect(screen.getByText("six")).toBeInTheDocument();
  });

  it("cancels a check still running when the page closes", async () => {
    mocks.effective.mockResolvedValue(ok("/p/.venv/bin/python"));
    listing(() => new Promise(() => {}));
    mount("");
    expect(await screen.findByText("six")).toBeInTheDocument();
    await waitFor(() => expect(mocks.packages).toHaveBeenCalledTimes(2));
    expect(mocks.cancel).not.toHaveBeenCalled();
    cleanup();
    expect(mocks.cancel).toHaveBeenCalledTimes(1);
  });

  it("does not check a container interpreter", async () => {
    mount("target:web");
    expect(await screen.findByText("Django")).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Latest" })).toBeNull();
    expect(mocks.packages).not.toHaveBeenCalled();
  });
});

describe("missing interpreter", () => {
  it("reports the applied interpreter gone, not one chosen and not applied yet", async () => {
    const { stage } = await import("../model/staging");
    mocks.effective.mockResolvedValue(ok("/usr/bin/python3"));
    mount("/gone/bin/python");
    expect(await screen.findByRole("alert")).toHaveTextContent("no longer exists");
    // An environment just created, staged until Apply: the backend still resolves the old setting.
    stage("python.interpreter", "project", "languages.python.interpreter", "/p/.venv/bin/python");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
