import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import type { FileProbe, PluginInfo, RemoteSession } from "@/bindings";
import * as dragOutModule from "@/platform/dragOut";
import * as ipcModule from "@/platform/ipc";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { CHANGES_DRAG, FILES_DRAG, REMOTE_FILES_DRAG, dragSession } from "@/ui";
import { PaneShownProvider } from "@/ui/paneShown";
import { provideRemoteHostService } from "@/workbench/contributions";
import { handleFileDrop, type FileDropDeps } from "@/workbench/fileDrop";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { usePlugins } from "../store";
import { FRAME_TAG, frameDocument } from "../views/frame";
import { WebView } from "../views/WebView";
import { MAX_DROPPED_FILE_BYTES, MAX_DROPPED_FILES } from "../views/webviewFileDrop";

const tauriWebview = vi.hoisted(() => ({
  handler: null as
    | null
    | ((event: {
        payload: { type: "enter" | "over" | "leave" | "drop"; position?: { x: number; y: number } };
      }) => void),
  unlisten: vi.fn(),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (handler: typeof tauriWebview.handler) => {
      tauriWebview.handler = handler;
      return tauriWebview.unlisten;
    },
  }),
}));

interface PostedCall {
  message: Record<string, unknown>;
  transfer?: Transferable[];
}

function makeDeps(dirs: string[] = []) {
  const opened: string[] = [];
  const deps: FileDropDeps = {
    isDir: async (p) => dirs.includes(p),
    openFile: async (p) => void opened.push(`file:${p}`),
    openProject: async (p) => void opened.push(`project:${p}`),
  };
  return { deps, opened };
}

function mountWebView(
  opts: {
    shown?: boolean;
    readFileBytes?: (path: string) => Promise<Uint8Array>;
    readFileRange?: (path: string, offset: number, length: number) => Promise<{ total: number; data: Uint8Array }>;
  } = {},
) {
  setPluginsBackend({
    ...createMemoryPluginsBackend([]),
    webPageUrl: async () => "about:blank",
    ...(opts.readFileBytes ? { readFileBytes: opts.readFileBytes } : {}),
    ...(opts.readFileRange ? { readFileRange: opts.readFileRange } : {}),
  });
  usePlugins.setState({
    plugins: [{ id: "dengliu.slack", hasCode: true, enabled: true, capabilities: [] } as unknown as PluginInfo],
  });
  const view = render(
    <PaneShownProvider value={opts.shown ?? true}>
      <WebView pluginId="dengliu.slack" view="slack" label="Slack" />
    </PaneShownProvider>,
  );
  return view;
}

async function setupFrame(container: HTMLElement, rect = { left: 10, top: 10, width: 200, height: 150 }) {
  const frame = await waitFor(() => {
    const f = container.querySelector("iframe");
    expect(f).not.toBeNull();
    return f!;
  });
  const wrap = frame.parentElement as HTMLElement;
  const domRect = {
    ...rect,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    x: rect.left,
    y: rect.top,
    toJSON: () => ({}),
  };
  vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(domRect);
  vi.spyOn(wrap, "getBoundingClientRect").mockReturnValue(domRect);
  const posted: PostedCall[] = [];
  vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(
    (m: unknown, _origin?: unknown, transfer?: unknown) => {
      posted.push({
        message: m as Record<string, unknown>,
        transfer: Array.isArray(transfer) ? (transfer as Transferable[]) : undefined,
      });
    },
  );
  const send = (data: object) => {
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { tag: FRAME_TAG, ...data }, source: frame.contentWindow }),
      );
    });
  };
  return { frame, wrap, posted, send };
}

beforeEach(() => {
  tauriWebview.handler = null;
  tauriWebview.unlisten.mockClear();
  useProject.setState({ project: { root: "/project", name: "project" } } as never);
  useRemote.setState({ session: null });
});

afterEach(() => {
  setPluginsBackend(null);
  provideRemoteHostService(undefined);
  usePlugins.setState({ plugins: [] });
  useProject.setState({ project: null } as never);
  useRemote.setState({ session: null });
  vi.restoreAllMocks();
});

