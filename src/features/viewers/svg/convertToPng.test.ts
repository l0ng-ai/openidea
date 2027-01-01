import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EntryKind, ErrorKind } from "@/platform/ipc";
import { commands } from "@/platform/ipc";
import { onFileOperation } from "@/platform/fileOps";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { usePairedHost } from "@/platform/hostCommands";
import { useRemote } from "@/platform/remote";
import { _addEditor, _removeEditor, _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { menuGroupItems, notifications } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { activate } from "../index";
import { convertSvgToPng } from "./convertToPng";

vi.mock("@/workbench/messages", () => ({ confirm: vi.fn() }));
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: vi.fn(),
}));

const PATH = "/p/icons/logo.v2.svg";
const TARGET = "/p/icons/logo.v2.svg.png";
const svg = (attributes: string) => `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}/>`;
const failed = (kind: ErrorKind, message: string) => ({ status: "error" as const, error: { kind, message } });

const notify = vi.fn();
const drawn = vi.fn();
/** What the canvas encodes; null for one past the webview's limits. */
let png: Blob | null;
let decodable: boolean;

function files(source: string, existing: EntryKind | null) {
  vi.spyOn(commands, "fsReadText").mockResolvedValue({ status: "ok", data: source });
  vi.spyOn(commands, "fsEntryKind").mockResolvedValue(
    existing ? { status: "ok", data: existing } : failed("notFound", "Missing"),
  );
  return {
    create: vi.spyOn(commands, "fsCreateFileBytes").mockResolvedValue({ status: "ok", data: null }),
    replace: vi.spyOn(commands, "fsReplaceFileBytes").mockResolvedValue({ status: "ok", data: null }),
  };
}

beforeEach(() => {
  png = new Blob([new Uint8Array([0, 255])]);
  decodable = true;
  vi.mocked(notifications).mockReturnValue({ notify });
  vi.stubGlobal(
    "Image",
    class {
      naturalWidth = 0;
      naturalHeight = 0;
      set src(url: string) {
        const svg = decodeURIComponent(url);
        [this.naturalWidth, this.naturalHeight] = ["width", "height"].map((side) =>
          Number(new RegExp(` ${side}="(\\d+)"`).exec(svg)?.[1]),
        ) as [number, number];
      }
      decode = () => (decodable ? Promise.resolve() : Promise.reject(new Error("EncodingError")));
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    return { canvas: this, drawImage: drawn } as never;
  });
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(png));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(confirm).mockReset();
  notify.mockReset();
  drawn.mockReset();
});

describe("Convert to PNG", () => {
  it("writes the image next to the SVG", async () => {
    const { create, replace } = files(svg('width="40" height="20"'), null);
    await convertSvgToPng(PATH);
    expect(commands.fsReadText).toHaveBeenCalledWith(PATH);
    expect(drawn).toHaveBeenCalledWith(expect.anything(), 0, 0, 40, 20);
    expect(create).toHaveBeenCalledExactlyOnceWith(TARGET, "AP8=");
    expect(replace).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledExactlyOnceWith({ level: "info", title: "Converted to logo.v2.svg.png" });
  });

  it.each([
    ["its viewBox when it gives no size", 'viewBox="0 0 24 12"', [24, 12]],
    ["its viewBox when it gives percentages", 'width="100%" height="100%" viewBox="0 0 24 12"', [24, 12]],
    ["the size in its style", 'style="width: 512px; height: 256px" viewBox="0 0 24 24"', [512, 256]],
    ["the viewBox's proportions when it gives one side", 'width="48" viewBox="0 0 24 12"', [48, 24]],
    ["the default size when it gives nothing", "", [300, 150]],
  ])("draws an SVG at %s", async (_name, attributes, size) => {
    const { create } = files(svg(attributes), null);
    await convertSvgToPng(PATH);
    expect(drawn).toHaveBeenCalledExactlyOnceWith(expect.anything(), 0, 0, ...size);
    expect(create).toHaveBeenCalledOnce();
  });

  it("offers a new image to version control, but not a replaced one", async () => {
    const operations = vi.fn();
    const off = onFileOperation(operations);
    try {
      files(svg(""), "file");
      vi.mocked(confirm).mockResolvedValue(true);
      await convertSvgToPng(PATH);
      expect(operations).not.toHaveBeenCalled();
      files(svg(""), null);
      await convertSvgToPng(PATH);
      expect(operations).toHaveBeenCalledExactlyOnceWith({ kind: "created", paths: [TARGET] });
    } finally {
      off();
    }
  });

  it("replaces an existing image only when that is confirmed", async () => {
    const { create, replace } = files(svg('width="40"'), "file");
    vi.mocked(confirm).mockResolvedValueOnce(false);
    await convertSvgToPng(PATH);
    expect(replace).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();

    vi.mocked(confirm).mockResolvedValueOnce(true);
    await convertSvgToPng(PATH);
    expect(replace).toHaveBeenCalledExactlyOnceWith(TARGET, "AP8=");
    expect(create).not.toHaveBeenCalled();
  });

  it("writes nothing when the window moved to another host during the question", async () => {
    const { create, replace } = files(svg('width="40"'), "file");
    vi.mocked(confirm).mockImplementation(() => {
      usePairedHost.setState({ commands: [], host: false }, true);
      return Promise.resolve(true);
    });
    try {
      await convertSvgToPng(PATH);
    } finally {
      usePairedHost.setState(null, true);
    }
    expect([...create.mock.calls, ...replace.mock.calls]).toEqual([]);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "Server disconnected" }));
  });

  it.each([
    ["malformed XML", () => files("<svg></broken>", null), "The SVG source is not valid."],
    ["another kind of XML", () => files("<note/>", null), "The SVG source is not valid."],
    ["an SVG without its namespace", () => files('<svg width="5"/>', null), "The SVG source is not valid."],
    [
      "an SVG the webview can't draw",
      () => {
        decodable = false;
        return files(svg(""), null);
      },
      "The SVG source is not valid.",
    ],
    ["a folder with the image's name", () => files(svg(""), "dir"), `${TARGET} is a directory`],
    [
      "an image too large to draw",
      () => {
        png = null;
        return files(svg(""), null);
      },
      "Cannot convert the image to PNG",
    ],
    [
      "a target that can't be checked",
      () => {
        const writes = files(svg(""), null);
        vi.mocked(commands.fsEntryKind).mockResolvedValue(failed("permissionDenied", "Permission denied"));
        return writes;
      },
      "Permission denied",
    ],
  ])("reports %s and writes nothing", async (_name, prepare, body) => {
    const { create, replace } = prepare();
    await convertSvgToPng(PATH);
    expect([...create.mock.calls, ...replace.mock.calls]).toEqual([]);
    expect(notify).toHaveBeenCalledExactlyOnceWith({
      level: "error",
      title: "Cannot convert logo.v2.svg to PNG",
      body: expect.stringContaining(body),
    });
  });
});

