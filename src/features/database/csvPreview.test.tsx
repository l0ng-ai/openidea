import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTabs } from "@/editor/core/controller";
import { executeAction, registerActions } from "@/platform/actions";
import { commands, type ByteRange, type FileProbe } from "@/platform/ipc";
import { installKeyboardDispatcher, isMacHost } from "@/platform/keymap";
import {
  EditorShownProvider,
  maybeEditorService,
  provideEditorService,
  resolveFileEditor,
  type EditorInput,
  type EditorService,
} from "@/workbench/contributions";
import { parseCsv } from "./csv";
import {
  CSV_PREVIEW_KIND,
  CsvStreamParser,
  MAX_OPEN_TEXT_SIZE,
  csvPreviewInput,
  detectChunkEncoding,
  formatPreviewPercent,
  formatPreviewSize,
} from "./csvPreview";
import { CsvPreviewEditor } from "./CsvPreviewEditor";
import { DataView, EMPTY_SEARCH } from "./DataView";
import { activate as activateDatabase } from "./index";
import { activate as activateViewers } from "../viewers/index";

const ok = <T,>(data: T) => ({ status: "ok" as const, data });

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function encodeUtf16(text: string, littleEndian: boolean, withBom: boolean): Uint8Array {
  const out = new Uint8Array((withBom ? 2 : 0) + text.length * 2);
  let pos = 0;
  if (withBom) {
    out[pos++] = littleEndian ? 0xff : 0xfe;
    out[pos++] = littleEndian ? 0xfe : 0xff;
  }
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (littleEndian) {
      out[pos++] = code & 0xff;
      out[pos++] = code >> 8;
    } else {
      out[pos++] = code >> 8;
      out[pos++] = code & 0xff;
    }
  }
  return out;
}

function streamBytes(path: string, bytes: Uint8Array, chunkSize: number, header?: boolean) {
  const parser = new CsvStreamParser(path);
  for (let off = 0; off < bytes.length; off += chunkSize) {
    const slice = bytes.subarray(off, Math.min(bytes.length, off + chunkSize));
    const eof = off + slice.length >= bytes.length;
    parser.pushBytes(slice, eof);
  }
  if (bytes.length === 0) parser.pushBytes(new Uint8Array(0), true);
  return parser.table(header);
}

