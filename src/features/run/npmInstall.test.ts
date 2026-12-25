import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  fsReadText: vi.fn(),
  fsReadDir: vi.fn(),
  fsEntryKind: vi.fn(),
  runApplySettings: vi.fn(),
}));
const run = vi.hoisted(() => ({ startRun: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: ipc,
}));
vi.mock("./store", () => run);

import { emitLocalIdeEvent, type IdeEvent, type RunConfig } from "@/platform/ipc";
import { getAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import {
  dependencySignature,
  installDue,
  isWorkspaceMember,
  pnpmWorkspacePackages,
  registerNpmInstall,
} from "./npmInstall";

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const err = () => Promise.resolve({ status: "error" as const, error: { kind: "notFound", message: "" } });

/** The disk: modification time and, for files the code reads, text. Folders are implied by their contents. */
let disk: Map<string, { mtime: number; text?: string }>;
const write = (path: string, mtime: number, text?: string) => disk.set(path, { mtime, text });
const pkg = (deps: Record<string, string> = {}, extra: object = {}) =>
  JSON.stringify({ name: "x", scripts: { dev: "vite" }, dependencies: deps, ...extra });

const notify = vi.fn();
const expire = vi.fn();
provideNotificationService({ notify, expire });

const settle = () => new Promise((r) => setTimeout(r, 0)).then(() => new Promise((r) => setTimeout(r, 0)));
const fsChanged = async (...modified: string[]) => {
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified, removed: [] } as unknown as IdeEvent);
  await vi.waitFor(() => expect(ipc.fsReadDir).toHaveBeenCalled());
  await settle();
};
const titles = () => notify.mock.calls.map(([n]) => n.title as string);
const act = (label: string) =>
  notify.mock.calls
    .at(-1)![0]
    .actions.find((a: { label: string }) => a.label === label)
    .run();

let dispose: () => void;
beforeEach(() => {
  localStorage.clear();
  disk = new Map();
  ipc.fsReadText.mockImplementation((path: string) => {
    const text = disk.get(path)?.text;
    return text === undefined ? err() : ok(text);
  });
  ipc.fsReadDir.mockImplementation((dir: string) => {
    const names = new Map<string, { name: string; mtimeMs: number; kind: string }>();
    for (const [path, { mtime }] of disk) {
      if (!path.startsWith(`${dir}/`)) continue;
      const name = path.slice(dir.length + 1).split("/")[0]!;
      const isFile = !path.slice(dir.length + 1).includes("/");
      // A folder's mtime: its newest direct entry.
      const prev = names.get(name);
      names.set(name, { name, mtimeMs: Math.max(prev?.mtimeMs ?? 0, mtime), kind: isFile ? "file" : "dir" });
    }
    return names.size ? ok([...names.values()]) : err();
  });
  ipc.fsEntryKind.mockImplementation((path: string) => ok(disk.has(path) ? "file" : null));
  ipc.runApplySettings.mockImplementation((configs: RunConfig[]) => ok(configs));
  run.startRun.mockResolvedValue(null);
});
afterEach(() => {
  dispose?.();
  vi.clearAllMocks();
  useProject.setState({ project: null, settings: null });
});

const open = async (root = "/p", settings: unknown = null) => {
  useProject.setState({ project: { root, trusted: true } as never, settings: settings as never });
  dispose = registerNpmInstall();
  await vi.waitFor(() => expect(ipc.fsReadDir).toHaveBeenCalled());
  await settle();
};

it("is due without install output, or when a lockfile or edited package.json is newer than it", () => {
  const base = { hasDeps: true, installedAt: 10_000, lockAt: 9_000, editedAt: null };
  expect(installDue(base)).toBeNull();
  expect(installDue({ ...base, hasDeps: false, installedAt: null })).toBeNull();
  expect(installDue({ ...base, installedAt: null })).toBe("missing");
  expect(installDue({ ...base, lockAt: 20_000 })).toBe("stale");
  // bun writes its lockfile just after node_modules.
  expect(installDue({ ...base, lockAt: 10_500 })).toBeNull();
  expect(installDue({ ...base, editedAt: 20_000 })).toBe("stale");
});

