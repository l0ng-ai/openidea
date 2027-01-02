import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteEntry, RemoteTreeCache } from "@/bindings";
import { deploymentCachePrefix } from "@/platform/remoteHostCache";
import { DEFAULT_DEPLOYMENT_SERVER } from "@/platform/remoteSettings";
import {
  cacheLocation,
  cachedState,
  fromTreeEntry,
  MAX_CACHED_FOLDERS,
  snapshot,
  startRemoteHostCache,
  toTreeEntry,
} from "./remoteCache";
import { deleteEntries, ensureRoot, loadFolder, newFolder, openRemote, refreshAll, sourceKey } from "./remoteHost";
import { EMPTY_TREE, useDeployment } from "./store";

const ipc = vi.hoisted(() => ({
  root: vi.fn(),
  list: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  confirm: vi.fn(),
  prompt: vi.fn(),
  mkdir: vi.fn(),
  resolve: vi.fn(),
  open: vi.fn(),
  notify: vi.fn(),
  servers: [] as { id: string }[],
}));
vi.mock("./actions", () => ({}));
vi.mock("./ssh", () => ({ withSsh: (_: string, run: () => unknown) => run() }));
vi.mock("@/ui", () => ({ copyText: vi.fn() }));
vi.mock("@/workbench/inputDialogs", () => ({ promptInput: ipc.prompt }));
vi.mock("@/workbench/messages", () => ({ confirm: ipc.confirm }));
vi.mock("@/platform/project", () => ({
  useProject: { getState: () => ({ project: { root: "/project" } }), subscribe: vi.fn() },
}));
vi.mock("@/workbench/contributions", () => ({
  notifications: () => ({ notify: ipc.notify }),
  projectViewSelection: () => [],
  editorService: () => ({ openFile: vi.fn() }),
}));
vi.mock("@/platform/workflowSettings", async (original) => ({
  ...(await original<typeof import("@/platform/workflowSettings")>()),
  workflowSettings: () => ({ deployment: { servers: ipc.servers } }),
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: {
    deployServerRoot: ipc.root,
    remoteList: ipc.list,
    remoteTreeCacheRead: ipc.read,
    remoteTreeCacheWrite: ipc.write,
    remoteMkdir: ipc.mkdir,
    remoteResolveRoot: ipc.resolve,
    remoteOpen: ipc.open,
  },
}));

let run = 0;
const server = { ...DEFAULT_DEPLOYMENT_SERVER, id: "bunny", sshConfig: "ssh", rootPath: "/zone", mappings: [] };

const file = (path: string, mtime: number | null = 10): RemoteEntry => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
  isDir: false,
  isSymlink: false,
  size: 3,
  mtime,
  permissions: "rw-r--r--",
});
const dir = (path: string): RemoteEntry => ({ ...file(path, null), isDir: true, size: 0, permissions: "rwxr-xr-x" });

const ok = <T>(data: T) => ({ status: "ok", data });
const names = (path: string) => useDeployment.getState().trees[server.id]?.listings[path]?.map((e) => e.name);
const state = () => useDeployment.getState().trees[server.id] ?? EMPTY_TREE;

/** A cache saved last session: `/zone` with `data/` expanded, `a.txt` and `c.txt` inside. */
function savedCache(root = "/zone"): RemoteTreeCache {
  const tree = {
    ...EMPTY_TREE,
    source: sourceKey(server),
    root,
    listings: {
      [root]: [dir(`${root}/data`)],
      [`${root}/data`]: [file(`${root}/data/a.txt`), file(`${root}/data/c.txt`)],
    },
    expanded: new Set([`${root}/data`]),
  };
  return snapshot(server.id, tree, 1000)!;
}

/** The live server: `a.txt` removed, `c.txt` renamed to `d.txt`, `b.txt` added. */
const live: Record<string, RemoteEntry[]> = {
  "/zone": [dir("/zone/data")],
  "/zone/data": [file("/zone/data/b.txt"), file("/zone/data/d.txt")],
};

beforeEach(() => {
  // Each test uses a fresh server id, so a connection left pending by another test is never shared.
  server.id = `bunny-${++run}`;
  ipc.servers = [{ id: server.id }];
  useDeployment.setState({ trees: {} });
  vi.clearAllMocks();
  ipc.read.mockResolvedValue(ok(null));
  ipc.list.mockImplementation((_c: unknown, path: string) => Promise.resolve(ok(live[path] ?? [])));
  ipc.root.mockResolvedValue(ok({ root: "/zone", mappings: [] }));
});