describe("CsvStreamParser", () => {
  it("matches parseCsv byte-for-byte across arbitrary chunk splits, UTF-8 multibyte, CRLF, multiline quotes, and escaped quotes", () => {
    const sample =
      '\uFEFFname,city,note\r\n"Zhang ""Wei"" 张伟",Beijing,"line 1\r\nline 2, with ""quotes"""\r\n\r\nLi Na,Shanghai,🚀 launch\n"Solo",Austin,end';
    const expected = parseCsv(sample, "/p/export.csv");
    const raw = encodeUtf8(sample);

    for (const chunkSize of [1, 2, 3, 5, 7, 13, 31, 64, raw.length]) {
      expect(streamBytes("/p/export.csv", raw, chunkSize)).toEqual(expected);
    }
  });

  it("handles TSV, semicolon CSV, and single-column empty quoted records identically to parseCsv", () => {
    const tsv = "id\tlabel\n1\talpha\n2\tbeta\n";
    expect(streamBytes("/p/data.tsv", encodeUtf8(tsv), 4)).toEqual(parseCsv(tsv, "/p/data.tsv"));

    const semi = "a;b;c\n1;2;3\n4;5;6";
    expect(streamBytes("/p/semi.csv", encodeUtf8(semi), 3)).toEqual(parseCsv(semi, "/p/semi.csv"));

    const single = 'name\nAlice\n""\nBob\n';
    expect(streamBytes("/p/single.csv", encodeUtf8(single), 2)).toEqual(parseCsv(single, "/p/single.csv"));
  });

  it("decodes UTF-16LE/BE with BOM and BOM-less UTF-16LE split across odd byte boundaries", () => {
    const text = "id,name\n1,Alice\n2,Bob\n";
    const expected = parseCsv(text, "/p/u16.csv");

    expect(streamBytes("/p/u16.csv", encodeUtf16(text, true, true), 5)).toEqual(expected);
    expect(streamBytes("/p/u16.csv", encodeUtf16(text, false, true), 5)).toEqual(expected);
    expect(streamBytes("/p/u16.csv", encodeUtf16(text, true, false), 5)).toEqual(expected);
    expect(detectChunkEncoding(encodeUtf16(text, true, false)).encoding).toBe("utf-16le");
  });

  it("holds incomplete trailing records until the next chunk arrives without emitting half rows", () => {
    const parser = new CsvStreamParser("/p/big.csv");
    const c1 = encodeUtf8('id,note\n1,ok\n2,"first ');
    const c2 = encodeUtf8('half\nsecond half"\n3,done\n');

    expect(parser.pushBytes(c1, false)).toBe(2); // Header + row 1 are complete; row 2 is mid-quote.
    expect(parser.table()).toEqual({
      delimiter: ",",
      header: true,
      columns: ["id", "note"],
      rows: [["1", "ok"]],
    });

    expect(parser.pushBytes(c2, true)).toBe(2);
    expect(parser.table()).toEqual({
      delimiter: ",",
      header: true,
      columns: ["id", "note"],
      rows: [
        ["1", "ok"],
        ["2", "first half\nsecond half"],
        ["3", "done"],
      ],
    });
  });

  it("detects delimiter and BOM-less UTF-16LE accurately even when opening chunks are tiny", () => {
    const cases: Array<{ path: string; text: string; bytes: Uint8Array; chunkSize: number; delimiter: string }> = [
      {
        path: "/p/wide-semi.csv",
        text: "customer_id;customer_name;amount\n1;Alice;10\n2;Bob;20\n",
        bytes: encodeUtf8("customer_id;customer_name;amount\n1;Alice;10\n2;Bob;20\n"),
        chunkSize: 8,
        delimiter: ";",
      },
      {
        path: "/p/bom-semi.csv",
        text: "\uFEFFa;b\n1;2\n",
        bytes: encodeUtf8("\uFEFFa;b\n1;2\n"),
        chunkSize: 4,
        delimiter: ";",
      },
      {
        path: "/p/leading-blanks.csv",
        text: "\n\n\n\n\na;b\n1;2\n",
        bytes: encodeUtf8("\n\n\n\n\na;b\n1;2\n"),
        chunkSize: 4,
        delimiter: ";",
      },
      {
        path: "/p/cjk-u16le.csv",
        text: "姓名,城市\n1,Beijing\n2,Shanghai\n",
        bytes: encodeUtf16("姓名,城市\n1,Beijing\n2,Shanghai\n", true, false),
        chunkSize: 4,
        delimiter: ",",
      },
      {
        path: "/p/quoted-multiline-semi.csv",
        text: '"a\nb\nc";col2\n1;2\n3;4\n',
        bytes: encodeUtf8('"a\nb\nc";col2\n1;2\n3;4\n'),
        chunkSize: 1,
        delimiter: ";",
      },
    ];
    for (const c of cases) {
      const result = streamBytes(c.path, c.bytes, c.chunkSize);
      expect(result.delimiter).toBe(c.delimiter);
      expect(result).toEqual(parseCsv(c.text, c.path));
    }
  });

  it("exposes a zero-copy snapshot with O(1) header toggle and short-row padding", () => {
    const parser = new CsvStreamParser("/p/ragged.csv");
    parser.pushBytes(encodeUtf8("a,b,c\n1,2\n3,4,5,6\n"), true);
    const withHeader = parser.snapshot();
    expect(withHeader.header).toBe(true);
    expect(withHeader.columns).toEqual(["a", "b", "c", "C4"]);
    expect(withHeader.rowCount).toBe(2);
    expect(withHeader.cell(0, 2)).toBe("");
    expect(withHeader.cell(1, 3)).toBe("6");

    const withoutHeader = parser.snapshot(false);
    expect(withoutHeader.header).toBe(false);
    expect(withoutHeader.rowCount).toBe(3);
    expect(withoutHeader.cell(0, 0)).toBe("a");
  });

  it("formats preview sizes and percentages accurately without claiming 100% while partial", () => {
    expect(formatPreviewSize(512)).toBe("512 B");
    expect(formatPreviewSize(1024 * 1024)).toBe("1.0 MB");
    expect(formatPreviewSize(600 * 1024 * 1024)).toBe("600 MB");
    expect(formatPreviewPercent(0, 600 * 1024 * 1024)).toBe("0%");
    expect(formatPreviewPercent(1024 * 1024, 600 * 1024 * 1024)).toBe("<1%");
    expect(formatPreviewPercent(599 * 1024 * 1024, 600 * 1024 * 1024)).toBe("99%");
    expect(formatPreviewPercent(600 * 1024 * 1024, 600 * 1024 * 1024)).toBe("100%");
  });
});

