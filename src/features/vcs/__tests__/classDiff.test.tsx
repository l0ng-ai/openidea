import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import type { EditorInput } from "@/workbench/contributions";

const mocks = vi.hoisted(() => ({
  virtualDocument: vi.fn(),
  lspVirtualDocument: vi.fn(),
  vcsFileAt: vi.fn(),
  attachDocument: vi.fn(),
}));

vi.mock("@/platform/virtualDocs", async (original) => ({
  ...(await original<typeof import("@/platform/virtualDocs")>()),
  virtualDocument: mocks.virtualDocument,
}));

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      // What the host answers for a class file on disk.
      fsProbe: () => Promise.resolve({ status: "ok", data: { size: 9, binary: true, tooLarge: false } }),
      lspVirtualDocument: mocks.lspVirtualDocument,
      vcsFileAt: mocks.vcsFileAt,
      vcsFileMode: () => Promise.resolve({ status: "ok", data: "100644" }),
    },
  };
});

vi.mock("@/editor/api", async (original) => ({
  ...(await original<typeof import("@/editor/api")>()),
  attachDocument: (path: string) => {
    mocks.attachDocument(path);
    return Promise.reject(new Error("no document"));
  },
}));

import { DiffEditor } from "../DiffEditor";
import { readDiffSide } from "../diffInput";
import { IpcError } from "@/platform/ipc";
import { useVcs } from "../store";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);

const revisionOf = (uri: string): { repo: string; revision: string; path: string } => {
  const hex = uri.slice("git-revision:".length).split("/")[0]!;
  const bytes = Uint8Array.from(hex.match(/../g)!, (pair) => Number.parseInt(pair, 16));
  return JSON.parse(new TextDecoder().decode(bytes)) as { repo: string; revision: string; path: string };
};

const virtual = (uri: string, text: string) => ({
  uri,
  text,
  language_id: "java",
  title: "Example.class",
  description: null,
  decompiled: true,
  encoding: "utf-8",
  has_bom: false,
  can_reload_encoding: false,
});

beforeEach(() => {
  mocks.virtualDocument.mockReset();
  mocks.lspVirtualDocument.mockReset();
  mocks.vcsFileAt.mockReset();
  mocks.attachDocument.mockReset();
  useVcs.setState({ root: "/p", roots: ["/p"] });
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  useVcs.setState({ root: null, roots: [] });
});

