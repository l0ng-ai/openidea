import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useProject } from "@/platform/project";
import { usePlugins } from "./store";
import { useEditorRegistry } from "@/editor/api";
import { lspDoc } from "@/editor/lsp/lsp";
import { notifications, provideNotificationService, synchronizeDocumentIndexes } from "@/workbench/contributions";
import { setLocale, tx, txTemplate, useI18n } from "@/platform/i18n";

const mocks = vi.hoisted(() => ({
  files: vi.fn(),
  index: vi.fn(),
  invalidate: vi.fn(),
  cancel: vi.fn(),
  events: new Map<string, (e: any) => void>(),
  pluginEvent: null as null | ((e: any) => void),
}));
vi.mock("./backend", () => ({
  pluginsBackend: () => ({
    onEvent: (callback: (e: any) => void) => {
      mocks.pluginEvent = callback;
      return () => {
        mocks.pluginEvent = null;
      };
    },
  }),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    onIdeEvent: (type: string, callback: (e: any) => void) => {
      mocks.events.set(type, callback);
      return () => mocks.events.delete(type);
    },
    commands: {
      ...real.commands,
      pluginNavigationFiles: mocks.files,
      pluginNavigationIndex: mocks.index,
      pluginNavigationInvalidate: mocks.invalidate,
      cancelRequest: mocks.cancel,
    },
  };
});
const { fileNameMatches, startPluginNavigation } = await import("./navigation");
let off: () => void;
let view: EditorView | null = null;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.events.clear();
  mocks.files.mockResolvedValue({
    status: "ok",
    data: { paths: ["/project/A.java", "/project/A.xml"], indexing: false, extensions: ["xml", "java"] },
  });
  mocks.index.mockResolvedValue({ status: "ok", data: null });
  mocks.invalidate.mockResolvedValue({ status: "ok", data: null });
  mocks.cancel.mockResolvedValue(undefined);
  useProject.setState({ project: { root: "/project", trusted: true } as never });
  usePlugins.setState({
    plugins: [
      {
        id: "test",
        name: "MyBatis",
        version: "1",
        status: "active",
        contributions: [{ point: "documentIndexers", label: "xml, java" }],
      } as never,
    ],
  });
});
afterEach(() => {
  off?.();
  view?.destroy();
  view = null;
  vi.useRealTimers();
  usePlugins.setState({ plugins: [] });
  useProject.setState({ project: null });
});

it("prewarms once and indexes only changed paths after file events", async () => {
  off = startPluginNavigation();
  await vi.advanceTimersByTimeAsync(250);
  expect(mocks.files).toHaveBeenCalledTimes(1);
  expect(mocks.index.mock.calls[0]?.[0]).toEqual(["/project/A.java", "/project/A.xml"]);
  mocks.index.mockClear();
  mocks.events.get("fsChanged")?.({ created: [], modified: ["/project/A.xml"], removed: [] });
  await vi.advanceTimersByTimeAsync(250);
  expect(mocks.index.mock.calls[0]?.[0]).toEqual(["/project/A.xml"]);
  mocks.events.get("indexState")?.({ indexing: false, extensions: ["xml", "java"] });
  await vi.advanceTimersByTimeAsync(100);
  expect(mocks.files).toHaveBeenCalledTimes(1);
});

it("indexes unsaved editor changes and refreshes after same-version plugin reload", async () => {
  off = startPluginNavigation();
  await vi.advanceTimersByTimeAsync(250);
  const ctx = { doc: 1, path: "/project/A.xml", language: "xml", uiMode: "XML", readOnly: false };
  const extension = useEditorRegistry.getState().contributions.get("plugins.navigation")!;
  view = new EditorView({
    state: EditorState.create({ doc: "<mapper/>", extensions: [lspDoc.of(ctx), extension.extensions(ctx)] }),
  });
  await vi.advanceTimersByTimeAsync(250);
  mocks.index.mockClear();
  view.dispatch({ changes: { from: 7, insert: " " } });
  await vi.advanceTimersByTimeAsync(250);
  expect(mocks.index.mock.calls[0]?.[0]).toEqual(["/project/A.xml"]);
  mocks.pluginEvent?.({ type: "documentIndexesChanged" });
  await vi.advanceTimersByTimeAsync(250);
  expect(mocks.invalidate).toHaveBeenCalledWith(null);
  expect(mocks.files).toHaveBeenCalledTimes(2);
});