describe("file editor routing for oversized CSV/TSV", () => {
  const disposers: Array<() => void> = [];
  afterEach(() => {
    disposers.splice(0).forEach((d) => d());
    vi.restoreAllMocks();
  });

  it("routes oversized non-binary CSV/TSV to csv-preview while keeping normal CSVs, binary CSVs, and other large files intact", async () => {
    disposers.push(activateDatabase(), activateViewers());
    const probe = vi.spyOn(commands, "fsProbe");

    // > 512 MiB CSV -> csv-preview (1 probe call total).
    probe.mockResolvedValueOnce(ok<FileProbe>({ size: 600 * 1024 * 1024, binary: false, tooLarge: true }));
    const bigCsv = await resolveFileEditor("/p/export.csv");
    expect(bigCsv?.input).toMatchObject({
      kind: CSV_PREVIEW_KIND,
      path: "/p/export.csv",
      data: { size: 600 * 1024 * 1024 },
    });
    expect(probe).toHaveBeenCalledTimes(1);

    // > 512 MiB TSV -> csv-preview.
    probe.mockResolvedValueOnce(ok<FileProbe>({ size: 700 * 1024 * 1024, binary: false, tooLarge: true }));
    const bigTsv = await resolveFileEditor("/p/export.TSV");
    expect(bigTsv?.input.kind).toBe(CSV_PREVIEW_KIND);

    // Normal small CSV -> null (opens in text editor with CsvEditor wrapper), sharing ONE fsProbe call with viewers.hex!
    probe.mockClear();
    probe.mockResolvedValueOnce(ok<FileProbe>({ size: 4096, binary: false, tooLarge: false }));
    expect(await resolveFileEditor("/p/small.csv")).toBeNull();
    expect(probe).toHaveBeenCalledTimes(1);

    // Binary file named .csv -> falls through to Hex View.
    probe.mockResolvedValueOnce(ok<FileProbe>({ size: 600 * 1024 * 1024, binary: true, tooLarge: true }));
    expect((await resolveFileEditor("/p/corrupt.csv"))?.input.kind).toBe("binary");

    // Non-CSV huge file -> still opens in Hex View.
    probe.mockResolvedValueOnce(ok<FileProbe>({ size: 600 * 1024 * 1024, binary: false, tooLarge: true }));
    expect((await resolveFileEditor("/p/huge.log"))?.input.kind).toBe("binary");
  });
});