describe("frame-bridge file drop API", () => {
  it("opts in/out on first/last onFileDrop listener, cleans up on pagehide, and delivers drop & drag-state events", () => {
    const script = /<script>([\s\S]*)<\/script>/.exec(frameDocument("", { dark: true, vars: {} }))![1]!;
    const parent = { postMessage: vi.fn() };
    const handlers = new Map<string, Array<(e: unknown) => void>>();
    const root = document.createElement("html");
    const frameWindow = {
      parent,
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        const list = handlers.get(type) ?? [];
        list.push(fn);
        handlers.set(type, list);
      },
      openidea: undefined as unknown,
    };
    new Function("window", "document", script)(frameWindow, { documentElement: root });
    const api = frameWindow.openidea as {
      onFileDrop(fn: (files: Array<{ name: string; data: Uint8Array }>) => void): () => void;
      onFileDragState(fn: (state: { active: boolean }) => void): () => void;
    };
    const emit = (type: string, event: unknown) => {
      for (const fn of handlers.get(type) ?? []) fn(event);
    };

    const states: boolean[] = [];
    const offState = api.onFileDragState((s) => states.push(s.active));
    // Subscribing to drag state alone must NOT opt the frame into intercepting drops.
    expect(parent.postMessage).not.toHaveBeenCalled();

    const received1: Array<Array<{ name: string; data: Uint8Array }>> = [];
    const received2: Array<Array<{ name: string; data: Uint8Array }>> = [];
    const off1 = api.onFileDrop((files) => received1.push(files));
    const off2 = api.onFileDrop((files) => received2.push(files));
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    expect(parent.postMessage).toHaveBeenCalledWith({ tag: FRAME_TAG, fileDrop: true }, "*");

    // Messages from other sources or wrong tag are ignored.
    emit("message", { source: {}, data: { tag: FRAME_TAG, fileDragState: { active: true } } });
    emit("message", { source: parent, data: { tag: "other", fileDrop: [{ name: "x", data: Uint8Array.of(1) }] } });
    expect(states).toEqual([]);
    expect(received1).toEqual([]);

    emit("message", { source: parent, data: { tag: FRAME_TAG, fileDragState: { active: true } } });
    const file = { name: "hello.txt", data: Uint8Array.of(104, 105) };
    emit("message", { source: parent, data: { tag: FRAME_TAG, fileDrop: [file] } });
    expect(states).toEqual([true]);
    expect(received1).toEqual([[file]]);
    expect(received2).toEqual([[file]]);

    // Unsubscribing one listener keeps fileDrop enabled; unsubscribing the last disables it once.
    off1();
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    off2();
    off2();
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
    expect(parent.postMessage).toHaveBeenLastCalledWith({ tag: FRAME_TAG, fileDrop: false }, "*");

    // Re-subscribing opts back in, and pagehide opts back out.
    api.onFileDrop(() => {});
    expect(parent.postMessage).toHaveBeenLastCalledWith({ tag: FRAME_TAG, fileDrop: true }, "*");
    emit("pagehide", {});
    expect(parent.postMessage).toHaveBeenLastCalledWith({ tag: FRAME_TAG, fileDrop: false }, "*");

    offState();
    emit("message", { source: parent, data: { tag: FRAME_TAG, fileDragState: { active: false } } });
    expect(states).toEqual([true]);
  });
});

