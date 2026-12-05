import { describe, expect, it, vi } from "vitest";

const opened = vi.hoisted(() => [] as string[]);
const activeEditor = vi.hoisted(() => vi.fn());
vi.mock("@/editor/api", async (original) => ({
  ...(await original<typeof import("@/editor/api")>()),
  activeEditor,
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const ipc = await importOriginal<typeof import("@/platform/ipc")>();
  const doc = (path: string) => Promise.resolve({ status: "ok", data: { id: 3, path } });
  return {
    ...ipc,
    isTauri: () => true,
    commands: {
      ...ipc.commands,
      docOpen: (path: string) => (opened.push(`file ${path}`), doc(path)),
      docOpenVirtual: (uri: string) => (opened.push(`virtual ${uri}`), doc(uri)),
      docClose: () => Promise.resolve(),
    },
  };
});

const { withDocument, caretPoint } = await import("./ipc");

it("anchors Show Usages below a visible caret and inside the editor when the caret is offscreen", () => {
  const coordsAtPos = vi.fn(() => ({ left: 180, right: 181, top: 190, bottom: 210 }));
  activeEditor.mockReturnValue({
    view: {
      state: { selection: { main: { head: 0 } } },
      coordsAtPos,
      scrollDOM: { getBoundingClientRect: () => new DOMRect(100, 100, 600, 400) },
    },
  });
  expect(caretPoint(true)).toEqual({ x: 180, y: 210 });
  coordsAtPos.mockReturnValue({ left: 180, right: 181, top: 600, bottom: 620 });
  expect(caretPoint(true)).toEqual({ x: 300, y: 300 });
  activeEditor.mockReturnValue(null);
});

describe("withDocument", () => {
  it("opens a library type through its language server, a project file from disk", async () => {
    const uri = "jdt://contents/java.base/java.util/UUID.class?=demo/%5C/jdk%5C/lib%5C/jrt-fs.jar%60java.base";
    await withDocument(uri, async (doc) => doc);
    await withDocument("/p/src/App.java", async (doc) => doc);
    expect(opened).toEqual([`virtual ${uri}`, "file /p/src/App.java"]);
  });
});
