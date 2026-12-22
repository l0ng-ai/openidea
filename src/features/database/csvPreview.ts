/**
 * Streaming partial CSV/TSV preview reader for files too large to open as text:
 * reads bounded byte chunks via `fsReadRange`, decodes UTF-8 / UTF-16 incrementally
 * across chunk boundaries, detects delimiter and header using the normal Data tab's
 * rules, and holds incomplete trailing records until the next chunk arrives.
 */
import type { EditorInput } from "@/workbench/contributions";
import { detectDelimiter, resolveCsvColumns, type CsvTable } from "./csv";

export const CSV_PREVIEW_KIND = "csv-preview";

/** Size of one backend byte-range read (matches `ide_vfs::MAX_RANGE_LEN`). */
export const CSV_PREVIEW_CHUNK_BYTES = 1024 * 1024;

/** Maximum bytes read per user step when searching for complete records. */
export const CSV_PREVIEW_MAX_BYTES_PER_LOAD = 4 * 1024 * 1024;

/** Files past this size are refused by the text editor (`ide_vfs::MAX_OPEN_SIZE`). */
export const MAX_OPEN_TEXT_SIZE = 512 * 1024 * 1024;

/** Matches `ide_vfs::SNIFF_LEN` for BOM-less UTF-16 detection. */
const ENCODING_SNIFF_BYTES = 8 * 1024;

/** Matches `csv.ts`'s `SAMPLE` window for delimiter detection. */
const DELIMITER_SAMPLE_CHARS = 64 * 1024;

export interface CsvPreviewInputData {
  size: number;
}

export interface CsvPreviewSnapshot {
  delimiter: string;
  header: boolean;
  columns: string[];
  rowCount: number;
  cell: (row: number, col: number) => string;
}

export const csvPreviewInput = (path: string, size: number): EditorInput => ({
  kind: CSV_PREVIEW_KIND,
  key: `${CSV_PREVIEW_KIND}:${path}`,
  path,
  data: { size } satisfies CsvPreviewInputData,
});

export function decodeBase64Bytes(data: string): Uint8Array {
  if (!data) return new Uint8Array(0);
  const bin = atob(data);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function formatPreviewSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

export function formatPreviewPercent(loaded: number, total: number): string {
  if (total <= 0) return "100%";
  if (loaded <= 0) return "0%";
  if (loaded >= total) return "100%";
  const pct = (loaded / total) * 100;
  if (pct < 1) return "<1%";
  return `${Math.min(99, Math.round(pct))}%`;
}

export type PreviewEncoding = "utf-8" | "utf-16le" | "utf-16be";

function hasLeadingBom(bytes: Uint8Array): boolean {
  return (
    (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) ||
    (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)))
  );
}

/** True once opening raw bytes have enough structure (BOM, >= 8 KiB, or >= 2 terminated non-empty lines) to detect encoding reliably. */
function readyForEncodingDetection(bytes: Uint8Array): boolean {
  if (bytes.length >= ENCODING_SNIFF_BYTES || hasLeadingBom(bytes)) return true;
  let lines = 0;
  let nonEmpty = false;
  let hasNull = false;
  let lastBreak = -1;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0) {
      hasNull = true;
      continue;
    }
    if (b === 0x0a || b === 0x0d) {
      if (nonEmpty) {
        lines++;
        nonEmpty = false;
        lastBreak = i;
      }
      if (b === 0x0d) {
        if (bytes[i + 1] === 0x0a) i++;
        else if (bytes[i + 1] === 0 && bytes[i + 2] === 0x0a) i += 2;
      }
    } else if (b !== 0x20 && b !== 0x09) {
      nonEmpty = true;
    }
  }
  if (lines < 2) return false;
  // In BOM-less UTF-16LE, a trailing `0x0a` byte still needs its `0x00` partner byte.
  return !(hasNull && lastBreak === bytes.length - 1);
}

/** True once decoded text has at least two complete non-empty lines outside quotes for delimiter detection. */
function hasTwoNonEmptyLines(text: string): boolean {
  let lines = 0;
  let nonEmpty = false;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      quoted = !quoted;
      nonEmpty = true;
    } else if (!quoted && (ch === "\n" || ch === "\r")) {
      if (nonEmpty) {
        if (++lines >= 2) return true;
        nonEmpty = false;
      }
      if (ch === "\r" && text[i + 1] === "\n") i++;
    } else if (ch !== " " && ch !== "\t") {
      nonEmpty = true;
    }
  }
  return false;
}

