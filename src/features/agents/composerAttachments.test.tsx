import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ProjectInfo } from "@/bindings";
import { useProject } from "@/platform/project";

const mocks = vi.hoisted(() => ({
  tauri: true,
  remote: false,
  web: false,
  openDialog: vi.fn(),
  choosePaths: vi.fn(),
  invokeLocal: vi.fn(),
  fsReadImage: vi.fn(),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: () => Promise.resolve(() => {}),
  }),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => mocks.tauri,
    commands: {
      ...real.commands,
      fsProbe: async () => ({ status: "ok", data: null }),
      fsReadImage: (...args: unknown[]) => mocks.fsReadImage(...args),
    },
  };
});

vi.mock("@/platform/remote", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/remote")>();
  return {
    ...real,
    isRemoteWindow: () => mocks.remote,
  };
});

vi.mock("@/platform/webBridge", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/webBridge")>();
  return {
    ...real,
    isWebMode: () => mocks.web,
  };
});

vi.mock("@/platform/dialog", () => ({
  open: (...args: unknown[]) => mocks.openDialog(...args),
}));

vi.mock("@/platform/choosePath", () => ({
  choosePaths: (...args: unknown[]) => mocks.choosePaths(...args),
}));

vi.mock("@/platform/tauriCore", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/tauriCore")>();
  return {
    ...real,
    invokeLocal: (...args: unknown[]) => mocks.invokeLocal(...args),
  };
});

import { Composer } from "./Composer";
import { composerDraft, useAgents } from "./store";

const ID = "composer-attachments-test";
const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

beforeEach(() => {
  mocks.tauri = true;
  mocks.remote = false;
  mocks.web = false;
  mocks.openDialog.mockReset().mockResolvedValue(null);
  mocks.choosePaths.mockReset().mockResolvedValue([]);
  mocks.invokeLocal.mockReset().mockResolvedValue(null);
  mocks.fsReadImage.mockReset().mockResolvedValue({ status: "ok", data: TINY_PNG_DATA_URL });
  useProject.setState({ project: { root: "/workspace", trusted: true } as ProjectInfo, settings: null });
  useAgents.setState({
    tasks: new Map(),
    entries: new Map(),
    composers: new Map(),
    queuedEdits: new Map(),
    stashes: [],
  });
});

afterEach(() => {
  cleanup();
});

describe("Composer Attach File…", () => {
  it("opens the native multi-file dialog on local desktop and routes images, workspace files, and external files", async () => {
    mocks.openDialog.mockResolvedValue(["/workspace/notes.md", "/tmp/report.pdf", "/tmp/shot.png"]);
    mocks.invokeLocal.mockImplementation((cmd: string, args: { path?: string }) =>
      cmd === "fs_read_image" && args.path === "/tmp/shot.png"
        ? Promise.resolve(TINY_PNG_DATA_URL)
        : Promise.resolve(null),
    );

    render(
      <Composer
        id={ID}
        placeholder="Ask"
        root="/workspace"
        projectRoot="/workspace"
        commands={[]}
        history={[]}
        config={[]}
        onSubmit={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Add Context" }));
    expect(screen.queryByRole("menuitem", { name: "Attach Image…" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Attach File…" }));

    await waitFor(() => {
      expect(mocks.openDialog).toHaveBeenCalledWith({
        multiple: true,
        title: "Attach File",
        defaultPath: "/workspace",
      });
    });

    await waitFor(() => {
      const draft = composerDraft(ID);
      expect(draft.images).toHaveLength(1);
      expect(draft.images[0]?.name).toBe("shot.png");
      expect(draft.files).toEqual([
        { path: "/workspace/notes.md", rel: "notes.md" },
        { path: "/tmp/report.pdf", rel: "report.pdf", attached: true },
      ]);
      expect(draft.text).toContain("@notes.md");
      expect(draft.text).toContain("[Image #1]");
    });
    expect(screen.getByTitle("/tmp/report.pdf")).toBeInTheDocument();
  });

  it("uses choosePaths and remote fsReadImage in remote desktop windows", async () => {
    mocks.remote = true;
    mocks.choosePaths.mockResolvedValue(["/workspace/data.csv", "/workspace/diagram.png"]);

    render(
      <Composer
        id={ID}
        placeholder="Ask"
        root="/workspace"
        projectRoot="/workspace"
        commands={[]}
        history={[]}
        config={[]}
        onSubmit={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Add Context" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Attach File…" }));

    await waitFor(() => {
      expect(mocks.choosePaths).toHaveBeenCalledWith({
        directory: false,
        title: "Attach File",
        defaultPath: "/workspace",
      });
    });

    await waitFor(() => {
      expect(mocks.fsReadImage).toHaveBeenCalledWith("/workspace/diagram.png");
      const draft = composerDraft(ID);
      expect(draft.images).toHaveLength(1);
      expect(draft.files).toEqual([{ path: "/workspace/data.csv", rel: "data.csv" }]);
    });
    expect(mocks.invokeLocal).not.toHaveBeenCalled();
  });

  it("falls back to the file input when outside Tauri", () => {
    mocks.tauri = false;
    const { container } = render(
      <Composer
        id={ID}
        placeholder="Ask"
        root="/workspace"
        projectRoot="/workspace"
        commands={[]}
        history={[]}
        config={[]}
        onSubmit={vi.fn()}
      />,
    );
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const clickSpy = vi.spyOn(input, "click");

    fireEvent.click(screen.getByRole("button", { name: "Add Context" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Attach File…" }));

    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(mocks.openDialog).not.toHaveBeenCalled();
  });
});