it("asks once for a fresh clone and installs with the detected package manager in the Run tool window", async () => {
  write("/p/package.json", 1_000, pkg({ react: "^19.0.0" }));
  write("/p/pnpm-lock.yaml", 1_000);
  await open();
  expect(titles()).toEqual(["Dependencies are not installed"]);
  expect(notify.mock.calls[0]![0].body).toBe("Run 'pnpm install' to install them.");
  // In the IDE only: branch switches would otherwise raise an OS notification each time.
  expect(notify.mock.calls[0]![0].system).toBe(false);

  await fsChanged("/p/package.json");
  expect(titles()).toHaveLength(1);

  act("Install");
  await vi.waitFor(() => expect(run.startRun).toHaveBeenCalled());
  expect(run.startRun.mock.calls[0]![0]).toMatchObject({ kind: "npm", command: "pnpm", args: ["install"], cwd: "/p" });
});

it("asks when the lockfile changes after the install (a pull), not for package.json edits outside dependencies", async () => {
  write("/p/package.json", 1_000, pkg({ react: "^19.0.0" }));
  write("/p/package-lock.json", 1_000);
  write("/p/node_modules/.package-lock.json", 2_000);
  await open();
  expect(notify).not.toHaveBeenCalled();

  write("/p/package.json", 60_000, pkg({ react: "^19.0.0" }, { scripts: { dev: "vite", build: "vite build" } }));
  await fsChanged("/p/package.json");
  expect(notify).not.toHaveBeenCalled();

  write("/p/package.json", 70_000, pkg({ react: "^19.1.0" }));
  await fsChanged("/p/package.json");
  expect(titles()).toEqual(["Dependencies changed since the last install"]);
  expect(notify.mock.calls[0]![0].body).toBe("Run 'npm install' to install them.");

  // Installed from a terminal: the prompt goes.
  write("/p/node_modules/.package-lock.json", 80_000);
  emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: ["/p/node_modules"] } as unknown as IdeEvent);
  await vi.waitFor(() => expect(expire).toHaveBeenCalledWith("npm-install:/p"));

  write("/p/package-lock.json", 90_000);
  await fsChanged("/p/package-lock.json");
  expect(titles()).toHaveLength(2);
});

it("signs only what an install resolves from, ignoring key order", () => {
  const sig = (extra: object) => dependencySignature(JSON.parse(pkg({ react: "^19.0.0", vite: "^7.0.0" }, extra)));
  const base = sig({});
  expect(sig({ version: "2.0.0", scripts: { build: "vite build" }, engines: { node: ">=22" } })).toBe(base);
  expect(sig({ dependencies: { vite: "^7.0.0", react: "^19.0.0" } })).toBe(base);
  for (const extra of [
    { overrides: { lodash: "4.17.21" } },
    { resolutions: { lodash: "4.17.21" } },
    { pnpm: { overrides: { lodash: "4.17.21" } } },
    { pnpm: { patchedDependencies: { react: "patches/react.patch" } } },
    { peerDependencies: { react: "*" } },
    { workspaces: ["packages/*"] },
  ])
    expect(sig(extra), JSON.stringify(extra)).not.toBe(base);
  expect(sig({ pnpm: { onlyBuiltDependencies: ["esbuild"] } })).toBe(base);
});

it("asks for an overrides change, not for a package with only overrides", async () => {
  write("/p/package.json", 1_000, pkg({}, { overrides: { lodash: "4.17.21" } }));
  await open();
  expect(notify).not.toHaveBeenCalled();
  dispose();

  write("/p/package.json", 1_000, pkg({ react: "^19.0.0" }));
  write("/p/node_modules/.package-lock.json", 2_000);
  await open();
  write("/p/package.json", 60_000, pkg({ react: "^19.0.0" }, { overrides: { lodash: "4.17.21" } }));
  await fsChanged("/p/package.json");
  expect(titles()).toEqual(["Dependencies changed since the last install"]);
});