/** Detects BOM or BOM-less UTF-16 byte order from the file's opening bytes, defaulting to UTF-8. */
export function detectChunkEncoding(bytes: Uint8Array): { encoding: PreviewEncoding; bomLength: number } {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { encoding: "utf-8", bomLength: 3 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { encoding: "utf-16le", bomLength: 2 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { encoding: "utf-16be", bomLength: 2 };
  }
  const sampleLen = Math.min(bytes.length, ENCODING_SNIFF_BYTES) & ~1;
  if (sampleLen >= 4) {
    let evenZeros = 0;
    let oddZeros = 0;
    for (let i = 0; i < sampleLen; i += 2) {
      if (bytes[i] === 0) evenZeros++;
      if (bytes[i + 1] === 0) oddZeros++;
    }
    const pairs = sampleLen / 2;
    if (oddZeros * 10 >= pairs * 3 && evenZeros * 20 <= pairs) return { encoding: "utf-16le", bomLength: 0 };
    if (evenZeros * 10 >= pairs * 3 && oddZeros * 20 <= pairs) return { encoding: "utf-16be", bomLength: 0 };
  }
  return { encoding: "utf-8", bomLength: 0 };
}

/**
 * Incremental RFC 4180 parser matching `parseDelimited(text, delimiter, true)` across
 * arbitrary byte chunk boundaries, including multi-byte characters, split CRLF,
 * split `""` escapes, and quoted multiline fields.
 */
export class CsvStreamParser {
  private readonly path: string;
  private decoder: TextDecoder | null = null;
  private encoding: PreviewEncoding = "utf-8";
  private headerBytes: Uint8Array | null = null;
  private delimiter: string | null;
  private delimiterSample = "";
  private row: string[] = [];
  private field = "";
  private quoted = false;
  private pendingQuote = false;
  private atRecordStart = true;
  private readonly records: string[][] = [];
  private maxWidth = 0;
  private bytesProcessed = 0;

  constructor(path: string) {
    this.path = path;
    this.delimiter = /\.tsv$/i.test(path) ? "\t" : null;
  }

  /** Complete records parsed so far (including the header record if present). */
  get recordCount(): number {
    return this.records.length;
  }

  /** Total file bytes consumed so far. */
  get bytesRead(): number {
    return this.bytesProcessed;
  }

  /** Detected delimiter (comma fallback before any text arrives). */
  get detectedDelimiter(): string {
    return this.delimiter ?? (/\.tsv$/i.test(this.path) ? "\t" : ",");
  }

  /** Feeds the next raw byte slice (`eof: true` when no more bytes follow in the file). Returns newly completed records. */
  pushBytes(bytes: Uint8Array, eof: boolean): number {
    this.bytesProcessed += bytes.length;
    let payload = bytes;
    if (!this.decoder) {
      if (this.headerBytes) {
        const merged = new Uint8Array(this.headerBytes.length + bytes.length);
        merged.set(this.headerBytes);
        merged.set(bytes, this.headerBytes.length);
        payload = merged;
        this.headerBytes = null;
      }
      if (!eof && !readyForEncodingDetection(payload)) {
        this.headerBytes = payload;
        return 0;
      }
      const { encoding, bomLength } = detectChunkEncoding(payload);
      this.encoding = encoding;
      this.decoder = new TextDecoder(encoding, { fatal: false });
      payload = bomLength > 0 ? payload.subarray(bomLength) : payload;
    }
    const text = this.decoder.decode(payload, { stream: !eof });
    return this.pushText(text, eof);
  }

  /** Returns a zero-copy read-only view of all complete records parsed so far (`O(columns)`). */
  snapshot(header?: boolean): CsvPreviewSnapshot {
    const { header: named, columns } = resolveCsvColumns(this.records, this.maxWidth, header);
    const offset = named ? 1 : 0;
    const rowCount = Math.max(0, this.records.length - offset);
    const records = this.records;
    return {
      delimiter: this.detectedDelimiter,
      header: named,
      columns,
      rowCount,
      cell: (row: number, col: number) => records[row + offset]?.[col] ?? "",
    };
  }

  /** Materializes a rectangular `CsvTable` from all complete records parsed so far. */
  table(header?: boolean): CsvTable {
    const snap = this.snapshot(header);
    const width = snap.columns.length;
    const rows = Array.from({ length: snap.rowCount }, (_, r) =>
      Array.from({ length: width }, (_, c) => snap.cell(r, c)),
    );
    return { delimiter: snap.delimiter, header: snap.header, columns: snap.columns, rows };
  }

  get detectedEncoding(): PreviewEncoding {
    return this.encoding;
  }

  private commitRow() {
    this.row.push(this.field);
    if (this.row.length > this.maxWidth) this.maxWidth = this.row.length;
    this.records.push(this.row);
    this.row = [];
    this.field = "";
    this.atRecordStart = true;
  }

  private pushText(text: string, eof: boolean): number {
    const before = this.records.length;
    let input = text;
    if (this.delimiter === null) {
      this.delimiterSample += text;
      if (!eof && this.delimiterSample.length < DELIMITER_SAMPLE_CHARS && !hasTwoNonEmptyLines(this.delimiterSample)) {
        return 0;
      }
      input = this.delimiterSample;
      this.delimiterSample = "";
      this.delimiter = detectDelimiter(input, this.path);
    }
    const sep = this.detectedDelimiter;
    let i = 0;

    if (this.pendingQuote && i < input.length) {
      this.pendingQuote = false;
      if (input[i] === '"') {
        this.field += '"';
        i++;
      } else {
        this.quoted = false;
      }
    }

    for (; i < input.length; i++) {
      const ch = input[i]!;
      if (this.quoted) {
        if (ch !== '"') {
          this.field += ch;
        } else if (i + 1 < input.length) {
          if (input[i + 1] === '"') {
            this.field += '"';
            i++;
          } else {
            this.quoted = false;
          }
        } else if (eof) {
          this.quoted = false;
        } else {
          this.pendingQuote = true;
        }
      } else if (ch === '"' && this.field === "") {
        this.quoted = true;
        this.atRecordStart = false;
      } else if (ch === sep) {
        this.row.push(this.field);
        this.field = "";
        this.atRecordStart = false;
      } else if (ch === "\n" || ch === "\r") {
        if (!this.atRecordStart) this.commitRow();
        if (ch === "\r" && input[i + 1] === "\n") i++;
      } else {
        this.field += ch;
        this.atRecordStart = false;
      }
    }

    if (eof) {
      this.pendingQuote = false;
      if (!this.atRecordStart) this.commitRow();
    }
    return this.records.length - before;
  }
}