describe("entries", () => {
  it("round-trip through the cache format", () => {
    const entries = [file("/zone/a.txt"), dir("/zone/d"), { ...dir("/zone/l"), isSymlink: true }];
    expect(entries.map((e) => fromTreeEntry(toTreeEntry(e)))).toEqual(entries);
  });

  it("are keyed by server and configuration", () => {
    const other = { ...server, rootPath: "/other" };
    expect(cacheLocation(server.id, sourceKey(server))).toMatch(new RegExp(`^deploy:${server.id}:`));
    expect(cacheLocation(server.id, sourceKey(server))).not.toBe(cacheLocation(server.id, sourceKey(other)));
  });

  it("name the configuration with a 64-bit hash", () => {
    // FNV-1a 64 of "a", a published test vector.
    expect(cacheLocation("s1", "a")).toBe("deploy:s1:af63dc4c8601ec8c");
  });

  it("without a save time stay without one", () => {
    expect(cachedState({ ...savedCache(), savedAtMs: null }).cached).toEqual({ savedAtMs: null });
  });

  it("of one server never match another server's prefix", () => {
    expect(cacheLocation("a:b", "a").startsWith(deploymentCachePrefix("a"))).toBe(false);
  });

  it("saves only folders reachable from the root, capped", () => {
    const listings: Record<string, RemoteEntry[]> = { "/zone": [], "/gone": [file("/gone/x")] };
    for (let i = 0; i < MAX_CACHED_FOLDERS + 5; i++) {
      listings["/zone"]!.push(dir(`/zone/d${i}`));
      listings[`/zone/d${i}`] = [];
    }
    const cache = snapshot(server.id, { ...EMPTY_TREE, source: "s", root: "/zone", listings }, 1)!;
    expect(cache.listings).toHaveLength(MAX_CACHED_FOLDERS);
    expect(cache.listings[0]!.path).toBe("/zone");
    expect(cache.listings.some((l) => l.path === "/gone")).toBe(false);
  });
});