it("does not take baselines stored before the signature widened as changed", async () => {
  localStorage.setItem(
    "openidea.npmInstall.v1",
    JSON.stringify({ baseline: { "/p/package.json": JSON.stringify([{ react: "^19.0.0" }, null, null, null]) } }),
  );
  write("/p/package.json", 60_000, pkg({ react: "^19.0.0" }, { version: "1.0.1" }));
  write("/p/node_modules/.package-lock.json", 2_000);
  await open();
  expect(notify).not.toHaveBeenCalled();
});

it("asks once at the workspace root for a member's dependency change", async () => {
  write("/p/package.json", 1_000, pkg({}, { workspaces: ["packages/*"] }));
  write("/p/yarn.lock", 1_000);
  write("/p/packages/web/package.json", 1_000, pkg({ react: "^19.0.0" }));
  write("/p/node_modules/.yarn-integrity", 2_000);
  await open();
  expect(notify).not.toHaveBeenCalled();

  write("/p/packages/web/package.json", 60_000, pkg({ react: "^19.0.0", vite: "^7.0.0" }));
  await fsChanged("/p/packages/web/package.json");
  expect(titles()).toEqual(["Dependencies changed since the last install"]);
  expect(notify.mock.calls[0]![0].key).toBe("npm-install:/p");

  act("Install");
  await vi.waitFor(() => expect(run.startRun).toHaveBeenCalled());
  expect(run.startRun.mock.calls[0]![0]).toMatchObject({ command: "yarn", args: ["install"], cwd: "/p" });
});

it("checks a workspace once when one event changes many of its members", async () => {
  write("/p/package.json", 1_000, pkg({}, { workspaces: ["packages/*"] }));
  write("/p/package-lock.json", 1_000);
  write("/p/node_modules/.package-lock.json", 2_000);
  const members = Array.from({ length: 20 }, (_, i) => `/p/packages/m${i}/package.json`);
  for (const path of members) write(path, 1_000, pkg({ react: "^19.0.0" }));
  await open();
  expect(notify).not.toHaveBeenCalled();
  for (const path of members) write(path, 60_000, pkg({ react: "^19.1.0" }));
  write("/p/package-lock.json", 60_000);
  ipc.fsReadText.mockClear();
  ipc.fsReadDir.mockClear();
  await fsChanged(...members, "/p/package-lock.json");
  expect(titles()).toEqual(["Dependencies changed since the last install"]);
  const times = (fn: typeof ipc.fsReadDir, path: string) => fn.mock.calls.filter(([p]) => p === path).length;
  expect(times(ipc.fsReadDir, "/p")).toBe(1);
  // Once for its workspace patterns, once for its dependencies.
  for (const path of ["/p/package.json", ...members]) expect(times(ipc.fsReadText, path), path).toBeLessThanOrEqual(2);
});

it("does not let a slower, older check undo a newer one", async () => {
  write("/p/package.json", 1_000, pkg());
  await open();
  write("/p/package.json", 60_000, pkg({ react: "^19.0.0" }));
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const list = ipc.fsReadDir.getMockImplementation()!;
  ipc.fsReadDir.mockImplementationOnce((dir: string) => {
    const before = list(dir);
    return held.then(() => before);
  });
  await fsChanged("/p/package.json");
  // Installed from a terminal while the first check still waits for its listing.
  write("/p/node_modules/.package-lock.json", 70_000);
  await fsChanged("/p/node_modules/.package-lock.json");
  release();
  await settle();
  expect(expire.mock.invocationCallOrder.at(-1)).toBeGreaterThan(notify.mock.invocationCallOrder.at(-1) ?? 0);
});