describe("where Convert to PNG is offered", () => {
  let off: () => void;
  let editor: TextEditorHandle | null = null;
  const edit = (ctx: Partial<TextEditorHandle["ctx"]>, tabPath?: string) => {
    if (editor) _removeEditor(editor);
    editor = {
      view: {},
      tabId: "t",
      tabPath,
      ctx: { doc: 1, path: PATH, readOnly: false, ...ctx },
    } as TextEditorHandle;
    _addEditor(editor);
    _setActiveEditor(editor);
  };
  const offered = (paths: string[], dirs = paths.map(() => false)) =>
    menuGroupItems("projectView", { paths, dirs }).some((i) => "action" in i && i.action === "image.convertSvgToPng");

  beforeEach(() => {
    off = activate();
  });
  afterEach(() => {
    off();
    if (editor) _removeEditor(editor);
    editor = null;
    _setActiveEditor(null);
  });

  it("is in the Project view's menu of one SVG file", () => {
    expect(offered(["/p/a.svg"])).toBe(true);
    expect(offered(["/p/A.SVG"])).toBe(true);
    expect(offered(["/p/a.png"])).toBe(false);
    expect(offered(["/p/dir.svg"], [true])).toBe(false);
    expect(offered(["/p/a.svg", "/p/b.svg"])).toBe(false);
    expect(offered(["/lib/x.jar!/a.svg"])).toBe(false);
    expect(offered([])).toBe(false);
  });

  it("converts the menu's file, not the one in the editor", async () => {
    const { create } = files(svg('width="40"'), null);
    edit({});
    await executeAction("image.convertSvgToPng", "/p/other.svg");
    expect(create).toHaveBeenCalledExactlyOnceWith("/p/other.svg.png", "AP8=");
  });

  it("writes next to the path the tab shows, when the file is open under two", async () => {
    const { create } = files(svg('width="40"'), null);
    edit({}, "/p/public/logo.svg");
    await executeAction("image.convertSvgToPng");
    expect(create).toHaveBeenCalledExactlyOnceWith("/p/public/logo.svg.png", "AP8=");
  });

  it("is enabled for an editable SVG in the editor", () => {
    const enabled = () => isActionEnabled(getAction("image.convertSvgToPng")!);
    expect(enabled()).toBe(false);
    edit({});
    expect(enabled()).toBe(true);
    edit({ virtual: true } as never);
    expect(enabled()).toBe(false);
    edit({ readOnly: true });
    expect(enabled()).toBe(false);
    edit({ path: "/p/readme.md" });
    expect(enabled()).toBe(false);
  });

  it("is left out on a host that can't replace files", () => {
    useRemote.setState({ session: { commands: ["fs_read_text"] } } as never);
    try {
      expect(offered(["/p/a.svg"])).toBe(false);
    } finally {
      useRemote.setState({ session: null } as never);
    }
  });
});