describe("CsvPreviewEditor component", () => {
  const disposers: Array<() => void> = [];

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    disposers.splice(0).forEach((d) => d());
    vi.restoreAllMocks();
  });

  it("loads chunks incrementally, toggles header without re-reading disk, hides Open as Text past 512 MiB, and opens Hex View", async () => {
    const openedHex: unknown[] = [];
    disposers.push(
      registerActions([
        { id: "viewers.openInHex", title: "Open in Hex View", run: ({ arg }) => void openedHex.push(arg) },
      ]),
    );

    const chunk1 = encodeUtf8('id,name\n1,Ada\n2,"Alice ');
    const chunk2 = encodeUtf8('Smith"\n3,Bob\n');
    const total = chunk1.length + chunk2.length;
    const readRange = vi.spyOn(commands, "fsReadRange").mockImplementation(async (_path, offset) => {
      if (offset === 0) return ok<ByteRange>({ offset: 0, data: toBase64(chunk1), total });
      return ok<ByteRange>({ offset: chunk1.length, data: toBase64(chunk2), total });
    });

    // Render with initialSize > 512 MiB first via a partial file (> chunk1 + chunk2) to check Open as Text visibility.
    const bigTotal = MAX_OPEN_TEXT_SIZE + 1024 * 1024;
    readRange.mockImplementationOnce(async () =>
      ok<ByteRange>({ offset: 0, data: toBase64(encodeUtf8("id,name\n1,Alice\n")), total: bigTotal }),
    );
    const { unmount } = render(<CsvPreviewEditor input={csvPreviewInput("/p/huge.csv", bigTotal)} />);
    expect(await screen.findByText(/Showing .* of 513 MB \(<1%\) — read-only preview\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open as Text" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open in Hex View" }));
    expect(openedHex).toEqual([{ path: "/p/huge.csv", size: bigTotal, binary: false }]);
    unmount();

    // Multi-chunk load where row 2 straddles chunk1 and chunk2; Load More completes it and reaches EOF.
    readRange.mockClear();
    render(<CsvPreviewEditor input={csvPreviewInput("/p/split.csv", total)} />);
    expect(await screen.findByText("Ada")).toBeTruthy();
    expect(screen.queryByText(/Alice/)).toBeNull();
    expect(screen.getByRole("button", { name: "Load More" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open as Text" })).toBeTruthy();
    expect(screen.getByText(/1 rows/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Load More" }));
    expect(await screen.findByText("Alice Smith")).toBeTruthy();
    expect(screen.getByText("Bob")).toBeTruthy();
    expect(screen.getByText(/Showing all .* — read-only preview\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load More" })).toBeNull();

    // Toggling "First row is header" re-interprets parsed records without extra backend reads.
    const readsBeforeToggle = readRange.mock.calls.length;
    fireEvent.click(screen.getByRole("checkbox", { name: "First row is header" }));
    await waitFor(() => expect(screen.getByText(/4 rows/)).toBeTruthy());
    expect(readRange.mock.calls.length).toBe(readsBeforeToggle);
  });

  it("bounds reads per step when a single row exceeds 4 MiB and surfaces the fallback notice", async () => {
    const oneMb = new Uint8Array(1024 * 1024).fill(0x61); // "aaa..."
    const b64OneMb = toBase64(oneMb);
    const total = 5 * 1024 * 1024 + 8;
    let calls = 0;
    vi.spyOn(commands, "fsReadRange").mockImplementation(async (_path, offset) => {
      calls++;
      if (offset < 4 * 1024 * 1024) return ok<ByteRange>({ offset, data: b64OneMb, total });
      return ok<ByteRange>({ offset, data: toBase64(encodeUtf8(",end\n1,2\n")), total });
    });

    render(<CsvPreviewEditor input={csvPreviewInput("/p/giant-row.csv", total)} />);
    expect(await screen.findByText(/No complete rows in the first 4\.0 MB/)).toBeTruthy();
    expect(calls).toBe(4);

    fireEvent.click(screen.getByRole("button", { name: "Load More" }));
    expect(await screen.findByText("end")).toBeTruthy();
  });

  it("keeps loaded rows visible on Load More error and retries cleanly", async () => {
    const chunk1 = encodeUtf8("id,city\n1,Seattle\n");
    const chunk2 = encodeUtf8("2,Austin\n");
    const total = chunk1.length + chunk2.length;
    let calls = 0;
    vi.spyOn(commands, "fsReadRange").mockImplementation(async () => {
      calls++;
      if (calls === 1) return ok<ByteRange>({ offset: 0, data: toBase64(chunk1), total });
      if (calls === 2) return { status: "error", error: { kind: "io", message: "disk busy", data: null } };
      return ok<ByteRange>({ offset: chunk1.length, data: toBase64(chunk2), total });
    });

    render(<CsvPreviewEditor input={csvPreviewInput("/p/retry.csv", total)} />);
    expect(await screen.findByText("Seattle")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Load More" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("Seattle")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Austin")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not hijack Find shortcuts while hidden in a keepAlive pane, and claims Find while shown", async () => {
    const chunk = encodeUtf8("id,city\n1,Seattle\n2,Austin\n");
    vi.spyOn(commands, "fsReadRange").mockResolvedValue(
      ok<ByteRange>({ offset: 0, data: toBase64(chunk), total: chunk.length }),
    );
    const paneId = useTabs.getState().activePane;
    const stopKeys = installKeyboardDispatcher(window);
    disposers.push(stopKeys);

    const mac = isMacHost();
    const findInit: KeyboardEventInit = {
      key: "f",
      code: "KeyF",
      metaKey: mac,
      ctrlKey: !mac,
      bubbles: true,
      cancelable: true,
    };
    const renderPane = (shown: boolean) => (
      <section data-pane-id={paneId}>
        <div data-testid="other-tab" tabIndex={0}>
          other editor
        </div>
        <EditorShownProvider value={shown}>
          <CsvPreviewEditor input={csvPreviewInput("/p/keepalive.csv", chunk.length)} />
        </EditorShownProvider>
      </section>
    );

    const { rerender } = render(renderPane(false));
    expect(await screen.findByText("Seattle")).toBeTruthy();

    // Hidden keepAlive preview must NOT intercept Find targeted at another tab in the same pane.
    const other = screen.getByTestId("other-tab");
    const hiddenEvent = new KeyboardEvent("keydown", findInit);
    other.dispatchEvent(hiddenEvent);
    expect(hiddenEvent.defaultPrevented).toBe(false);
    expect(screen.queryByRole("search", { name: "Search in results" })).toBeNull();

    // Once shown (same mounted instance, no remount), Find opens the preview's table search.
    rerender(renderPane(true));
    const shownEvent = new KeyboardEvent("keydown", findInit);
    screen.getByText("Seattle").dispatchEvent(shownEvent);
    expect(shownEvent.defaultPrevented).toBe(true);
    expect(await screen.findByRole("search", { name: "Search in results" })).toBeTruthy();
  });

  it("keeps header toggle changes made while Load More is in flight and reads past a 1-record first chunk", async () => {
    const chunk1 = encodeUtf8("id,name\n");
    const chunk2 = encodeUtf8("1,Ada\n");
    const chunk3 = encodeUtf8("2,Bob\n");
    const total = chunk1.length + chunk2.length + chunk3.length;
    let resolveChunk3!: (res: { status: "ok"; data: ByteRange }) => void;
    vi.spyOn(commands, "fsReadRange").mockImplementation(async (_path, offset) => {
      if (offset === 0) return ok<ByteRange>({ offset: 0, data: toBase64(chunk1), total });
      if (offset === chunk1.length) return ok<ByteRange>({ offset, data: toBase64(chunk2), total });
      return await new Promise((resolve) => {
        resolveChunk3 = resolve;
      });
    });

    render(<CsvPreviewEditor input={csvPreviewInput("/p/race.csv", total)} />);
    // Initial load reads chunk1 (header only) + chunk2 (row 1) within the 4 MiB cap so header detection is true on render.
    expect(await screen.findByText("Ada")).toBeTruthy();
    const headerBox = screen.getByRole("checkbox", { name: "First row is header" }) as HTMLInputElement;
    expect(headerBox.checked).toBe(true);

    // Start Load More (chunk3 hangs), toggle header off while in flight, then resolve chunk3.
    fireEvent.click(screen.getByRole("button", { name: "Load More" }));
    fireEvent.click(headerBox);
    expect(headerBox.checked).toBe(false);
    resolveChunk3(ok<ByteRange>({ offset: chunk1.length + chunk2.length, data: toBase64(chunk3), total }));

    expect(await screen.findByText("Bob")).toBeTruthy();
    expect(headerBox.checked).toBe(false);
    expect(screen.getByText(/3 rows/)).toBeTruthy();
  });

  it("wires viewers.openInHex to Hex View and Open as Text for 50–512 MiB CSVs", async () => {
    disposers.push(activateViewers());
    const previous = maybeEditorService();
    const openedInputs: EditorInput[] = [];
    const openedFiles: Array<{ path: string; opts: unknown }> = [];
    provideEditorService({
      openInput: async (input: EditorInput) => void openedInputs.push(input),
      openFile: async (path: string, opts?: unknown) => void openedFiles.push({ path, opts }),
    } as unknown as EditorService);
    disposers.push(() => provideEditorService(previous));

    const mediumSize = 100 * 1024 * 1024;
    vi.spyOn(commands, "fsReadRange").mockResolvedValue(
      ok<ByteRange>({ offset: 0, data: toBase64(encodeUtf8("id,name\n1,Ada\n")), total: mediumSize }),
    );
    render(<CsvPreviewEditor input={csvPreviewInput("/p/medium.csv", mediumSize)} />);
    expect(await screen.findByText("Ada")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open as Text" }));
    expect(openedFiles).toEqual([{ path: "/p/medium.csv", opts: { asText: true } }]);

    await executeAction("viewers.openInHex", { path: "/p/medium.csv", size: mediumSize, binary: false });
    expect(openedInputs).toMatchObject([
      { kind: "binary", path: "/p/medium.csv", data: { size: mediumSize, binary: false } },
    ]);
  });

  it("suppresses onReachEnd in DataView when search row filtering is active", () => {
    const onReachEnd = vi.fn();
    const columns = [{ name: "id", type: "" }];
    const value = (r: number) => `row-${r}`;
    const { rerender } = render(
      <DataView
        columns={columns}
        rowCount={100}
        value={value}
        panel={null}
        onPanelChange={() => {}}
        searchOpen={true}
        onSearchOpenChange={() => {}}
        search={{ ...EMPTY_SEARCH, query: "row-1", filterRows: true }}
        onSearchChange={() => {}}
        editable={false}
        plainText
        onReachEnd={onReachEnd}
      />,
    );
    const grid = screen.getByRole("grid");
    Object.defineProperty(grid, "scrollHeight", { configurable: true, value: 2400 });
    Object.defineProperty(grid, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(grid, "scrollTop", { configurable: true, value: 1950 });
    fireEvent.scroll(grid);
    expect(onReachEnd).not.toHaveBeenCalled();

    // Disabling filterRows re-enables onReachEnd on scroll near bottom.
    rerender(
      <DataView
        columns={columns}
        rowCount={100}
        value={value}
        panel={null}
        onPanelChange={() => {}}
        searchOpen={true}
        onSearchOpenChange={() => {}}
        search={{ ...EMPTY_SEARCH, query: "row-1", filterRows: false }}
        onSearchChange={() => {}}
        editable={false}
        plainText
        onReachEnd={onReachEnd}
      />,
    );
    fireEvent.scroll(grid);
    expect(onReachEnd).toHaveBeenCalledTimes(1);
  });
});
