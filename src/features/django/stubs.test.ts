import { beforeEach, expect, it, vi } from "vitest";

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const ipc = vi.hoisted(() => ({
  packages: ["django"] as string[],
  envFiles: ["/p/.venv/pyvenv.cfg"] as string[],
  pip: vi.fn(),
  restart: vi.fn(),
  notify: vi.fn(),
  gate: null as null | Promise<void>,
  /** Per interpreter: holds its package list back. */
  gates: {} as Record<string, Promise<void>>,
}));

vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@/workbench/tasks", () => ({ upsertTask: () => {} }));
vi.mock("@/workbench/contributions", () => ({ notifications: () => ({ notify: ipc.notify }) }));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  nextRequestId: () => 1,
  commands: {
    cancelRequest: () => ok(null),
    fsEntryKind: (path: string) =>
      ipc.envFiles.includes(path) ? ok("file") : Promise.resolve({ status: "error", error: { message: "missing" } }),
    sdkPythonPackages: async (python: string) => {
      await ipc.gate;
      await ipc.gates[python];
      return ok(ipc.packages.map((name) => ({ name, version: "1" })));
    },
    sdkPythonPip: (python: string, requirement: string) => {
      ipc.pip(python, requirement);
      ipc.packages.push(requirement);
      return ok(null);
    },
    lspRestartNamed: (name: string) => {
      ipc.restart(name);
      return ok(null);
    },
  },
}));

const { checkStubs, install, needsStubs, resetStubs, snapshotRetryDelay, startCheck, useStubs } =
  await import("./stubs");

beforeEach(() => {
  resetStubs();
  ipc.packages = ["django"];
  ipc.envFiles = ["/p/.venv/pyvenv.cfg"];
  ipc.gate = null;
  ipc.pip.mockClear();
  ipc.restart.mockClear();
});

it("asks for stubs when Django has none", () => {
  expect(needsStubs(["django", "asgiref"])).toBe(true);
  expect(needsStubs(["django", "django-types"])).toBe(false);
  expect(needsStubs(["django", "django-stubs"])).toBe(false);
  expect(needsStubs(["flask"])).toBe(false);
});

it("stops waiting for a snapshot that never finishes", () => {
  expect([0, 1, 2, 3, 4, 10].map(snapshotRetryDelay)).toEqual([2000, 4000, 8000, 16_000, 30_000, 30_000]);
  expect(snapshotRetryDelay(64)).toBeNull();
});

it("offers the install only for a virtual environment", async () => {
  await checkStubs("/p/.venv/bin/python");
  expect(useStubs.getState()).toMatchObject({ python: "/p/.venv/bin/python", missing: true });
  await checkStubs("/usr/bin/python3");
  expect(useStubs.getState().missing).toBe(false);
  ipc.envFiles = ["/opt/conda/envs/site/conda-meta"];
  await checkStubs("/opt/conda/envs/site/bin/python");
  expect(useStubs.getState().missing).toBe(true);
  // Windows: a venv's Scripts\python.exe, and a conda env's python.exe at its root.
  ipc.envFiles = ["C:/p/.venv/pyvenv.cfg", "C:/conda/envs/site/conda-meta"];
  await checkStubs("C:\\p\\.venv\\Scripts\\python.exe");
  expect(useStubs.getState().missing).toBe(true);
  resetStubs();
  await checkStubs("C:\\conda\\envs\\site\\python.exe");
  expect(useStubs.getState().missing).toBe(true);
});

it("installs into the checked interpreter, restarts the type checker and checks again", async () => {
  await checkStubs("/p/.venv/bin/python");
  await install();
  expect(ipc.pip).toHaveBeenCalledWith("/p/.venv/bin/python", "django-types");
  expect(ipc.restart).toHaveBeenCalledWith("basedpyright");
  expect(useStubs.getState()).toMatchObject({ missing: false, installing: false });
});

it("drops a check that ends after the project changed", async () => {
  let release!: () => void;
  ipc.gate = new Promise((resolve) => (release = resolve));
  const old = checkStubs("/old/.venv/bin/python");
  resetStubs();
  release();
  await old;
  expect(useStubs.getState().python).toBeNull();
});

it("keeps the latest check when the interpreter changes during a slower one", async () => {
  let release!: () => void;
  ipc.gates = { "/old/.venv/bin/python": new Promise((resolve) => (release = resolve)) };
  ipc.envFiles = ["/old/.venv/pyvenv.cfg", "/new/.venv/pyvenv.cfg"];
  const old = checkStubs("/old/.venv/bin/python");
  await checkStubs("/new/.venv/bin/python");
  release();
  await old;
  expect(useStubs.getState().python).toBe("/new/.venv/bin/python");
  ipc.gates = {};
});

it("for a container interpreter, reads Django from the snapshot and installs into the IDE's interpreter", async () => {
  const neutral = "/data/container-python/neutral/3.13/bin/python";
  ipc.envFiles = ["/data/container-python/neutral/3.13/pyvenv.cfg"];
  ipc.packages = [];
  await checkStubs(neutral, ["Django", "asgiref"]);
  expect(useStubs.getState()).toMatchObject({ python: neutral, missing: true });
  await install();
  expect(ipc.pip).toHaveBeenCalledWith(neutral, "django-types");
  expect(useStubs.getState()).toMatchObject({ container: ["Django", "asgiref"], missing: false });
  ipc.packages = [];
  await checkStubs(neutral, ["Django", "django_stubs"]);
  expect(useStubs.getState().missing).toBe(false);
});

it("drops the previous interpreter's banner when there is nothing left to check", async () => {
  await checkStubs("/p/.venv/bin/python");
  expect(useStubs.getState()).toMatchObject({ python: "/p/.venv/bin/python", missing: true });
  await checkStubs(null, ["Django"]);
  expect(useStubs.getState()).toMatchObject({ python: null, container: null, missing: false });
});

it("a check started earlier doesn't write after a later one", async () => {
  const older = startCheck();
  const newer = startCheck();
  await checkStubs("/p/.venv/bin/python", undefined, older);
  expect(useStubs.getState().python).toBeNull();
  await checkStubs(null, undefined, newer);
  expect(useStubs.getState().missing).toBe(false);
});