it("cancels outstanding work when project context changes", async () => {
  mocks.index.mockImplementation(() => new Promise(() => {}));
  off = startPluginNavigation();
  await vi.advanceTimersByTimeAsync(250);
  useProject.setState({ project: null });
  expect(mocks.cancel).toHaveBeenCalledTimes(1);
});

it("keeps warm indexes when API 1.0 reclaims an idle Wasm instance", async () => {
  off = startPluginNavigation();
  await vi.advanceTimersByTimeAsync(250);
  mocks.index.mockClear();
  mocks.pluginEvent?.({ type: "commandsChanged" });
  usePlugins.setState({ plugins: usePlugins.getState().plugins.map((p) => ({ ...p, status: "inactive" })) });
  await vi.advanceTimersByTimeAsync(250);
  expect(mocks.files).toHaveBeenCalledTimes(1);
  expect(mocks.index).not.toHaveBeenCalled();
});

it("flushes pending changes before usages or rename without waiting for the debounce", async () => {
  off = startPluginNavigation();
  await vi.advanceTimersByTimeAsync(250);
  mocks.index.mockClear();
  mocks.events.get("fsChanged")?.({ created: [], modified: ["/project/A.xml"], removed: [] });
  await synchronizeDocumentIndexes("/project/A.xml", "refactor");
  expect(mocks.index).toHaveBeenCalledExactlyOnceWith(["/project/A.xml"], expect.any(Number));
});

it("waits for an active batch, then indexes changes queued while it was running", async () => {
  off = startPluginNavigation();
  await vi.advanceTimersByTimeAsync(250);
  let resolve!: (result: { status: "ok"; data: null }) => void;
  mocks.index.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  mocks.events.get("fsChanged")?.({ created: [], modified: ["/project/A.xml"], removed: [] });
  await vi.advanceTimersByTimeAsync(40);
  mocks.events.get("fsChanged")?.({ created: [], modified: ["/project/A.java"], removed: [] });
  let settled = false;
  const waiting = synchronizeDocumentIndexes("/project/A.xml", "refactor").then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  resolve({ status: "ok", data: null });
  await waiting;
  expect(mocks.index).toHaveBeenLastCalledWith(["/project/A.java"], expect.any(Number));
});

it("refuses refactoring if a queued index batch failed", async () => {
  off = startPluginNavigation();
  await vi.advanceTimersByTimeAsync(250);
  mocks.index.mockResolvedValueOnce({ status: "error", error: { kind: "unavailable", message: "indexer failed" } });
  mocks.events.get("fsChanged")?.({ created: [], modified: ["/project/A.xml"], removed: [] });
  await expect(synchronizeDocumentIndexes("/project/A.xml", "refactor")).rejects.toThrow(
    "Plugin indexes could not be updated",
  );
});

it("lets usages go ahead, marked incomplete, while a failed batch keeps failing", async () => {
  off = startPluginNavigation();
  await vi.advanceTimersByTimeAsync(250);
  const failure = { status: "error", error: { kind: "unavailable", message: "indexer failed" } };
  mocks.index.mockResolvedValue(failure);
  mocks.events.get("fsChanged")?.({ created: [], modified: ["/project/A.xml"], removed: [] });
  await vi.advanceTimersByTimeAsync(40);
  // Every later search used to fail with "still updating" although nothing was running.
  await expect(synchronizeDocumentIndexes("/project/A.java", "usages")).resolves.toBe(false);
  await expect(synchronizeDocumentIndexes("/project/A.java", "usages")).resolves.toBe(false);
});