describe("ensureRoot with a cache", () => {
  it("shows the cached tree while connecting, then replaces it in place", async () => {
    let connect!: () => void;
    ipc.root.mockReturnValue(new Promise((resolve) => (connect = () => resolve(ok({ root: "/zone", mappings: [] })))));
    ipc.read.mockResolvedValue(ok(savedCache()));
    const done = ensureRoot(server);
    await vi.waitFor(() => expect(state().cached).toEqual({ savedAtMs: 1000 }));
    expect(names("/zone/data")).toEqual(["a.txt", "c.txt"]);
    expect(state().expanded.has("/zone/data")).toBe(true);
    expect(ipc.list).not.toHaveBeenCalled();

    connect();
    await done;
    expect(names("/zone/data")).toEqual(["b.txt", "d.txt"]);
    expect(state().cached).toBeNull();
    expect(state().expanded.has("/zone/data")).toBe(true);
    expect(ipc.list.mock.calls.map((c) => c[1]).sort()).toEqual(["/zone", "/zone/data"]);
  });

  it("drops the cache when the server's root moved", async () => {
    ipc.read.mockResolvedValue(ok(savedCache("/old")));
    await ensureRoot(server);
    expect(state().root).toBe("/zone");
    expect(state().cached).toBeNull();
    expect(state().listings["/old"]).toBeUndefined();
    expect(state().expanded.size).toBe(0);
  });

  it("keeps the cached tree, not connected, when the connection fails", async () => {
    ipc.read.mockResolvedValue(ok(savedCache()));
    ipc.root.mockResolvedValue({ status: "error", error: { kind: "io", message: "timed out" } });
    await ensureRoot(server);
    expect(state().cached).toEqual({ savedAtMs: 1000 });
    expect(state().error).toBeTruthy();
    expect(names("/zone/data")).toEqual(["a.txt", "c.txt"]);
  });

  it("Refresh while connecting joins the connection", async () => {
    let connect!: () => void;
    ipc.root.mockReturnValue(new Promise((resolve) => (connect = () => resolve(ok({ root: "/zone", mappings: [] })))));
    ipc.read.mockResolvedValue(ok(savedCache()));
    const done = ensureRoot(server);
    await vi.waitFor(() => expect(state().cached).not.toBeNull());
    const refreshing = refreshAll(server);
    connect();
    await Promise.all([done, refreshing]);
    expect(ipc.root).toHaveBeenCalledTimes(1);
    expect(ipc.list).toHaveBeenCalledTimes(2);
    expect(state().cached).toBeNull();
  });

  it("a folder expanded while connecting is read once connected", async () => {
    let connect!: () => void;
    ipc.root.mockReturnValue(new Promise((resolve) => (connect = () => resolve(ok({ root: "/zone", mappings: [] })))));
    ipc.read.mockResolvedValue(ok(savedCache()));
    const done = ensureRoot(server);
    await vi.waitFor(() => expect(state().cached).not.toBeNull());
    const expanding = loadFolder(server, "/zone/logs");
    await Promise.resolve();
    expect(ipc.list).not.toHaveBeenCalled();
    connect();
    await Promise.all([done, expanding]);
    expect(ipc.list.mock.calls.map((c) => c[1])).toContain("/zone/logs");
    expect(state().folderErrors["/zone/logs"]).toBeUndefined();
  });

  it("a folder expanded while connecting is read once the root resolves, before the reload finishes", async () => {
    let connect!: () => void;
    ipc.root.mockReturnValue(new Promise((resolve) => (connect = () => resolve(ok({ root: "/zone", mappings: [] })))));
    ipc.read.mockResolvedValue(ok(savedCache()));
    let releaseRoot!: () => void;
    ipc.list.mockImplementation((_c: unknown, path: string) =>
      path === "/zone"
        ? new Promise((r) => (releaseRoot = () => r(ok(live["/zone"]!))))
        : Promise.resolve(ok(live[path] ?? [])),
    );
    const done = ensureRoot(server);
    await vi.waitFor(() => expect(state().cached).not.toBeNull());
    const expanding = loadFolder(server, "/zone/logs");
    connect();
    await expanding;
    expect(ipc.list.mock.calls.map((c) => c[1])).toContain("/zone/logs");
    expect(state().cached).not.toBeNull();
    releaseRoot();
    await done;
    expect(state().cached).toBeNull();
  });

  it("is not used for a direct SSH target", async () => {
    ipc.read.mockResolvedValue(ok(savedCache()));
    ipc.resolve.mockResolvedValue(ok("/home/me"));
    const ssh = { kind: "ssh" as const, id: `ssh:${server.id}`, label: "SSH", config: { id: server.id } as never };
    await ensureRoot(ssh);
    expect(ipc.read).not.toHaveBeenCalled();
    expect(useDeployment.getState().trees[ssh.id]?.root).toBe("/home/me");
    expect(useDeployment.getState().trees[ssh.id]?.cached).toBeNull();
  });

  it("reads the cached folders again a few at a time", async () => {
    const cache = savedCache();
    for (let i = 0; i < 20; i++) cache.listings.push({ path: `/zone/data/d${i}`, entries: [] });
    ipc.read.mockResolvedValue(ok(cache));
    let running = 0;
    let most = 0;
    ipc.list.mockImplementation(async (_c: unknown, path: string) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 1));
      running--;
      return ok(live[path] ?? []);
    });
    await ensureRoot(server);
    expect(ipc.list).toHaveBeenCalledTimes(22);
    expect(most).toBeLessThanOrEqual(8);
    expect(state().cached).toBeNull();
  });

  it("loads live as today without a cache", async () => {
    await ensureRoot(server);
    expect(state().cached).toBeNull();
    expect(names("/zone")).toEqual(["data"]);
  });
});

