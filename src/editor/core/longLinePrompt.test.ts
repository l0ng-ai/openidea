import { beforeEach, describe, expect, it, vi } from "vitest";
import { commands } from "@/platform/ipc";
import {
  LONG_LINE_PROMPT_LINE_BYTES,
  LONG_LINE_PROMPT_MIN_BYTES,
  confirmOpenLongLineFile,
  formatFileSize,
  maxBytesWithoutNewline,
  probeLongSingleLine,
  sampleOffsetsForSize,
} from "./longLinePrompt";

const askMock = vi.hoisted(() => vi.fn());
const canOpenWithSystemAppMock = vi.hoisted(() => vi.fn(() => true));
const openWithSystemAppMock = vi.hoisted(() => vi.fn(async () => true));
const fsProbeMock = vi.hoisted(() => vi.fn());
const fsReadRangeMock = vi.hoisted(() => vi.fn());

vi.mock("@/workbench/messages", () => ({ ask: askMock }));
vi.mock("@/platform/fileManager", () => ({
  canOpenWithSystemApp: canOpenWithSystemAppMock,
  openWithSystemApp: openWithSystemAppMock,
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: { ...real.commands, fsProbe: fsProbeMock, fsReadRange: fsReadRangeMock },
  };
});

function toBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

beforeEach(() => {
  askMock.mockReset();
  canOpenWithSystemAppMock.mockReturnValue(true);
  openWithSystemAppMock.mockReset();
  fsProbeMock.mockReset();
  fsReadRangeMock.mockReset();
});

describe("longLinePrompt helpers", () => {
  it("measures longest run without LF or CR", () => {
    const data = new TextEncoder().encode("short\n" + "a".repeat(120) + "\r\n" + "b".repeat(40));
    expect(maxBytesWithoutNewline(data)).toBe(120);
  });

  it("computes bounded sample offsets only for files above the size threshold", () => {
    expect(sampleOffsetsForSize(LONG_LINE_PROMPT_MIN_BYTES - 1)).toEqual([]);
    expect(sampleOffsetsForSize(LONG_LINE_PROMPT_MIN_BYTES)).toEqual([0]);
    expect(sampleOffsetsForSize(1024 * 1024)).toEqual([0, 524288, 262144]);
  });

  it("formats file sizes clearly", () => {
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(256 * 1024)).toBe("256 KB");
    expect(formatFileSize(15 * 1024 * 1024)).toBe("15.0 MB");
  });
});

describe("probeLongSingleLine", () => {
  it("skips small, binary, or already tooLarge files without reading bytes", async () => {
    fsProbeMock.mockResolvedValueOnce({ status: "ok", data: { size: 4096, binary: false, tooLarge: false } });
    expect(await probeLongSingleLine("/p/small.js")).toBeNull();
    expect(fsReadRangeMock).not.toHaveBeenCalled();

    fsProbeMock.mockResolvedValueOnce({ status: "ok", data: { size: 2_000_000, binary: true, tooLarge: false } });
    expect(await probeLongSingleLine("/p/img.bin")).toBeNull();
    expect(fsReadRangeMock).not.toHaveBeenCalled();
  });

  it("returns null for large multi-line formatted files (JS/JSON/HTML)", async () => {
    const size = 2 * 1024 * 1024;
    fsProbeMock.mockResolvedValue({ status: "ok", data: { size, binary: false, tooLarge: false } });
    const normalChunk = "const value = 42;\n".repeat(2000);
    fsReadRangeMock.mockResolvedValue({
      status: "ok",
      data: { offset: 0, data: toBase64(normalChunk), total: size },
    });

    expect(await probeLongSingleLine("/p/large-formatted.js")).toBeNull();
  });

  it("detects minified JS or single-line JSON/HTML with a long line", async () => {
    const size = 1_500_000;
    fsProbeMock.mockResolvedValue({ status: "ok", data: { size, binary: false, tooLarge: false } });
    const minifiedJs = "/* header */\n" + "a=1;".repeat(Math.ceil(LONG_LINE_PROMPT_LINE_BYTES / 4) + 100);
    fsReadRangeMock.mockResolvedValue({
      status: "ok",
      data: { offset: 0, data: toBase64(minifiedJs), total: size },
    });

    const hit = await probeLongSingleLine("/p/app.min.js");
    expect(hit).not.toBeNull();
    expect(hit!.size).toBe(size);
    expect(hit!.sampledLineBytes).toBeGreaterThanOrEqual(LONG_LINE_PROMPT_LINE_BYTES);
    // Short-circuits after the first matching chunk.
    expect(fsReadRangeMock).toHaveBeenCalledTimes(1);
    expect(commands.fsProbe).toHaveBeenCalledWith("/p/app.min.js");
  });
});

describe("confirmOpenLongLineFile", () => {
  const setupMinifiedHit = () => {
    const size = 2_000_000;
    fsProbeMock.mockResolvedValue({ status: "ok", data: { size, binary: false, tooLarge: false } });
    fsReadRangeMock.mockResolvedValue({
      status: "ok",
      data: { offset: 0, data: toBase64("x".repeat(LONG_LINE_PROMPT_LINE_BYTES + 1000)), total: size },
    });
  };

  it("prompts and remembers approval when the user chooses Open Anyway", async () => {
    setupMinifiedHit();
    askMock.mockResolvedValue({ button: "open", checked: false });
    const approved = new Set<string>();

    expect(await confirmOpenLongLineFile("/p/bundle.js", approved)).toBe("open");
    expect(askMock).toHaveBeenCalledTimes(1);
    expect(approved.has("/p/bundle.js")).toBe(true);

    // Second open of the same path does not re-prompt.
    expect(await confirmOpenLongLineFile("/p/bundle.js", approved)).toBe("open");
    expect(askMock).toHaveBeenCalledTimes(1);
  });

  it("launches the associated system app when chosen", async () => {
    setupMinifiedHit();
    askMock.mockResolvedValue({ button: "external", checked: false });
    const approved = new Set<string>();

    expect(await confirmOpenLongLineFile("/p/report.html", approved)).toBe("external");
    expect(openWithSystemAppMock).toHaveBeenCalledWith("/p/report.html");
    expect(approved.has("/p/report.html")).toBe(false);
  });

  it("returns cancel without opening when dismissed", async () => {
    setupMinifiedHit();
    askMock.mockResolvedValue({ button: "cancel", checked: false });
    const approved = new Set<string>();

    expect(await confirmOpenLongLineFile("/p/huge.json", approved)).toBe("cancel");
    expect(openWithSystemAppMock).not.toHaveBeenCalled();
    expect(approved.has("/p/huge.json")).toBe(false);
  });
});