describe("diffing decompiled classes", () => {
  it("reads a commit's class revision through the cached decompiled virtual document", async () => {
    mocks.virtualDocument.mockImplementation(async (uri: string) => virtual(uri, "class A { int v = 1; }"));
    const text = await readDiffSide("/p/out/A.class", { type: "rev", rev: OLD });
    expect(text).toBe("class A { int v = 1; }");
    expect(revisionOf(mocks.virtualDocument.mock.calls[0]![0])).toEqual({
      repo: "/p",
      revision: OLD,
      path: "/p/out/A.class",
    });
    expect(mocks.lspVirtualDocument).not.toHaveBeenCalled();
    expect(mocks.vcsFileAt).not.toHaveBeenCalled();
  });

  it("uses the renamed file's old path at the old revision and reads moving revisions again", async () => {
    mocks.lspVirtualDocument.mockResolvedValue({
      status: "ok",
      data: virtual("git-revision:", "class Old {}"),
    });
    expect(await readDiffSide("/p/out/A.class", { type: "rev", rev: ":0", path: "/p/old/Old.class" })).toBe(
      "class Old {}",
    );
    expect(revisionOf(mocks.lspVirtualDocument.mock.calls[0]![0])).toEqual({
      repo: "/p",
      revision: ":0",
      path: "/p/old/Old.class",
    });
    expect(mocks.virtualDocument).not.toHaveBeenCalled();
  });

  it("leaves normal text revisions on vcsFileAt", async () => {
    mocks.vcsFileAt.mockResolvedValue({ status: "ok", data: "const a = 1;\n" });
    expect(await readDiffSide("/p/src/a.ts", { type: "rev", rev: "r1" })).toBe("const a = 1;\n");
    expect(mocks.virtualDocument).not.toHaveBeenCalled();
  });

  it("decompiles the working copy and file sides through the working-copy revision", async () => {
    mocks.lspVirtualDocument.mockImplementation(async (uri: string) => ({
      status: "ok",
      data: virtual(uri, "class A { int v = 2; }"),
    }));
    expect(await readDiffSide("/p/out/A.class", { type: "worktree" })).toBe("class A { int v = 2; }");
    expect(revisionOf(mocks.lspVirtualDocument.mock.calls[0]![0])).toEqual({
      repo: "/p",
      revision: "WT",
      path: "/p/out/A.class",
    });
    expect(await readDiffSide("/p/out/A.class", { type: "file", path: "/p/other/B.class" })).toBe(
      "class A { int v = 2; }",
    );
    expect(revisionOf(mocks.lspVirtualDocument.mock.calls[1]![0])).toEqual({
      repo: "/p",
      revision: "WT",
      path: "/p/other/B.class",
    });
    expect(mocks.virtualDocument).not.toHaveBeenCalled();
  });

  it("treats a class absent at a revision or in the working copy as an empty side", async () => {
    mocks.lspVirtualDocument.mockRejectedValue(
      new IpcError({ kind: "notFound", message: "file is absent at this revision" }),
    );
    expect(await readDiffSide("/p/out/A.class", { type: "rev", rev: "HEAD" })).toBeNull();
    expect(await readDiffSide("/p/out/A.class", { type: "worktree" })).toBeNull();
    expect(mocks.vcsFileAt).not.toHaveBeenCalled();
  });

  it("reports decompile failures clearly", async () => {
    mocks.lspVirtualDocument.mockRejectedValue(new Error("Cannot decompile A.class at HEAD: no Java language server"));
    await expect(readDiffSide("/p/out/A.class", { type: "rev", rev: "HEAD" })).rejects.toThrow(
      "Cannot decompile A.class at HEAD: no Java language server",
    );
  });

  it("reports a class outside the open repositories", async () => {
    useVcs.setState({ root: null, roots: [] });
    await expect(readDiffSide("/elsewhere/A.class", { type: "rev", rev: "r1" })).rejects.toThrow(
      /not in an open repository/,
    );
  });

  it("shows the decompiled Java of both revisions in the diff viewer", async () => {
    mocks.virtualDocument.mockImplementation(async (uri: string) => {
      const revision = revisionOf(uri).revision;
      return virtual(
        uri,
        revision === OLD ? "package p;\nclass A { int value = 1; }" : "package p;\nclass A { int value = 2; }",
      );
    });
    const input = {
      kind: "diff",
      key: "diff:/p/out/A.class",
      data: {
        path: "/p/out/A.class",
        left: { type: "rev", rev: OLD },
        right: { type: "rev", rev: NEW },
      },
    } as unknown as EditorInput;
    const mounted = render(<DiffEditor input={input} />);
    try {
      await waitFor(() => expect(mounted.container.textContent).toContain("class A { int value = 1; }"));
      expect(mounted.container.textContent).toContain("class A { int value = 2; }");
      expect(mocks.virtualDocument.mock.calls.map(([uri]) => revisionOf(uri).revision).sort()).toEqual([OLD, NEW]);
    } finally {
      mounted.unmount();
    }
  });

  it("shows a local class change against the decompiled working copy", async () => {
    mocks.lspVirtualDocument.mockImplementation(async (uri: string) => {
      const revision = revisionOf(uri).revision;
      return {
        status: "ok",
        data: virtual(
          uri,
          revision === "WT" ? "package p;\nclass A { int value = 2; }" : "package p;\nclass A { int value = 1; }",
        ),
      };
    });
    const input = {
      kind: "diff",
      key: "diff:/p/out/A.class",
      data: {
        path: "/p/out/A.class",
        left: { type: "rev", rev: "HEAD" },
        right: { type: "worktree" },
      },
    } as unknown as EditorInput;
    const mounted = render(<DiffEditor input={input} />);
    try {
      await waitFor(() => expect(mounted.container.textContent).toContain("class A { int value = 1; }"));
      expect(mounted.container.textContent).toContain("class A { int value = 2; }");
      expect(mocks.lspVirtualDocument.mock.calls.map(([uri]) => revisionOf(uri).revision).sort()).toEqual([
        "HEAD",
        "WT",
      ]);
      expect(mounted.queryByText("Binary files cannot be shown as text")).toBeNull();
      // The class on disk opens no document of its own, so its side can't be typed into.
      expect(mocks.attachDocument.mock.calls.map(([path]) => path)).not.toContain("/p/out/A.class");
      expect(mounted.container.querySelector('.cm-content[contenteditable="true"]')).toBeNull();
    } finally {
      mounted.unmount();
    }
  });
});