it("retries a failed batch before the next usages or refactoring", async () => {
  off = startPluginNavigation();
  await vi.advanceTimersByTimeAsync(250);
  mocks.index.mockResolvedValueOnce({ status: "error", error: { kind: "unavailable", message: "indexer failed" } });
  mocks.events.get("fsChanged")?.({ created: [], modified: ["/project/A.xml"], removed: [] });
  await vi.advanceTimersByTimeAsync(40);
  mocks.index.mockClear();
  await expect(synchronizeDocumentIndexes("/project/A.java", "refactor")).resolves.toBe(true);
  expect(mocks.index).toHaveBeenCalledWith(["/project/A.xml"], expect.any(Number));
  await expect(synchronizeDocumentIndexes("/project/A.java", "usages")).resolves.toBe(true);
});

it.each(["/project/notes.txt", "/external/Other.xml", "jdt://contents/Other.xml"])(
  "does not block unowned %s while a plugin batch is running",
  async (path) => {
    off = startPluginNavigation();
    await vi.advanceTimersByTimeAsync(250);
    mocks.index.mockImplementationOnce(() => new Promise(() => {}));
    mocks.events.get("fsChanged")?.({ created: [], modified: ["/project/A.xml"], removed: [] });
    await vi.advanceTimersByTimeAsync(40);
    await synchronizeDocumentIndexes(path, "refactor");
  },
);

it("keeps unrelated language-server queries available when plugin discovery fails", async () => {
  mocks.files.mockRejectedValue(new Error("Plugin file inventory is unavailable"));
  off = startPluginNavigation();
  await expect(synchronizeDocumentIndexes("/project/notes.txt", "refactor")).resolves.toBe(true);
  expect(mocks.index).not.toHaveBeenCalled();
});

it("indexes the first files of a large project and says which plugins it limits, what is missed and what to do", async () => {
  mocks.files.mockResolvedValue({
    status: "ok",
    data: { paths: ["/project/A.java"], indexing: false, extensions: ["java"], total: 28684, truncated: true },
  });
  useProject.setState({ project: { root: "/project", name: "big-demo", trusted: true } as never });
  const notify = vi.fn();
  const previous = notifications();
  const locale = useI18n.getState().locale;
  provideNotificationService({ notify } as never);
  try {
    await setLocale("zh");
    off = startPluginNavigation();
    await vi.advanceTimersByTimeAsync(250);
    expect(mocks.index.mock.calls[0]?.[0]).toEqual(["/project/A.java"]);
    expect(notify).toHaveBeenCalledTimes(1);
    const { title, body } = notify.mock.calls[0]![0];
    expect(tx(title)).toBe("插件导航索引已截断");
    expect(body).toBe(
      "MyBatis 只索引了 big-demo 中 28,684 个文件里的 1 个：这些插件提供的「转到声明」「查找用法」和行号栏标记覆盖不到其余文件。可以在项目视图中把不需要的文件夹（构建输出、依赖、生成的代码）标记为「已排除」，让项目文件数降到上限以内。",
    );
    // The balloon and the OS toast look the text up again: it stays whole.
    expect(txTemplate(body)).toBe(body);
  } finally {
    provideNotificationService(previous);
    await setLocale(locale);
  }
});

it("dispatches large queues in 128-file batches without per-batch invalidation and prioritizes active views", async () => {
  const bulk = Array.from({ length: 300 }, (_, i) => `/project/Bulk${i}.java`);
  mocks.files.mockResolvedValue({
    status: "ok",
    data: { paths: bulk, indexing: false, extensions: ["java"], total: 300, truncated: false },
  });
  off = startPluginNavigation();
  await vi.advanceTimersByTimeAsync(100);
  expect(mocks.index).toHaveBeenCalledTimes(3);
  expect(mocks.index.mock.calls[0]?.[0]).toHaveLength(128);
  expect(mocks.index.mock.calls[1]?.[0]).toHaveLength(128);
  expect(mocks.index.mock.calls[2]?.[0]).toHaveLength(44);
  expect(mocks.invalidate).not.toHaveBeenCalledWith(expect.any(Array));

  mocks.index.mockClear();
  const nextBulk = Array.from({ length: 200 }, (_, i) => `/project/Next${i}.java`);
  mocks.events.get("fsChanged")?.({ created: nextBulk, modified: [], removed: [] });
  const ctx = { doc: 2, path: "/project/Active.java", language: "java", uiMode: "Java", readOnly: false };
  const extension = useEditorRegistry.getState().contributions.get("plugins.navigation")!;
  view = new EditorView({
    state: EditorState.create({ doc: "class Active {}", extensions: [lspDoc.of(ctx), extension.extensions(ctx)] }),
  });
  await vi.advanceTimersByTimeAsync(200);
  expect(mocks.index).toHaveBeenCalledTimes(2);
  expect(mocks.index.mock.calls[0]?.[0][0]).toBe("/project/Active.java");
  expect(mocks.index.mock.calls[0]?.[0]).toHaveLength(128);
  expect(mocks.index.mock.calls[1]?.[0]).toHaveLength(73);
});