it("drops a change still being looked up when another project opens", async () => {
  write("/p/package.json", 1_000, pkg());
  await open();
  write("/p/package.json", 60_000, pkg({ react: "^19.0.0" }));
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const read = ipc.fsReadText.getMockImplementation()!;
  ipc.fsReadText.mockImplementation((path: string) => held.then(() => read(path)));
  await fsChanged("/p/package.json");
  useProject.setState({ project: { root: "/q", trusted: true } as never });
  release();
  await settle();
  await settle();
  expect(notify).not.toHaveBeenCalled();
});

it("stays quiet after Ignore until the dependencies change again, also after reopening", async () => {
  write("/p/package.json", 1_000, pkg({ react: "^19.0.0" }));
  await open();
  act("Ignore");
  dispose();
  notify.mockClear();
  await open();
  expect(notify).not.toHaveBeenCalled();

  write("/p/package.json", 60_000, pkg({ react: "^19.0.0", vite: "^7.0.0" }));
  await fsChanged("/p/package.json");
  expect(titles()).toEqual(["Dependencies are not installed"]);
});

it("leaves packages without dependencies and untrusted projects alone", async () => {
  write("/p/package.json", 1_000, pkg());
  await open();
  dispose();
  write("/q/package.json", 1_000, pkg({ react: "^19.0.0" }));
  useProject.setState({ project: { root: "/q", trusted: false } as never });
  dispose = registerNpmInstall();
  await settle();
  expect(notify).not.toHaveBeenCalled();
});

it("reads members from pnpm-workspace.yaml `packages` only and matches them with exclusions", () => {
  expect(pnpmWorkspacePackages("onlyBuiltDependencies:\n  - esbuild\n")).toEqual([]);
  expect(pnpmWorkspacePackages("packages:\n  - 'apps/*'\n  - \"!apps/legacy\" # old\ncatalog:\n  - x\n")).toEqual([
    "apps/*",
    "!apps/legacy",
  ]);
  const patterns = ["apps/*", "!apps/legacy", "libs/**"];
  expect(isWorkspaceMember("apps/web", patterns)).toBe(true);
  expect(isWorkspaceMember("apps/legacy", patterns)).toBe(false);
  expect(isWorkspaceMember("apps/web/nested", patterns)).toBe(false);
  expect(isWorkspaceMember("libs/a/b", patterns)).toBe(true);
  expect(isWorkspaceMember("fixtures/app", patterns)).toBe(false);
  expect(isWorkspaceMember("", [])).toBe(true);
});

it("reads a pnpm-workspace.yaml `packages` list written in brackets", () => {
  expect(pnpmWorkspacePackages("packages: ['packages/*', \"apps/web\", libs/*]\n")).toEqual([
    "packages/*",
    "apps/web",
    "libs/*",
  ]);
  const lines = [
    "catalog: { react: ^19.0.0 }",
    "packages: # members",
    "  [",
    "    'packages/{a,b}', # one, two ]",
    "    my apps/* # three, four",
    "    , '!packages/#old',",
    "  ]",
    "onlyBuiltDependencies: ['esbuild']",
    "",
  ];
  const items = ["packages/{a,b}", "my apps/*", "!packages/#old"];
  expect(pnpmWorkspacePackages(lines.join("\n"))).toEqual(items);
  expect(pnpmWorkspacePackages(lines.join("\r\n"))).toEqual(items);
  expect(pnpmWorkspacePackages("packages: []\nonlyBuiltDependencies:\n  - esbuild\n")).toEqual([]);
  // Not closed yet: the keys below are not members.
  expect(pnpmWorkspacePackages("packages: ['apps/*'\nonlyBuiltDependencies:\n  - esbuild\n")).toEqual([]);
  expect(pnpmWorkspacePackages("packages: # [old]\n  - 'apps/*'\n")).toEqual(["apps/*"]);
});

it("matches one character of a member folder with `?`", () => {
  expect(isWorkspaceMember("apps/v1", ["apps/v?"])).toBe(true);
  expect(isWorkspaceMember("apps/v", ["apps/v?"])).toBe(false);
  expect(isWorkspaceMember("apps/v10", ["apps/v?"])).toBe(false);
  expect(isWorkspaceMember("apps/v/", ["apps/v?"])).toBe(false);
});

