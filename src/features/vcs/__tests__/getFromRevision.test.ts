import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(async () => true),
  ask: vi.fn(),
  call: vi.fn(),
  fsDelete: vi.fn((path: string, permanently: boolean | null) => ({ path, permanently })),
  vcsFileAt: vi.fn(() => "revision text"),
  vcsRestoreRevision: vi.fn(),
  readWorkingText: vi.fn(async (): Promise<string | null> => "working text"),
  writeFileText: vi.fn(async () => {}),
  success: [] as string[],
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    call: mocks.call,
    commands: {
      ...real.commands,
      fsDelete: mocks.fsDelete,
      vcsFileAt: mocks.vcsFileAt,
      vcsRestoreRevision: mocks.vcsRestoreRevision,
    },
  };
});
vi.mock("@/workbench/messages", async (original) => ({
  ...(await original<typeof import("@/workbench/messages")>()),
  ask: mocks.ask,
}));
vi.mock("../dialogs", async (original) => ({
  ...(await original<typeof import("../dialogs")>()),
  confirmDialog: mocks.confirm,
}));
vi.mock("../ops", async (original) => ({
  ...(await original<typeof import("../ops")>()),
  saveAll: async () => {},
  readWorkingText: mocks.readWorkingText,
  writeFileText: mocks.writeFileText,
  runOp: async <T>(_title: string, fn: () => Promise<T>, opts: { success?: (value: T) => string }) => {
    const value = await fn();
    const message = opts.success?.(value);
    if (message) mocks.success.push(message);
    return value;
  },
}));

const { IpcError } = await import("@/platform/ipc");
const { getFilesFromRevision } = await import("../logChanges");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.success.length = 0;
  // The Trash refuses every file; a permanent delete works.
  mocks.call.mockImplementation(async (req: unknown) => {
    const del = req as { path?: string; permanently?: boolean | null } | string | null;
    if (typeof del === "object" && del?.path && !del.permanently)
      throw new IpcError({ kind: "unavailable", message: "no Trash", data: { type: "trashUnavailable" } });
    return del;
  });
});

it("counts only the changes applied: a declined permanent delete is not one", async () => {
  mocks.ask.mockResolvedValue({ button: "cancel", checked: false });
  await getFilesFromRevision([
    { path: "/p/kept.txt", from: { path: "/p/kept.txt", rev: "abc" } },
    { path: "/p/gone.txt" },
  ]);
  expect(mocks.vcsRestoreRevision).toHaveBeenCalledWith(["/p/kept.txt"], "abc");
  expect(mocks.ask).toHaveBeenCalledOnce();
  expect(mocks.success).toEqual(["Got 1 file from revision"]);
});

it("reports no success when nothing was applied", async () => {
  mocks.ask.mockResolvedValue({ button: "cancel", checked: false });
  await getFilesFromRevision([{ path: "/p/gone.txt" }]);
  expect(mocks.success).toEqual([]);

  mocks.ask.mockResolvedValue({ button: "delete", checked: false });
  await getFilesFromRevision([{ path: "/p/gone.txt" }, { path: "/p/other.txt" }]);
  expect(mocks.fsDelete.mock.calls.filter(([, permanently]) => permanently)).toHaveLength(2);
  expect(mocks.success).toEqual(["Got 2 files from revision"]);
});

it("gets Git files in the working tree without reading or writing a link target or decoding binary data", async () => {
  await getFilesFromRevision([
    { path: "/p/link", from: { path: "/p/link", rev: "abc" } },
    { path: "/p/image.png", from: { path: "/p/image.png", rev: "abc" } },
  ]);
  expect(mocks.readWorkingText).not.toHaveBeenCalled();
  expect(mocks.vcsFileAt).not.toHaveBeenCalled();
  expect(mocks.writeFileText).not.toHaveBeenCalled();
  expect(mocks.vcsRestoreRevision).toHaveBeenCalledWith(["/p/link", "/p/image.png"], "abc");
  expect(mocks.success).toEqual(["Got 2 files from revision"]);
});

it("uses the backend of each file when a project has several roots", async () => {
  const { useVcs } = await import("../store");
  const { roots, kinds } = useVcs.getState();
  useVcs.setState({ roots: ["/p", "/p/wc"], kinds: { "/p/wc": "subversion" } });
  try {
    await getFilesFromRevision([
      { path: "/p/image.png", from: { path: "/p/image.png", rev: "abc" } },
      { path: "/p/wc/text", from: { path: "/p/wc/text", rev: "42" } },
    ]);
    expect(mocks.vcsRestoreRevision).toHaveBeenCalledWith(["/p/image.png"], "abc");
    expect(mocks.writeFileText).toHaveBeenCalledWith("/p/wc/text", "revision text", { save: true });
    expect(mocks.success).toEqual(["Got 2 files from revision"]);
  } finally {
    useVcs.setState({ roots, kinds });
  }
});