describe("a plugin that crashes on a batch", () => {
  const bulk = Array.from({ length: 300 }, (_, i) => `/project/Bulk${i}.java`);
  const heavy = bulk[200]!;
  const trap = { status: "error", error: { kind: "unavailable", message: "exceeded its CPU budget" } };
  const notify = vi.fn();
  let previous: ReturnType<typeof notifications>;
  beforeEach(() => {
    mocks.files.mockResolvedValue({
      status: "ok",
      data: { paths: bulk, indexing: false, extensions: ["java"], total: 300, truncated: false },
    });
    // The host clears the plugin's indexes while the call that trapped is still in flight.
    mocks.index.mockImplementation(async (paths: string[]) => {
      if (!paths.includes(heavy)) return { status: "ok", data: null };
      mocks.pluginEvent?.({ type: "documentIndexesChanged" });
      return trap;
    });
    previous = notifications();
    provideNotificationService({ notify } as never);
  });
  afterEach(() => provideNotificationService(previous));
  const crashed = () => mocks.index.mock.calls.filter(([paths]) => paths.includes(heavy)).length;

  it("backs off, stops background indexing after the third crash and notifies once", async () => {
    off = startPluginNavigation();
    await vi.advanceTimersByTimeAsync(250);
    expect(crashed()).toBe(1);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(crashed()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_250);
    expect(crashed()).toBe(2);
    await vi.advanceTimersByTimeAsync(60_250);
    expect(crashed()).toBe(3);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(crashed()).toBe(3);
    expect(mocks.files).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0]![0].title).toBe("Plugin navigation indexing incomplete");
  });

  it("keeps the streak when the failed reply arrives before the indexes are cleared", async () => {
    mocks.index.mockImplementation(async (paths: string[]) =>
      paths.includes(heavy) ? trap : { status: "ok", data: null },
    );
    off = startPluginNavigation();
    await vi.advanceTimersByTimeAsync(250);
    expect(notify).toHaveBeenCalledOnce();
    mocks.pluginEvent?.({ type: "documentIndexesChanged" });
    await vi.advanceTimersByTimeAsync(250);
    expect(mocks.files).toHaveBeenCalledTimes(1);
    expect(crashed()).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(crashed()).toBe(2);
    expect(notify).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "the plugin is updated",
      () => usePlugins.setState({ plugins: usePlugins.getState().plugins.map((p) => ({ ...p, version: "2" })) }),
    ],
    ["the project changes", () => useProject.setState({ project: { root: "/other", trusted: true } as never })],
  ])("indexes again at once when %s", async (_, change) => {
    off = startPluginNavigation();
    await vi.advanceTimersByTimeAsync(15_250 + 60_250);
    expect(crashed()).toBe(3);
    mocks.index.mockResolvedValue({ status: "ok", data: null });
    mocks.index.mockClear();
    change();
    await vi.advanceTimersByTimeAsync(250);
    expect(mocks.index).toHaveBeenCalledTimes(3);
  });

  it("lets refactoring retry once after background indexing stopped", async () => {
    off = startPluginNavigation();
    await vi.advanceTimersByTimeAsync(15_250 + 60_250);
    expect(crashed()).toBe(3);
    await expect(synchronizeDocumentIndexes("/project/Bulk0.java", "refactor")).rejects.toThrow(
      "Plugin indexes could not be updated",
    );
    expect(crashed()).toBe(4);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(crashed()).toBe(4);
    expect(notify).toHaveBeenCalledOnce();
  });

  it("forgets the streak after a full pass succeeds", async () => {
    off = startPluginNavigation();
    await vi.advanceTimersByTimeAsync(15_250);
    expect(crashed()).toBe(2);
    mocks.index.mockResolvedValue({ status: "ok", data: null });
    await vi.advanceTimersByTimeAsync(60_250);
    mocks.index.mockClear();
    // A later crash waits the first delay again, not the stop that a third crash in a row would mean.
    mocks.index.mockImplementationOnce(async () => {
      mocks.pluginEvent?.({ type: "documentIndexesChanged" });
      return trap;
    });
    mocks.events.get("fsChanged")?.({ created: [], modified: ["/project/Bulk0.java"], removed: [] });
    await vi.advanceTimersByTimeAsync(15_250);
    expect(mocks.index).toHaveBeenCalledTimes(4);
  });
});