it.each([
  ["a list in brackets", "packages: ['packages/*']\n"],
  ["a brace group", "packages:\n  - 'packages/{ui,web}'\n"],
  ["nested brace groups", "packages:\n  - '{apps,packages/{ui,web}}'\n"],
  ["a `!` inside a brace group", "packages: ['packages/*', '{!packages/web,apps/*}']\n"],
])("installs a pnpm member's dependencies at the workspace root: %s", async (_, yaml) => {
  write("/p/package.json", 1_000, pkg());
  write("/p/pnpm-workspace.yaml", 1_000, yaml);
  write("/p/pnpm-lock.yaml", 1_000);
  write("/p/packages/web/package.json", 1_000, pkg({ react: "^19.0.0" }));
  await open();
  // Known as a member before any edit.
  expect(notify.mock.calls.map(([n]) => n.key)).toEqual(["npm-install:/p"]);
  await getAction("npm.install")!.run({ arg: "/p/packages/web/package.json" } as never);
  expect(run.startRun.mock.calls[0]![0]).toMatchObject({ command: "pnpm", args: ["install"], cwd: "/p" });
});

it("keeps a member excluded by a brace group on its own, and opens a file with dozens of groups", async () => {
  write("/p/package.json", 1_000, pkg());
  write("/p/pnpm-workspace.yaml", 1_000, `packages: ['packages/*', '!packages/{old,web}', '${"{a,b}".repeat(40)}']\n`);
  write("/p/packages/web/package.json", 1_000, pkg({ react: "^19.0.0" }));
  await open();
  await getAction("npm.install")!.run({ arg: "/p/packages/web/package.json" } as never);
  expect(run.startRun.mock.calls[0]![0]).toMatchObject({ cwd: "/p/packages/web" });
});

it("keeps a dependency change pending when a dev server writes node_modules/.vite", async () => {
  write("/p/package.json", 1_000, pkg({ react: "^19.0.0" }));
  write("/p/package-lock.json", 1_000);
  write("/p/node_modules/.package-lock.json", 2_000);
  write("/p/node_modules/react/package.json", 2_000);
  await open();
  write("/p/package.json", 60_000, pkg({ react: "^19.1.0" }));
  await fsChanged("/p/package.json");
  expect(titles()).toEqual(["Dependencies changed since the last install"]);
  expire.mockClear();

  write("/p/node_modules/.vite/deps/react.js", 70_000);
  emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: ["/p/node_modules/.vite"] } as unknown as IdeEvent);
  await settle();
  expect(expire).not.toHaveBeenCalled();
  // Still due on the next look: the change was not taken as installed.
  dispose();
  notify.mockClear();
  await open();
  expect(titles()).toEqual(["Dependencies changed since the last install"]);
});

it("takes bun's package folders as the install when node_modules has no marker", async () => {
  write("/p/package.json", 1_000, pkg({ react: "^19.0.0" }));
  write("/p/bun.lock", 2_500);
  write("/p/node_modules/react/package.json", 2_000);
  write("/p/node_modules/.cache/x", 90_000);
  await open();
  expect(notify).not.toHaveBeenCalled();
  write("/p/bun.lock", 60_000);
  await fsChanged("/p/bun.lock");
  expect(titles()).toEqual(["Dependencies changed since the last install"]);
});

it("checks packages right under the project root, each on its own outside a pnpm `packages` list", async () => {
  write("/p/package.json", 1_000, pkg());
  write("/p/pnpm-workspace.yaml", 1_000, "onlyBuiltDependencies:\n  - esbuild\n");
  write("/p/web/package.json", 1_000, pkg({ react: "^19.0.0" }));
  write("/p/node_modules/.modules.yaml", 2_000);
  await open();
  expect(titles()).toEqual(["Dependencies are not installed"]);
  expect(notify.mock.calls[0]![0]).toMatchObject({
    key: "npm-install:/p/web",
    body: "Run 'npm install' in 'web' to install them.",
  });
});