describe("WebView file drop host handling", () => {
  it("preserves default IDE drop behavior when the frame has not opted in", async () => {
    const readFileBytes = vi.fn(async () => Uint8Array.of(1, 2, 3));
    const view = mountWebView({ readFileBytes });
    const { frame, posted } = await setupFrame(view.container);
    document.elementFromPoint = () => frame;

    const { deps, opened } = makeDeps();
    await handleFileDrop(["/local/readme.md"], 50, 50, deps);
    expect(opened).toEqual(["file:/local/readme.md"]);
    expect(readFileBytes).not.toHaveBeenCalled();

    const drag = dragSession({ type: FILES_DRAG, payload: "/project/a.txt", paths: ["/project/a.txt"] });
    expect(drag.move(50, 50)).toBe(false);
    expect(drag.drop(50, 50)).toBe(false);
    expect(posted.filter((p) => "fileDrop" in p.message || "fileDragState" in p.message)).toEqual([]);
  });

  it("delivers FILES_DRAG and CHANGES_DRAG from a local project, strips folders, deduplicates drag state, and enforces caps", async () => {
    const contents = new Map<string, Uint8Array>([
      ["/project/a.txt", Uint8Array.of(65, 66)],
      ["/project/sub/b.png", Uint8Array.of(137, 80, 78, 71)],
      ["/project/huge.bin", new Uint8Array(MAX_DROPPED_FILE_BYTES + 1)],
      ["/project/changed.ts", Uint8Array.of(99)],
    ]);
    const readFileBytes = vi.fn(async (path: string) => {
      const data = contents.get(path);
      if (!data) throw new Error(`missing ${path}`);
      return data;
    });
    const view = mountWebView({ readFileBytes });
    const { wrap, frame, posted, send } = await setupFrame(view.container);
    // During pointer drag `.dragging iframe` disables pointer events on the iframe, so hover lands on `wrap`.
    document.elementFromPoint = () => wrap;

    send({ fileDrop: true });

    const firstPaths = ["/project/src/", "/project/a.txt", "/project/huge.bin", "/project/sub/b.png"];
    const drag = dragSession({
      type: FILES_DRAG,
      payload: firstPaths.join("\n"),
      paths: firstPaths,
    });
    expect(drag.move(50, 50)).toBe(true);
    expect(drag.move(55, 55)).toBe(true);
    expect(posted.filter((p) => "fileDragState" in p.message).map((p) => p.message.fileDragState)).toEqual([
      { active: true },
    ]);

    // On drop, `beginDrag`'s cleanup restores iframe pointer events, so the hit lands on `frame`.
    document.elementFromPoint = () => frame;
    expect(drag.drop(50, 50)).toBe(true);
    await waitFor(() => expect(posted.some((p) => "fileDrop" in p.message)).toBe(true));

    const dragStates = posted.filter((p) => "fileDragState" in p.message).map((p) => p.message.fileDragState);
    expect(dragStates).toEqual([{ active: true }, { active: false }]);

    const dropped = posted.find((p) => "fileDrop" in p.message)!;
    const files = dropped.message.fileDrop as Array<{ name: string; data: Uint8Array }>;
    expect(files.map((f) => f.name)).toEqual(["a.txt", "b.png"]);
    expect(files[0]!.data).toEqual(Uint8Array.of(65, 66));
    expect(files[1]!.data).toEqual(Uint8Array.of(137, 80, 78, 71));
    expect(dropped.transfer).toHaveLength(2);
    // Directory entry was skipped without touching readFileBytes.
    expect(readFileBytes).not.toHaveBeenCalledWith("/project/src/");
    expect(readFileBytes).not.toHaveBeenCalledWith("/project/src");

    // Commit Changes tree drag (`CHANGES_DRAG`).
    const changes = dragSession({
      type: CHANGES_DRAG,
      payload: "/project/changed.ts",
      paths: ["/project/changed.ts"],
    });
    expect(changes.drop(50, 50)).toBe(true);
    await waitFor(() => expect(posted.filter((p) => "fileDrop" in p.message)).toHaveLength(2));
    const changeFiles = posted.filter((p) => "fileDrop" in p.message)[1]!.message.fileDrop as Array<{
      name: string;
      data: Uint8Array;
    }>;
    expect(changeFiles).toEqual([{ name: "changed.ts", data: Uint8Array.of(99) }]);

    // Cap at MAX_DROPPED_FILES (10) even if more paths are dragged.
    for (let i = 0; i < MAX_DROPPED_FILES + 3; i++) contents.set(`/project/f${i}.txt`, Uint8Array.of(i));
    readFileBytes.mockClear();
    const manyPaths = Array.from({ length: MAX_DROPPED_FILES + 3 }, (_, i) => `/project/f${i}.txt`);
    const many = dragSession({
      type: FILES_DRAG,
      payload: manyPaths.join("\n"),
      paths: manyPaths,
    });
    expect(many.drop(50, 50)).toBe(true);
    await waitFor(() => expect(posted.filter((p) => "fileDrop" in p.message)).toHaveLength(3));
    const capped = posted.filter((p) => "fileDrop" in p.message)[2]!.message.fileDrop as Array<{ name: string }>;
    expect(capped).toHaveLength(MAX_DROPPED_FILES);
    expect(readFileBytes).toHaveBeenCalledTimes(MAX_DROPPED_FILES);

    // Unsubscribing disables interception immediately.
    send({ fileDrop: false });
    expect(dragSession({ type: FILES_DRAG, payload: "/project/a.txt", paths: ["/project/a.txt"] }).move(50, 50)).toBe(
      false,
    );
  });

  it("preserves exact path identity when a POSIX path contains a newline instead of splitting payload", async () => {
    const weirdPath = "/work/name\n/etc/passwd";
    const readFileBytes = vi.fn(async (path: string) => {
      if (path === weirdPath) return Uint8Array.of(42);
      throw new Error(`unexpected read of ${path}`);
    });
    const view = mountWebView({ readFileBytes });
    const { frame, posted, send } = await setupFrame(view.container);
    document.elementFromPoint = () => frame;
    send({ fileDrop: true });

    const drag = dragSession({
      type: FILES_DRAG,
      payload: weirdPath,
      paths: [weirdPath],
    });
    expect(drag.drop(50, 50)).toBe(true);
    await waitFor(() => expect(posted.some((p) => "fileDrop" in p.message)).toBe(true));

    expect(readFileBytes).toHaveBeenCalledTimes(1);
    expect(readFileBytes).toHaveBeenCalledWith(weirdPath);
    expect(readFileBytes).not.toHaveBeenCalledWith("/etc/passwd");
    const files = posted.find((p) => "fileDrop" in p.message)!.message.fileDrop as Array<{
      name: string;
      data: Uint8Array;
    }>;
    expect(files).toEqual([{ name: "passwd", data: Uint8Array.of(42) }]);
  });

  it("delivers FILES_DRAG from a remote SSH/Iroh project window via chunked readFileRange", async () => {
    useRemote.setState({ session: { id: "ssh-dev" } as unknown as RemoteSession });
    const size = 1024 * 1024 + 512;
    const remoteBytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) remoteBytes[i] = i % 251;

    const fsProbe = vi.spyOn(commands, "fsProbe").mockImplementation(async (path: string) => {
      if (path === "/remote/dir")
        return { status: "error", error: { kind: "invalidInput", message: "is a directory", data: null } };
      if (path === "/remote/huge.dat")
        return { status: "ok", data: { size: MAX_DROPPED_FILE_BYTES + 10, binary: true, tooLarge: true } as FileProbe };
      return { status: "ok", data: { size, binary: true, tooLarge: false } as FileProbe };
    });
    const readFileBytes = vi.fn(async () => {
      throw new Error("readFileBytes must not be used for remote project files");
    });
    const readFileRange = vi.fn(async (_path: string, offset: number, length: number) => ({
      total: size,
      data: remoteBytes.slice(offset, offset + length),
    }));

    const view = mountWebView({ readFileBytes, readFileRange });
    const { frame, posted, send } = await setupFrame(view.container);
    document.elementFromPoint = () => frame;
    send({ fileDrop: true });

    const remotePaths = ["/remote/dir", "/remote/huge.dat", "/remote/archive.bin"];
    const drag = dragSession({
      type: FILES_DRAG,
      payload: remotePaths.join("\n"),
      paths: remotePaths,
    });
    expect(drag.drop(50, 50)).toBe(true);
    await waitFor(() => expect(posted.some((p) => "fileDrop" in p.message)).toBe(true));

    expect(fsProbe).toHaveBeenCalledWith("/remote/archive.bin");
    expect(readFileBytes).not.toHaveBeenCalled();
    expect(readFileRange).toHaveBeenCalledTimes(2);
    const files = posted.find((p) => "fileDrop" in p.message)!.message.fileDrop as Array<{
      name: string;
      data: Uint8Array;
    }>;
    expect(files).toHaveLength(1);
    expect(files[0]!.name).toBe("archive.bin");
    expect(files[0]!.data.byteLength).toBe(size);
    expect(files[0]!.data[0]).toBe(0);
    expect(files[0]!.data[1024 * 1024]).toBe((1024 * 1024) % 251);
    expect(files[0]!.data[size - 1]).toBe((size - 1) % 251);
  });

  it("delivers REMOTE_FILES_DRAG from the Remote Host tool window via readRemoteFile without touching the edit cache", async () => {
    const readRemoteFile = vi.fn(async (_server: string, remotePath: string) => {
      if (remotePath === "/srv/folder") return null;
      return Uint8Array.of(79, 75);
    });
    provideRemoteHostService({ readRemoteFile });
    const readFileBytes = vi.fn(async () => {
      throw new Error("readFileBytes must not be called for Remote Host drops");
    });

    const view = mountWebView({ readFileBytes });
    const { wrap, frame, posted, send } = await setupFrame(view.container);
    document.elementFromPoint = () => wrap;
    send({ fileDrop: true });

    const drag = dragSession({
      type: REMOTE_FILES_DRAG,
      payload: JSON.stringify({ server: "prod", paths: ["/srv/folder", "/srv/logs/app:2026.log"] }),
    });
    expect(drag.move(50, 50)).toBe(true);
    document.elementFromPoint = () => frame;
    expect(drag.drop(50, 50)).toBe(true);
    await waitFor(() => expect(posted.some((p) => "fileDrop" in p.message)).toBe(true));

    expect(readRemoteFile).toHaveBeenCalledWith("prod", "/srv/folder", MAX_DROPPED_FILE_BYTES);
    expect(readRemoteFile).toHaveBeenCalledWith("prod", "/srv/logs/app:2026.log", MAX_DROPPED_FILE_BYTES);
    const files = posted.find((p) => "fileDrop" in p.message)!.message.fileDrop as Array<{
      name: string;
      data: Uint8Array;
    }>;
    expect(files).toEqual([{ name: "app:2026.log", data: Uint8Array.of(79, 75) }]);

    // Works identically in a remote SSH/Iroh window too (reads directly via readRemoteFile, never local fs).
    useRemote.setState({ session: { id: "ssh-dev" } as unknown as RemoteSession });
    readRemoteFile.mockResolvedValueOnce(Uint8Array.of(1, 2, 3));
    const remoteDrag = dragSession({
      type: REMOTE_FILES_DRAG,
      payload: JSON.stringify({ server: "prod", paths: ["/srv/logs/app:2026.log"] }),
    });
    expect(remoteDrag.drop(50, 50)).toBe(true);
    await waitFor(() => expect(posted.filter((p) => "fileDrop" in p.message)).toHaveLength(2));
    const remoteFiles = posted.filter((p) => "fileDrop" in p.message)[1]!.message.fileDrop as Array<{
      name: string;
      data: Uint8Array;
    }>;
    expect(remoteFiles).toEqual([{ name: "app:2026.log", data: Uint8Array.of(1, 2, 3) }]);
  });

  it("consumes OS Finder drops when visible and unobscured, including in remote windows, without stealing drops when hidden or obscured", async () => {
    const readFileBytes = vi.fn(async (path: string) => {
      if (path.endsWith("/folder")) throw new Error("not a file");
      return Uint8Array.of(10, 20, 30);
    });
    const view = mountWebView({ shown: true, readFileBytes });
    const { frame, posted, send } = await setupFrame(view.container);
    send({ fileDrop: true });

    // 1. Visible, unobscured frame consumes the OS drop and does not open an editor tab.
    document.elementFromPoint = () => frame;
    const first = makeDeps(["/Users/me/folder"]);
    await handleFileDrop(["/Users/me/folder", "/Users/me/shot.png"], 50, 50, first.deps);
    expect(first.opened).toEqual([]);
    await waitFor(() => expect(posted.some((p) => "fileDrop" in p.message)).toBe(true));
    const files = posted.find((p) => "fileDrop" in p.message)!.message.fileDrop as Array<{
      name: string;
      data: Uint8Array;
    }>;
    expect(files).toEqual([{ name: "shot.png", data: Uint8Array.of(10, 20, 30) }]);

    // 2. Also consumes local OS drops (and macOS cross-window file-promise drops) in a remote window.
    useRemote.setState({ session: { id: "ssh-dev" } as unknown as RemoteSession });
    await handleFileDrop(["/Users/me/promised.pdf"], 50, 50, first.deps);
    await waitFor(() => expect(posted.filter((p) => "fileDrop" in p.message)).toHaveLength(2));
    useRemote.setState({ session: null });

    // 3. Obscured by a modal or another tab on top: must NOT steal the drop.
    const modal = document.createElement("div");
    document.body.appendChild(modal);
    document.elementFromPoint = () => modal;
    const obscured = makeDeps();
    await handleFileDrop(["/Users/me/notes.md"], 50, 50, obscured.deps);
    expect(obscured.opened).toEqual(["file:/Users/me/notes.md"]);
    modal.remove();

    // 4. Hidden keep-alive tab (`PaneShownProvider value={false}`): must NOT steal OS or pointer drops.
    document.elementFromPoint = () => frame;
    view.rerender(
      <PaneShownProvider value={false}>
        <WebView pluginId="dengliu.slack" view="slack" label="Slack" />
      </PaneShownProvider>,
    );
    const hidden = makeDeps();
    await handleFileDrop(["/Users/me/code.ts"], 50, 50, hidden.deps);
    expect(hidden.opened).toEqual(["file:/Users/me/code.ts"]);
    expect(dragSession({ type: FILES_DRAG, payload: "/project/a.txt", paths: ["/project/a.txt"] }).move(50, 50)).toBe(
      false,
    );

    // 5. Switching back to visible automatically re-enables file drop without the page re-subscribing.
    view.rerender(
      <PaneShownProvider value={true}>
        <WebView pluginId="dengliu.slack" view="slack" label="Slack" />
      </PaneShownProvider>,
    );
    const restored = makeDeps();
    await handleFileDrop(["/Users/me/again.png"], 50, 50, restored.deps);
    expect(restored.opened).toEqual([]);
    await waitFor(() => expect(posted.filter((p) => "fileDrop" in p.message)).toHaveLength(3));
  });

  it("tracks deduplicated native Tauri drag-hover overlay state, ignores self drag-out, and skips zero-sized frames", async () => {
    vi.spyOn(ipcModule, "isTauri").mockReturnValue(true);
    const draggingOut = vi.spyOn(dragOutModule, "isDraggingOut").mockReturnValue(false);
    const view = mountWebView();
    const { frame, posted, send } = await setupFrame(view.container);
    document.elementFromPoint = () => frame;

    send({ fileDrop: true });
    await waitFor(() => expect(tauriWebview.handler).not.toBeNull());

    tauriWebview.handler!({ payload: { type: "enter", position: { x: 50, y: 50 } } });
    tauriWebview.handler!({ payload: { type: "over", position: { x: 55, y: 55 } } });
    // Outside frame bounds clears active state.
    tauriWebview.handler!({ payload: { type: "over", position: { x: 500, y: 500 } } });
    tauriWebview.handler!({ payload: { type: "over", position: { x: 60, y: 60 } } });
    // Self drag-out is ignored.
    draggingOut.mockReturnValue(true);
    tauriWebview.handler!({ payload: { type: "leave" } });
    draggingOut.mockReturnValue(false);
    tauriWebview.handler!({ payload: { type: "leave" } });

    expect(posted.filter((p) => "fileDragState" in p.message).map((p) => p.message.fileDragState)).toEqual([
      { active: true },
      { active: false },
      { active: true },
      { active: false },
    ]);

    // Zero-sized frame never intercepts OS drops.
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const zero = makeDeps();
    await handleFileDrop(["/Users/me/zero.txt"], 0, 0, zero.deps);
    expect(zero.opened).toEqual(["file:/Users/me/zero.txt"]);

    view.unmount();
    expect(tauriWebview.unlisten).toHaveBeenCalledOnce();
  });

  it("preserves backslashes in remote filenames while splitting native Windows paths", async () => {
    const readRemoteFile = vi.fn(async (_server: string, remotePath: string) => {
      if (remotePath === "/srv/a\\b.txt") return Uint8Array.of(65);
      return null;
    });
    provideRemoteHostService({ readRemoteFile });
    const readFileBytes = vi.fn(async () => Uint8Array.of(65));

    const view = mountWebView({ readFileBytes });
    const { frame, posted, send } = await setupFrame(view.container);
    document.elementFromPoint = () => frame;
    send({ fileDrop: true });

    // Remote Host path containing a literal backslash in its filename.
    document.elementFromPoint = () => frame;
    const remoteDrag = dragSession({
      type: REMOTE_FILES_DRAG,
      payload: JSON.stringify({ server: "prod", paths: ["/srv/a\\b.txt"] }),
    });
    expect(remoteDrag.drop(50, 50)).toBe(true);
    await waitFor(() => expect(posted.filter((p) => "fileDrop" in p.message)).toHaveLength(1));
    expect((posted.find((p) => "fileDrop" in p.message)!.message.fileDrop as Array<{ name: string }>)[0]!.name).toBe(
      "a\\b.txt",
    );

    // Native Windows drive and UNC paths still extract the leaf filename.
    document.elementFromPoint = () => frame;
    const winDrop = makeDeps();
    await handleFileDrop(["C:\\Users\\dev\\shot.png", "\\\\server\\share\\notes.txt"], 50, 50, winDrop.deps);
    await waitFor(() => expect(posted.filter((p) => "fileDrop" in p.message)).toHaveLength(2));
    const winFiles = posted.filter((p) => "fileDrop" in p.message)[1]!.message.fileDrop as Array<{ name: string }>;
    expect(winFiles.map((f) => f.name)).toEqual(["shot.png", "notes.txt"]);
  });

  it("skips remote files that shrink or change size mid-read instead of delivering zero-filled bytes", async () => {
    useRemote.setState({ session: { id: "ssh-dev" } as unknown as RemoteSession });
    const total = 1024 * 1024 + 128;
    vi.spyOn(commands, "fsProbe").mockResolvedValue({
      status: "ok",
      data: { size: total, binary: true, tooLarge: false } as FileProbe,
    });
    // First file shrinks mid-read (second chunk returns fewer bytes and smaller total); second file succeeds.
    const readFileRange = vi.fn(async (path: string, offset: number, length: number) => {
      if (path === "/remote/shrunk.bin") {
        if (offset === 0) return { total, data: new Uint8Array(length).fill(7) };
        return { total: offset + 16, data: new Uint8Array(16).fill(7) };
      }
      return { total, data: new Uint8Array(length).fill(9) };
    });

    const view = mountWebView({ readFileRange });
    const { frame, posted, send } = await setupFrame(view.container);
    document.elementFromPoint = () => frame;
    send({ fileDrop: true });

    const shrinkPaths = ["/remote/shrunk.bin", "/remote/stable.bin"];
    const drag = dragSession({ type: FILES_DRAG, payload: shrinkPaths.join("\n"), paths: shrinkPaths });
    expect(drag.drop(50, 50)).toBe(true);
    await waitFor(() => expect(posted.some((p) => "fileDrop" in p.message)).toBe(true));

    const files = posted.find((p) => "fileDrop" in p.message)!.message.fileDrop as Array<{
      name: string;
      data: Uint8Array;
    }>;
    expect(files).toHaveLength(1);
    expect(files[0]!.name).toBe("stable.bin");
    expect(files[0]!.data.byteLength).toBe(total);
  });

  it("excludes plugin overlays from file drops even when the overlay frame opts in", async () => {
    const readFileBytes = vi.fn(async () => Uint8Array.of(1, 2, 3));
    setPluginsBackend({
      ...createMemoryPluginsBackend([]),
      webPageUrl: async () => "about:blank",
      readFileBytes,
    });
    usePlugins.setState({
      plugins: [{ id: "acme.mascot", hasCode: true, enabled: true, capabilities: [] } as unknown as PluginInfo],
    });
    const overlay = {
      get: () => ({ anchor: "bottom-right" as const, width: 260, height: 140 }),
      place: () => ({ anchor: "bottom-right" as const, width: 260, height: 140 }),
    };
    const view = render(
      <PaneShownProvider value={true}>
        <WebView pluginId="acme.mascot" view="stage" label="stage" overlay={overlay} />
      </PaneShownProvider>,
    );
    const { frame, posted, send } = await setupFrame(view.container);
    document.elementFromPoint = () => frame;

    // Even if the overlay frame posts `{ fileDrop: true }`, host must never intercept drops.
    send({ fileDrop: true });

    const os = makeDeps();
    await handleFileDrop(["/Users/me/shot.png"], 50, 50, os.deps);
    expect(os.opened).toEqual(["file:/Users/me/shot.png"]);

    const ptr = dragSession({ type: FILES_DRAG, payload: "/project/a.txt", paths: ["/project/a.txt"] });
    expect(ptr.move(50, 50)).toBe(false);
    expect(ptr.drop(50, 50)).toBe(false);
    expect(readFileBytes).not.toHaveBeenCalled();
    expect(posted.filter((p) => "fileDrop" in p.message || "fileDragState" in p.message)).toEqual([]);
  });

  it("requires the iframe itself to be hit on drop, rejecting sibling corner buttons in header=none views", async () => {
    const readFileBytes = vi.fn(async () => Uint8Array.of(7, 8, 9));
    setPluginsBackend({
      ...createMemoryPluginsBackend([]),
      webPageUrl: async () => "about:blank",
      readFileBytes,
    });
    usePlugins.setState({
      plugins: [{ id: "dengliu.slack", hasCode: true, enabled: true, capabilities: [] } as unknown as PluginInfo],
    });
    const view = render(
      <PaneShownProvider value={true}>
        <WebView pluginId="dengliu.slack" view="slack" label="Slack" header="none" />
      </PaneShownProvider>,
    );
    const { wrap, frame, posted, send } = await setupFrame(view.container);
    // Simulate a corner Options button rendered inside `wrap` above the iframe (`header="none"`).
    const optionsButton = document.createElement("button");
    optionsButton.setAttribute("aria-label", "Options");
    wrap.appendChild(optionsButton);

    send({ fileDrop: true });

    // 1. OS Finder drop hitting the Options button inside `wrap` must NOT be intercepted.
    document.elementFromPoint = () => optionsButton;
    const osBtn = makeDeps();
    await handleFileDrop(["/Users/me/shot.png"], 50, 50, osBtn.deps);
    expect(osBtn.opened).toEqual(["file:/Users/me/shot.png"]);

    // 2. Project pointer drag hovering/dropping over the Options button must NOT activate hover or send bytes.
    const btnDrag = dragSession({ type: FILES_DRAG, payload: "/project/a.txt", paths: ["/project/a.txt"] });
    btnDrag.move(50, 50);
    btnDrag.drop(50, 50);
    expect(readFileBytes).not.toHaveBeenCalled();
    expect(posted.filter((p) => "fileDrop" in p.message || "fileDragState" in p.message)).toEqual([]);

    // 3. Project pointer drag hitting `wrap` on drop (not `frame`) must also NOT send bytes.
    document.elementFromPoint = () => wrap;
    const wrapDrag = dragSession({ type: FILES_DRAG, payload: "/project/a.txt", paths: ["/project/a.txt"] });
    // Hover over `wrap` while `.dragging` disables iframe pointer events still activates hover feedback.
    expect(wrapDrag.move(50, 50)).toBe(true);
    expect(posted.filter((p) => "fileDragState" in p.message).map((p) => p.message.fileDragState)).toEqual([
      { active: true },
    ]);
    // Dropping on `wrap` instead of `frame` clears hover without reading or delivering bytes.
    wrapDrag.drop(50, 50);
    expect(readFileBytes).not.toHaveBeenCalled();
    expect(posted.filter((p) => "fileDrop" in p.message)).toEqual([]);

    // 4. Dropping directly on `frame` delivers bytes cleanly.
    document.elementFromPoint = () => frame;
    const frameDrag = dragSession({ type: FILES_DRAG, payload: "/project/a.txt", paths: ["/project/a.txt"] });
    expect(frameDrag.drop(50, 50)).toBe(true);
    await waitFor(() => expect(posted.some((p) => "fileDrop" in p.message)).toBe(true));
    expect(readFileBytes).toHaveBeenCalledWith("/project/a.txt");
  });

  it("preserves already-collected Remote Host files while stopping remaining reads on cancellation", async () => {
    const readRemoteFile = vi.fn(async (_server: string, remotePath: string) => {
      if (remotePath === "/srv/first.txt") return Uint8Array.of(1, 2);
      if (remotePath === "/srv/second.txt") {
        throw new ipcModule.IpcError({ kind: "cancelled", message: "Cancelled", data: null });
      }
      return Uint8Array.of(9);
    });
    provideRemoteHostService({ readRemoteFile });

    const view = mountWebView();
    const { frame, posted, send } = await setupFrame(view.container);
    document.elementFromPoint = () => frame;
    send({ fileDrop: true });

    const drag = dragSession({
      type: REMOTE_FILES_DRAG,
      payload: JSON.stringify({ server: "prod", paths: ["/srv/first.txt", "/srv/second.txt", "/srv/third.txt"] }),
    });
    expect(drag.drop(50, 50)).toBe(true);
    await waitFor(() => expect(posted.some((p) => "fileDrop" in p.message)).toBe(true));

    expect(readRemoteFile).toHaveBeenCalledTimes(2);
    expect(readRemoteFile).not.toHaveBeenCalledWith("prod", "/srv/third.txt", MAX_DROPPED_FILE_BYTES);
    expect(posted.find((p) => "fileDrop" in p.message)!.message.fileDrop).toEqual([
      { name: "first.txt", data: Uint8Array.of(1, 2) },
    ]);
  });
});
