/** A ZIP archive written in the browser: just enough for an Office document. */

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let bit = 0; bit < 8; bit++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(chunk: Uint8Array, crc: number): number {
  let c = ~crc;
  for (const byte of chunk) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

/** One file of the archive; its text may come in parts, so that a large one is never held whole. */
export interface ZipEntry {
  name: string;
  text: Iterable<string>;
}

interface Packed {
  name: Uint8Array;
  method: number;
  crc: number;
  size: number;
  data: Uint8Array;
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

async function pack({ name, text }: ZipEntry): Promise<Packed> {
  const encoder = new TextEncoder();
  let crc = 0;
  let size = 0;
  function* encoded() {
    for (const part of text) {
      const bytes = encoder.encode(part);
      crc = crc32(bytes, crc);
      size += bytes.length;
      yield bytes;
    }
  }
  // WebKit before 16.4 has no CompressionStream: the entry is stored as it is.
  if (typeof CompressionStream === "undefined") {
    const data = concat([...encoded()]);
    return { name: encoder.encode(name), method: 0, crc, size, data };
  }
  const deflate = new CompressionStream("deflate-raw");
  const compressed = new Response(deflate.readable).arrayBuffer();
  const writer = deflate.writable.getWriter();
  const write = async () => {
    // oxlint-disable-next-line no-await-in-loop -- each part waits until the previous one is taken in
    for (const bytes of encoded()) await writer.write(bytes);
    await writer.close();
  };
  const [data] = await Promise.all([
    compressed,
    write().catch(async (e: unknown) => {
      await writer.abort(e).catch(() => {});
      throw e;
    }),
  ]);
  return { name: encoder.encode(name), method: 8, crc, size, data: new Uint8Array(data) };
}

/** 1980-01-01, the first day a ZIP can hold: the same content always gives the same file. */
const DOS_DATE = 0x21;

function record(signature: number, fields: ReadonlyArray<readonly [bytes: 2 | 4, value: number]>): Uint8Array {
  const view = new DataView(new ArrayBuffer(fields.reduce((sum, [bytes]) => sum + bytes, 4)));
  view.setUint32(0, signature, true);
  let at = 4;
  for (const [bytes, value] of fields) {
    if (bytes === 2) view.setUint16(at, value, true);
    else view.setUint32(at, value, true);
    at += bytes;
  }
  return new Uint8Array(view.buffer);
}

export async function zip(entries: readonly ZipEntry[]): Promise<Uint8Array> {
  const files: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    // oxlint-disable-next-line no-await-in-loop -- one entry in memory at a time
    const p = await pack(entry);
    const common = [
      [2, 20],
      [2, 0],
      [2, p.method],
      [2, 0],
      [2, DOS_DATE],
      [4, p.crc],
      [4, p.data.length],
      [4, p.size],
      [2, p.name.length],
      [2, 0],
    ] as const;
    const local = record(0x04034b50, common);
    files.push(local, p.name, p.data);
    directory.push(record(0x02014b50, [[2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]), p.name);
    offset += local.length + p.name.length + p.data.length;
  }
  const directorySize = directory.reduce((sum, c) => sum + c.length, 0);
  const end = record(0x06054b50, [
    [2, 0],
    [2, 0],
    [2, entries.length],
    [2, entries.length],
    [4, directorySize],
    [4, offset],
    [2, 0],
  ]);
  return concat([...files, ...directory, end]);
}