it("uses the configured Node.js package manager in the install prompt and command", async () => {
  write("/p/package.json", 1_000, pkg({ react: "^19.0.0" }));
  write("/p/bun.lock", 1_000);
  await open("/p", { languages: { node: { packageManager: "npm" } } });
  expect(titles()).toEqual(["Dependencies are not installed"]);
  expect(notify.mock.calls[0]![0].body).toBe("Run 'npm install' to install them.");

  act("Install");
  await vi.waitFor(() => expect(run.startRun).toHaveBeenCalled());
  expect(run.startRun.mock.calls[0]![0]).toMatchObject({
    kind: "npm",
    name: "npm install",
    command: "npm",
    args: ["install"],
    cwd: "/p",
  });
});

it("updates an active install prompt when the package manager setting changes unless ignored", async () => {
  write("/p/package.json", 1_000, pkg({ react: "^19.0.0" }));
  write("/p/bun.lock", 1_000);
  await open("/p", { languages: { node: { packageManager: "npm" } } });
  expect(notify.mock.calls.at(-1)![0].body).toBe("Run 'npm install' to install them.");

  useProject.setState({ settings: { languages: { node: { packageManager: "pnpm" } } } as never });
  await settle();
  expect(notify).toHaveBeenCalledTimes(2);
  expect(notify.mock.calls.at(-1)![0].body).toBe("Run 'pnpm install' to install them.");

  act("Ignore");
  useProject.setState({ settings: { languages: { node: { packageManager: "yarn" } } } as never });
  await settle();
  expect(notify).toHaveBeenCalledTimes(2);
});

/** Holds the next read of `path`, answering with what the disk had when it was asked. */
const hold = (fn: typeof ipc.fsReadDir, path: string) => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const impl = fn.getMockImplementation()!;
  let armed = true;
  fn.mockImplementation((p: string) => {
    if (p !== path || !armed) return impl(p);
    armed = false;
    const before = impl(p);
    return held.then(() => before);
  });
  return release;
};
let exit: (code: number | null) => void = () => {};
const captureExit = () =>
  run.startRun.mockImplementation((_c: unknown, _a: unknown, _b: unknown, opts: { onExit: typeof exit }) => {
    exit = opts.onExit;
    return Promise.resolve({ id: "s" });
  });

it("keeps the installed dependencies as the baseline when an edit follows an install during a slow check", async () => {
  write("/p/package.json", 1_000, pkg({ react: "^18.0.0" }));
  await open();
  notify.mockClear();
  const release = hold(ipc.fsReadDir, "/p");
  write("/p/package.json", 2_000, pkg({ react: "^18.0.0" }, { version: "2" }));
  await fsChanged("/p/package.json");
  write("/p/node_modules/.package-lock.json", 70_000);
  emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: ["/p/node_modules"] } as unknown as IdeEvent);
  await settle();
  write("/p/package.json", 80_000, pkg({ react: "^19.0.0" }));
  await fsChanged("/p/package.json");
  release();
  await settle();
  await settle();
  expect(titles()).toContain("Dependencies changed since the last install");
});

it("does so too when the lockfile is the first sign of that install", async () => {
  write("/p/package.json", 1_000, pkg({ react: "^18.0.0" }));
  await open();
  notify.mockClear();
  const release = hold(ipc.fsReadDir, "/p");
  write("/p/package.json", 2_000, pkg({ react: "^18.0.0" }, { version: "2" }));
  await fsChanged("/p/package.json");
  write("/p/node_modules/.package-lock.json", 70_000);
  write("/p/package-lock.json", 70_000);
  await fsChanged("/p/package-lock.json");
  write("/p/package.json", 80_000, pkg({ react: "^19.0.0" }));
  await fsChanged("/p/package.json");
  release();
  await settle();
  await settle();
  expect(titles()).toContain("Dependencies changed since the last install");
});