describe("discovery retry while indexing", () => {
  it("does not schedule a 1s retry while inventory.indexing is true", async () => {
    mocks.files.mockResolvedValue({
      status: "ok",
      data: { paths: ["/project/A.java"], indexing: true, extensions: ["java"] },
    });
    off = startPluginNavigation();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.files).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.files).toHaveBeenCalledTimes(1);
  });

  it("clears a pending discovery retry in reset", async () => {
    mocks.files.mockRejectedValue(new Error("inventory unavailable"));
    off = startPluginNavigation();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.files).toHaveBeenCalledTimes(1);
    usePlugins.setState({
      plugins: usePlugins.getState().plugins.map((p) => ({ ...p, version: "2" })),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.files).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(mocks.files).toHaveBeenCalledTimes(3);
  });

  it("runs discovery after indexState(false) that arrived during an in-flight request", async () => {
    let resolve!: (value: { status: "ok"; data: { paths: string[]; indexing: boolean; extensions: string[] } }) => void;
    mocks.files.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    mocks.files.mockResolvedValue({
      status: "ok",
      data: { paths: ["/project/A.java"], indexing: false, extensions: ["java"] },
    });
    off = startPluginNavigation();
    await Promise.resolve();
    expect(mocks.files).toHaveBeenCalledTimes(1);
    mocks.events.get("indexState")?.({ indexing: false, extensions: ["java"] });
    resolve({
      status: "ok",
      data: { paths: ["/project/A.java"], indexing: true, extensions: ["java"] },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.files).toHaveBeenCalledTimes(2);
  });
});

it("matches file names exactly or with * and ?", () => {
  expect(fileNameMatches("BUILD", "BUILD")).toBe(true);
  expect(fileNameMatches("BUILD", "BUILD.bazel")).toBe(false);
  expect(fileNameMatches(".bazelrc", ".bazelrc")).toBe(true);
  expect(fileNameMatches("*.bzl.template", "x.bzl.template")).toBe(true);
  expect(fileNameMatches("*.bzl.template", "x.template")).toBe(false);
  expect(fileNameMatches("Dockerfile.?", "Dockerfile.1")).toBe(true);
  expect(fileNameMatches("Dockerfile.?", "Dockerfile.10")).toBe(false);
});

it("indexes extensionless files the indexer names, after edits and file events", async () => {
  mocks.files.mockResolvedValue({
    status: "ok",
    data: {
      paths: ["/project/pkg/BUILD"],
      indexing: false,
      extensions: ["bzl"],
      filenames: ["BUILD", "*.bzl.template"],
    },
  });
  off = startPluginNavigation();
  await vi.advanceTimersByTimeAsync(250);
  expect(mocks.index.mock.calls[0]?.[0]).toEqual(["/project/pkg/BUILD"]);
  mocks.index.mockClear();
  mocks.events.get("fsChanged")?.({
    created: ["/project/new/BUILD", "/project/x.bzl.template", "/project/x.template", "/project/BUILD.txt"],
    modified: [],
    removed: [],
  });
  await vi.advanceTimersByTimeAsync(250);
  expect(mocks.index.mock.calls[0]?.[0]).toEqual(["/project/new/BUILD", "/project/x.bzl.template"]);
});