describe("while cached", () => {
  it("file operations wait", async () => {
    useDeployment.setState({
      trees: { [server.id]: { ...EMPTY_TREE, source: sourceKey(server), ...cachedState(savedCache()) } },
    });
    await newFolder(server, "/zone");
    await deleteEntries(server, [file("/zone/data/a.txt")]);
    expect(ipc.prompt).not.toHaveBeenCalled();
    expect(ipc.confirm).not.toHaveBeenCalled();
  });

  it("opening a file waits for the connection, starting one when none is running", async () => {
    ipc.open.mockResolvedValue(ok("/tmp/a.txt"));
    useDeployment.setState({
      trees: { [server.id]: { ...EMPTY_TREE, source: sourceKey(server), ...cachedState(savedCache()) } },
    });
    await openRemote(server, file("/zone/data/a.txt"));
    expect(ipc.root).toHaveBeenCalledTimes(1);
    expect(state().cached).toBeNull();
    expect(ipc.open).toHaveBeenCalledTimes(1);
  });

  it("opening a file gives up when the connection fails", async () => {
    ipc.root.mockResolvedValue({ status: "error", error: { kind: "io", message: "timed out" } });
    useDeployment.setState({
      trees: { [server.id]: { ...EMPTY_TREE, source: sourceKey(server), ...cachedState(savedCache()) } },
    });
    await openRemote(server, file("/zone/data/a.txt"));
    expect(state().error).toBeTruthy();
    expect(ipc.open).not.toHaveBeenCalled();
    expect(ipc.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Not connected" }));
  });
});

it("refresh keeps the rows while it reads again", async () => {
  await ensureRoot(server);
  useDeployment.setState((s) => ({
    trees: { [server.id]: { ...s.trees[server.id]!, expanded: new Set(["/zone/data"]) } },
  }));
  await refreshAll(server);
  let release!: () => void;
  ipc.list.mockReturnValue(new Promise((r) => (release = () => r(ok([dir("/zone/data")])))));
  const refreshing = refreshAll(server);
  expect(names("/zone")).toEqual(["data"]);
  expect(names("/zone/data")).toEqual(["b.txt", "d.txt"]);
  release();
  await refreshing;
});

it("refresh forgets a collapsed folder's listing, which is read when it is expanded", async () => {
  await ensureRoot(server);
  await loadFolder(server, "/zone/data");
  expect(names("/zone/data")).toBeDefined();
  await refreshAll(server);
  expect(names("/zone")).toEqual(["data"]);
  expect(names("/zone/data")).toBeUndefined();
});

it("refresh clears the errors of folders it does not read again", async () => {
  await ensureRoot(server);
  useDeployment.setState((s) => ({
    trees: { [server.id]: { ...s.trees[server.id]!, folderErrors: { "/zone/gone": "No such file" } } },
  }));
  await refreshAll(server);
  expect(state().folderErrors["/zone/gone"]).toBeUndefined();
});

it("opening a file on a tree that failed to connect retries, then says it is not connected", async () => {
  ipc.root.mockResolvedValue({ status: "error", error: { kind: "io", message: "timed out" } });
  await ensureRoot(server);
  expect(state().cached).toBeNull();
  expect(state().error).toBeTruthy();
  await openRemote(server, file("/zone/data/a.txt"));
  expect(ipc.root).toHaveBeenCalledTimes(2);
  expect(ipc.open).not.toHaveBeenCalled();
  expect(ipc.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Not connected" }));
});

it("opening a file on a tree that was never connected starts a connection first", async () => {
  ipc.open.mockResolvedValue(ok("/tmp/a.txt"));
  await openRemote(server, file("/zone/data/a.txt"));
  expect(ipc.root).toHaveBeenCalledTimes(1);
  expect(ipc.open).toHaveBeenCalledTimes(1);
});

it("saves the live tree once it replaces a cached one", async () => {
  ipc.write.mockResolvedValue(ok(null));
  ipc.read.mockResolvedValue(ok(savedCache()));
  vi.useFakeTimers();
  const stop = startRemoteHostCache();
  try {
    await ensureRoot(server);
    expect(state().cached).toBeNull();
    await vi.advanceTimersByTimeAsync(2500);
    const saved = ipc.write.mock.calls.at(-1)?.[0] as RemoteTreeCache;
    const data = saved.listings.find((l) => l.path === "/zone/data")!;
    expect(data.entries.map((e) => e.name)).toEqual(["b.txt", "d.txt"]);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it("does not save the tree of a server deleted meanwhile", async () => {
  ipc.write.mockResolvedValue(ok(null));
  vi.useFakeTimers();
  const stop = startRemoteHostCache();
  try {
    await ensureRoot(server);
    ipc.servers = [];
    await vi.advanceTimersByTimeAsync(2500);
    expect(ipc.write).not.toHaveBeenCalled();
  } finally {
    stop();
    vi.useRealTimers();
  }
});