it("keeps a slow check of a finished install when other output follows", async () => {
  write("/p/package.json", 1_000, pkg({ react: "^18.0.0" }));
  await open();
  captureExit();
  act("Install");
  await vi.waitFor(() => expect(run.startRun).toHaveBeenCalled());
  await settle();
  const now = Date.now();
  write("/p/node_modules/.package-lock.json", now);
  const release = hold(ipc.fsReadText, "/p/package.json");
  exit(0);
  await settle();
  write("/p/package.json", now + 10_000, pkg({ react: "^19.0.0" }));
  await fsChanged("/p/package.json");
  write("/p/node_modules/.vite/deps/react.js", now + 11_000);
  emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: ["/p/node_modules/.vite"] } as unknown as IdeEvent);
  await settle();
  release();
  await settle();
  await settle();
  notify.mockClear();
  write("/p/package.json", now + 20_000, pkg({ react: "^19.0.0" }, { version: "2" }));
  await fsChanged("/p/package.json");
  expect(titles()).toContain("Dependencies changed since the last install");
});

it("asks after a failed install of a package never checked before, edited meanwhile", async () => {
  write("/p/package.json", 1_000, pkg());
  write("/p/apps/web/ui/package.json", 1_000, pkg({ react: "^18.0.0" }));
  write("/p/apps/web/ui/node_modules/.package-lock.json", 2_000);
  await open();
  expect(notify).not.toHaveBeenCalled();
  captureExit();
  void getAction("npm.install")!.run({ arg: "/p/apps/web/ui/src/x.ts" } as never);
  await vi.waitFor(() => expect(run.startRun).toHaveBeenCalled());
  await settle();
  const now = Date.now();
  write("/p/apps/web/ui/package.json", now + 10_000, pkg({ react: "^19.0.0" }));
  await fsChanged("/p/apps/web/ui/package.json");
  exit(1);
  await settle();
  await settle();
  expect(titles()).toContain("Dependencies changed since the last install");
});

it("asks for a change made while another project was open", async () => {
  write("/p/package.json", 1_000, pkg({ react: "^18.0.0" }));
  write("/p/node_modules/.package-lock.json", 2_000);
  write("/q/package.json", 1_000, pkg());
  const release = hold(ipc.fsReadDir, "/p/node_modules");
  await open();
  useProject.setState({ project: { root: "/q", trusted: true } as never });
  await settle();
  release();
  await settle();
  write("/p/package.json", 60_000, pkg({ react: "^19.0.0" }));
  notify.mockClear();
  useProject.setState({ project: { root: "/p", trusted: true } as never });
  await settle();
  await settle();
  expect(titles()).toContain("Dependencies changed since the last install");
});

it("does not ask again when a slow lookup of the same event ends after an install", async () => {
  write("/p/package.json", 1_000, pkg({}, { workspaces: ["packages/*"] }));
  write("/p/packages/a/package.json", 1_000, pkg({ react: "^18.0.0" }));
  write("/p/packages/b/package.json", 1_000, pkg({ react: "^18.0.0" }));
  await open();
  expect(titles()).toEqual(["Dependencies are not installed"]);
  write("/p/packages/a/package.json", 60_000, pkg({ react: "^18.1.0" }));
  write("/p/packages/b/package.json", 60_000, pkg({ react: "^18.0.0" }, { version: "2" }));
  const releaseB = hold(ipc.fsReadText, "/p/packages/b/pnpm-workspace.yaml");
  const releaseA = hold(ipc.fsReadDir, "/p");
  await fsChanged("/p/packages/a/package.json", "/p/packages/b/package.json");
  write("/p/node_modules/.package-lock.json", 70_000);
  emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: ["/p/node_modules"] } as unknown as IdeEvent);
  await settle();
  releaseA();
  await settle();
  releaseB();
  await settle();
  await settle();
  expect(expire.mock.invocationCallOrder.at(-1)).toBeGreaterThan(notify.mock.invocationCallOrder.at(-1)!);
});

