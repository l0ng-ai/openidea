import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ProjectInfo } from "@/bindings";
import { setCommandsRunElsewhere } from "@/platform/choosePath";
import { useFormFactor } from "@/platform/formFactor";
import { useProject } from "@/platform/project";
import { setMachineRoute } from "@/platform/tauriCore";

const mocks = vi.hoisted(() => ({
  tauri: true,
  remote: false,
  web: false,
  openDialog: vi.fn(),
  invokeLocal: vi.fn(),
  agentStageAttachment: vi.fn(),
  clipboardFileList: vi.fn(),
  dragDrop: null as ((event: unknown) => void) | null,
  notify: vi.fn(),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (handler: (event: unknown) => void) => {
      mocks.dragDrop = handler;
      return Promise.resolve(() => {});
    },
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
      agentStageAttachment: (...args: unknown[]) => mocks.agentStageAttachment(...args),
      clipboardFileList: () => mocks.clipboardFileList(),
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

vi.mock("@/platform/tauriCore", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/tauriCore")>();
  return {
    ...real,
    invokeLocal: (...args: unknown[]) => mocks.invokeLocal(...args),
  };
});

vi.mock("@/workbench/contributions", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/workbench/contributions")>();
  return {
    ...real,
    notifications: () => ({ notify: mocks.notify }),
  };
});

import { Composer } from "./Composer";
import { attachmentCapabilityNotice, formatAttachmentSize } from "./composerModel";
import { composerDraft, updateComposer, useAgents } from "./store";

const ID = "composer-attachments-test";
const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

beforeEach(() => {
  mocks.tauri = true;
  mocks.remote = false;
  mocks.web = false;
  setCommandsRunElsewhere(false);
  setMachineRoute(null);
  mocks.openDialog.mockReset().mockResolvedValue(null);
  mocks.invokeLocal.mockReset().mockResolvedValue(null);
  mocks.agentStageAttachment.mockReset();
  mocks.clipboardFileList.mockReset().mockResolvedValue({ status: "ok", data: [] });
  mocks.dragDrop = null;
  mocks.notify.mockReset();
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
  setCommandsRunElsewhere(false);
  setMachineRoute(null);
  useFormFactor.setState({ formFactor: "desktop", touch: false });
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
    expect(screen.queryByRole("menuitem", { name: "Reference a File (@)" })).toBeNull();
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

  it("stages uploaded non-image files onto the project host in remote/web windows", async () => {
    mocks.remote = true;
    mocks.agentStageAttachment.mockResolvedValue({
      status: "ok",
      data: {
        path: "/remote/store/_drafts.attachments/abc123-spec.pdf",
        name: "spec.pdf",
        size: 12,
        mimeType: "application/pdf",
      },
    });

    const { container } = render(
      <Composer
        id={ID}
        placeholder="Ask"
        root="/workspace"
        projectRoot="/workspace"
        commands={[]}
        history={[]}
        config={[]}
        capabilities={{
          images: true,
          fork: true,
          rollback: true,
          steer: true,
          backgroundTasks: false,
          contextUsage: false,
          audio: false,
          documents: false,
        }}
        onSubmit={vi.fn()}
      />,
    );

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.accept).toBe("");
    const clickSpy = vi.spyOn(input, "click");

    fireEvent.click(screen.getByRole("button", { name: "Add Context" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Attach File…" }));
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(mocks.openDialog).not.toHaveBeenCalled();

    const pdf = new File(["%PDF-1.4\n%%"], "spec.pdf", { type: "application/pdf" });
    fireEvent.change(input, { target: { files: [pdf] } });

    await waitFor(() => {
      expect(mocks.agentStageAttachment).toHaveBeenCalledWith(null, "spec.pdf", expect.any(String));
      expect(composerDraft(ID).files).toEqual([
        {
          path: "/remote/store/_drafts.attachments/abc123-spec.pdf",
          rel: "spec.pdf",
          attached: true,
          size: 12,
          mimeType: "application/pdf",
          staged: true,
        },
      ]);
    });

    const chip = screen.getByText("spec.pdf").closest("span[title]");
    expect(chip?.getAttribute("title")).toContain("12 B");
    expect(chip?.getAttribute("title")).toContain("Staged read-only copy");
    expect(chip?.getAttribute("title")).toContain("PDF is sent as a file reference");
  });

  describe("files of this computer in a remote window", () => {
    // The first is a path the remote project also has: still this computer's file.
    const paths = ["/workspace/notes.md", "/Users/me/spec.pdf"];

    beforeEach(() => {
      mocks.remote = true;
      mocks.invokeLocal.mockImplementation((cmd: string, args: { path?: string }) => {
        if (cmd !== "fs_read_range") return Promise.resolve(null);
        if (args.path === "/Users/me/folder") return Promise.reject(new Error("Is a directory"));
        const total = args.path === "/Users/me/huge.bin" ? 26 * 1024 * 1024 : 5;
        return Promise.resolve({ offset: 0, data: btoa("bytes"), total });
      });
      mocks.agentStageAttachment.mockImplementation((_task: unknown, name: string) =>
        Promise.resolve({ status: "ok", data: { path: `/remote/store/${name}`, name, size: 5, mimeType: null } }),
      );
    });

    const renderComposer = () =>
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
      ).container;

    const paste = (container: HTMLElement) =>
      fireEvent.paste(container.querySelector(".cm-content")!, {
        clipboardData: {
          files: [new File([], "spec.pdf", { type: "application/pdf" })],
          types: ["Files"],
          getData: () => "",
        },
      });

    const expectStaged = () =>
      waitFor(() => {
        expect(composerDraft(ID).files.map((f) => [f.path, f.staged])).toEqual([
          ["/remote/store/notes.md", true],
          ["/remote/store/spec.pdf", true],
        ]);
        expect(composerDraft(ID).text).toBe("");
      });

    it("uploads pasted files", async () => {
      mocks.clipboardFileList.mockResolvedValue({ status: "ok", data: paths });
      paste(renderComposer());
      await expectStaged();
      expect(mocks.agentStageAttachment).toHaveBeenCalledWith(null, "spec.pdf", btoa("bytes"));
      expect(mocks.notify).not.toHaveBeenCalled();
    });

    it("uploads dropped files", async () => {
      renderComposer();
      await waitFor(() => expect(mocks.dragDrop).not.toBeNull());
      mocks.dragDrop!({ payload: { type: "drop", paths, position: { x: 0, y: 0 } } });
      await expectStaged();
    });

    it("reports a folder and a file over the limit, and uploads the rest", async () => {
      mocks.clipboardFileList.mockResolvedValue({
        status: "ok",
        data: ["/Users/me/folder", "/Users/me/huge.bin", "/Users/me/spec.pdf"],
      });
      paste(renderComposer());
      await waitFor(() => expect(composerDraft(ID).files.map((f) => f.rel)).toEqual(["spec.pdf"]));
      expect(mocks.notify.mock.calls.map(([n]) => [n.title, n.body])).toEqual([
        ["Cannot attach file", "folder"],
        ["File too large", "huge.bin is over 25 MB."],
      ]);
    });
  });

  it("opens the local file input instead of the desktop/host dialog on paired mobile clients", async () => {
    setCommandsRunElsewhere(true);
    setMachineRoute(() => null);
    mocks.agentStageAttachment.mockResolvedValue({
      status: "ok",
      data: {
        path: "/host/store/_drafts.attachments/phone-report.pdf",
        name: "report.pdf",
        size: 16,
        mimeType: "application/pdf",
      },
    });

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

    const pdf = new File(["%PDF-1.4\n%%EOF\n"], "report.pdf", { type: "application/pdf" });
    fireEvent.change(input, { target: { files: [pdf] } });

    await waitFor(() => {
      expect(mocks.agentStageAttachment).toHaveBeenCalledWith(null, "report.pdf", expect.any(String));
      expect(composerDraft(ID).files).toEqual([
        {
          path: "/host/store/_drafts.attachments/phone-report.pdf",
          rel: "report.pdf",
          attached: true,
          size: 16,
          mimeType: "application/pdf",
          staged: true,
        },
      ]);
    });
  });

  it("shows capability notices for unsupported media types and warns on oversized uploads", () => {
    const caps = {
      images: true,
      fork: true,
      rollback: true,
      steer: true,
      backgroundTasks: false,
      contextUsage: false,
      audio: false,
      documents: true,
    };
    expect(formatAttachmentSize(512)).toBe("512 B");
    expect(formatAttachmentSize(2048)).toBe("2.0 KB");
    expect(formatAttachmentSize(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(attachmentCapabilityNotice({ path: "/tmp/demo.mp4" }, caps)?.level).toBe("warning");
    expect(attachmentCapabilityNotice({ path: "/tmp/clip.wav" }, caps)?.level).toBe("warning");
    expect(attachmentCapabilityNotice({ path: "/tmp/clip.wav" }, { ...caps, audio: true })).toBeNull();
    expect(attachmentCapabilityNotice({ path: "/tmp/spec.pdf" }, caps)).toBeNull();
    expect(attachmentCapabilityNotice({ path: "/tmp/spec.pdf" }, { ...caps, documents: false })?.level).toBe("info");
    expect(attachmentCapabilityNotice({ path: "/tmp/notes.md" }, caps)).toBeNull();

    mocks.tauri = false;
    updateComposer(ID, {
      files: [{ path: "/tmp/demo.mp4", rel: "demo.mp4", attached: true }],
    });
    const { container } = render(
      <Composer
        id={ID}
        placeholder="Ask"
        root="/workspace"
        projectRoot="/workspace"
        commands={[]}
        history={[]}
        config={[]}
        capabilities={caps}
        onSubmit={vi.fn()}
      />,
    );

    const videoChip = screen.getByText("demo.mp4").closest("span[title]");
    expect(videoChip?.getAttribute("title")).toContain("Video is sent as a file reference");

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const huge = new File(["x"], "huge.bin", { type: "application/octet-stream" });
    Object.defineProperty(huge, "size", { value: 26 * 1024 * 1024 });
    fireEvent.change(input, { target: { files: [huge] } });
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "warning", title: "File too large" }));
    expect(mocks.agentStageAttachment).not.toHaveBeenCalled();
  });

  it("enables autocorrect, sentence capitalization, and predictive text on touch devices while leaving desktop off", () => {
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
    const content = container.querySelector<HTMLElement>(".cm-content")!;
    expect(content.getAttribute("spellcheck")).toBe("false");
    expect(content.getAttribute("autocorrect")).toBe("off");
    expect(content.getAttribute("autocapitalize")).toBe("off");
    expect(content.getAttribute("writingsuggestions")).toBe("false");
    expect(content.getAttribute("enterkeyhint")).toBeNull();

    act(() => useFormFactor.setState({ formFactor: "phone", touch: true }));
    expect(content.getAttribute("spellcheck")).toBe("true");
    expect(content.getAttribute("autocorrect")).toBe("on");
    expect(content.getAttribute("autocapitalize")).toBe("sentences");
    expect(content.getAttribute("writingsuggestions")).toBe("true");
    expect(content.getAttribute("enterkeyhint")).toBe("send");

    act(() => useProject.setState((s) => ({ ...s, settings: { agents: { sendWith: "modEnter" } } as never })));
    expect(content.getAttribute("enterkeyhint")).toBe("enter");
  });
});
