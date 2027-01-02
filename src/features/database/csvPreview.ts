/**
 * Streaming partial CSV/TSV preview reader for files too large to open as text:
 * reads bounded byte chunks via `fsReadRange`, decodes UTF-8 / UTF-16 incrementally
 * across chunk boundaries, detects delimiter and header using the normal Data tab's
 * rules, and holds incomplete trailing records until the next chunk arrives.
 */
import type { EditorInput } from "@/workbench/contributions";
import { DELIMITER_SAMPLE_CHARS, detectDelimiter, resolveCsvColumns, type CsvTable } from "./csv";

export const CSV_PREVIEW_KIND = "csv-preview";

/** Size of one backend byte-range read (matches `ide_vfs::MAX_RANGE_LEN`). */
export const CSV_PREVIEW_CHUNK_BYTES = 1024 * 1024;

/** Maximum bytes read per user step when searching for complete records. */
export const CSV_PREVIEW_MAX_BYTES_PER_LOAD = 4 * 1024 * 1024;

/** Files past this size are refused by the text editor (`ide_vfs::MAX_OPEN_SIZE`). */
export const MAX_OPEN_TEXT_SIZE = 512 * 1024 * 1024;

/** Matches `ide_vfs::SNIFF_LEN` for BOM-less UTF-16 detection. */
const ENCODING_SNIFF_BYTES = 8 * 1024;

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

/** True when the opening bytes of `chunks` start with a UTF-8 or UTF-16 BOM. */
function chunksHaveLeadingBom(chunks: readonly Uint8Array[], totalLen: number): boolean {
  if (totalLen < 2) return false;
  let b0 = -1;
  let b1 = -1;
  let b2 = -1;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      if (b0 < 0) b0 = chunk[i]!;
      else if (b1 < 0) b1 = chunk[i]!;
      else {
        b2 = chunk[i]!;
        break;
      }
    }
    if (b2 >= 0) break;
  }
  return (
    (b0 === 0xff && b1 === 0xfe) ||
    (b0 === 0xfe && b1 === 0xff) ||
    (totalLen >= 3 && b0 === 0xef && b1 === 0xbb && b2 === 0xbf)
  );
}

function concatBytes(chunks: readonly Uint8Array[], totalLen: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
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
  private headerChunks: Uint8Array[] = [];
  private headerByteLen = 0;
  private delimiter: string | null;
  private delimiterChunks: string[] = [];
  private delimiterSampleLen = 0;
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
      if (bytes.length > 0) {
        this.headerChunks.push(bytes);
        this.headerByteLen += bytes.length;
      }
      // Match `ide_vfs::encoding::decode`: decide immediately on a BOM, otherwise wait for the full 8 KiB sniff window or EOF.
      if (
        !eof &&
        this.headerByteLen < ENCODING_SNIFF_BYTES &&
        !chunksHaveLeadingBom(this.headerChunks, this.headerByteLen)
      ) {
        return 0;
      }
      payload = this.headerByteLen > 0 ? concatBytes(this.headerChunks, this.headerByteLen) : new Uint8Array(0);
      this.headerChunks = [];
      this.headerByteLen = 0;
      const { encoding, bomLength } = detectChunkEncoding(payload);
      this.encoding = encoding;
      // Strip the leading BOM once (matching `ide_vfs::encoding::decode`), leaving any subsequent U+FEFF intact.
      this.decoder = new TextDecoder(encoding, { fatal: false, ignoreBOM: true });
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
      if (text.length > 0) {
        this.delimiterChunks.push(text);
        this.delimiterSampleLen += text.length;
      }
      // Wait strictly past `DELIMITER_SAMPLE_CHARS` (or EOF) so `detectDelimiter`'s `text.length > SAMPLE`
      // branch and `lastIndexOf("\n", SAMPLE)` see the exact same window as `parseCsv` on the full text.
      if (!eof && this.delimiterSampleLen <= DELIMITER_SAMPLE_CHARS) {
        return 0;
      }
      input = this.delimiterChunks.length === 1 ? this.delimiterChunks[0]! : this.delimiterChunks.join("");
      this.delimiterChunks = [];
      this.delimiterSampleLen = 0;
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