it("reads a new member again when it changes during a slow lookup of its event", async () => {
  write("/p/package.json", 1_000, pkg({ x: "1" }, { workspaces: ["packages/*"] }));
  write("/p/node_modules/.package-lock.json", 2_000);
  await open();
  expect(notify).not.toHaveBeenCalled();
  write("/p/packages/m/package.json", 60_000, pkg({ react: "1" }));
  write("/p/other/yarn.lock", 60_000);
  const release = hold(ipc.fsEntryKind, "/p/other/package.json");
  await fsChanged("/p/packages/m/package.json", "/p/other/yarn.lock");
  write("/p/packages/m/package.json", 70_000, pkg({ react: "2" }));
  await fsChanged("/p/packages/m/package.json");
  release();
  await settle();
  expect(titles()).toContain("Dependencies changed since the last install");
});

it("drops the slow answer of an earlier visit to the project", async () => {
  write("/p/package.json", 1_000, pkg({ react: "^18.0.0" }));
  write("/q/package.json", 1_000, pkg());
  await open();
  write("/p/package.json", 2_000, pkg({ react: "^18.0.0" }, { version: "2" }));
  const release = hold(ipc.fsReadDir, "/p");
  await fsChanged("/p/package.json");
  useProject.setState({ project: { root: "/q", trusted: true } as never });
  await settle();
  write("/p/node_modules/.package-lock.json", 70_000);
  useProject.setState({ project: { root: "/p", trusted: true } as never });
  await settle();
  await settle();
  notify.mockClear();
  release();
  await settle();
  expect(notify).not.toHaveBeenCalled();
});

it("asks once when one event adds a member and removes the install output", async () => {
  write("/p/package.json", 1_000, pkg({ react: "1" }, { workspaces: ["packages/*"] }));
  write("/p/yarn.lock", 1_000);
  write("/p/.pnp.cjs", 2_000);
  await open();
  expect(notify).not.toHaveBeenCalled();
  write("/p/packages/m/package.json", 60_000, pkg({ vite: "1" }));
  write("/p/yarn.lock", 60_000);
  disk.delete("/p/.pnp.cjs");
  emitLocalIdeEvent({
    type: "fsChanged",
    created: ["/p/packages/m/package.json"],
    modified: ["/p/yarn.lock"],
    removed: ["/p/.pnp.cjs"],
  } as unknown as IdeEvent);
  await settle();
  await settle();
  expect(notify.mock.calls.length).toBe(1);
});

it("stays quiet for an ignored state when one event also removes the install output", async () => {
  write("/p/package.json", 1_000, pkg({ react: "1" }, { workspaces: ["apps/**"] }));
  write("/p/apps/x/y/package.json", 1_000, pkg({ vite: "1" }));
  await open();
  await fsChanged("/p/apps/x/y/package.json");
  act("Ignore");
  dispose();
  write("/p/.pnp.cjs", 2_000);
  notify.mockClear();
  await open();
  expect(notify).not.toHaveBeenCalled();
  disk.delete("/p/.pnp.cjs");
  emitLocalIdeEvent({
    type: "fsChanged",
    created: [],
    modified: ["/p/apps/x/y/package.json"],
    removed: ["/p/.pnp.cjs"],
  } as unknown as IdeEvent);
  await settle();
  await settle();
  expect(notify).not.toHaveBeenCalled();
});

it("reads the second of two new members again when it changes during a slow check of the first", async () => {
  write("/p/package.json", 1_000, pkg({ x: "1" }, { workspaces: ["packages/*"] }));
  write("/p/node_modules/.package-lock.json", 2_000);
  await open();
  write("/p/packages/a/package.json", 60_000, pkg({ react: "1" }));
  write("/p/packages/m/package.json", 60_000, pkg({ react: "1" }));
  const release = hold(ipc.fsReadDir, "/p");
  await fsChanged("/p/packages/a/package.json", "/p/packages/m/package.json");
  write("/p/packages/m/package.json", 70_000, pkg({ react: "2" }));
  await fsChanged("/p/packages/m/package.json");
  release();
  await settle();
  await settle();
  expect(titles()).toContain("Dependencies changed since the last install");
});
