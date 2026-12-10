/**
 * Logcat lines kept as chunks: appending a batch never copies the lines already
 * buffered, and dropping old lines only touches the front chunk.
 */

/** Most lines one chunk holds; a batch is folded into the newest chunk while it fits. */
const CHUNK = 1024;

/** What the list needs from a sequence of lines: a plain array and `LineBuffer` both fit. */
export interface LineSequence<T> extends Iterable<T> {
  readonly length: number;
  at(index: number): T | undefined;
  map<U>(fn: (line: T, index: number) => U): U[];
}

export class LineBuffer<T> implements LineSequence<T> {
  private constructor(
    /** Oldest to newest: only the first may be partly dropped, only the last may be short. */
    private readonly chunks: readonly (readonly T[])[],
    /** Lines already dropped at the front of the first chunk. */
    private readonly start: number,
    readonly length: number,
    /** Most lines kept. */
    private readonly capacity: number,
  ) {}

  static empty<T>(capacity: number): LineBuffer<T> {
    return new LineBuffer<T>([], 0, 0, capacity);
  }

  /** Adds a batch, dropping the oldest lines past the capacity; copies at most one chunk. */
  append(batch: readonly T[]): LineBuffer<T> {
    if (!batch.length) return this;
    const chunks = this.chunks.slice();
    let length = this.length;
    for (let offset = 0; offset < batch.length;) {
      const last = chunks.at(-1);
      const take = last ? Math.min(CHUNK - last.length, batch.length - offset) : 0;
      if (!last || take === 0) {
        const size = Math.min(CHUNK, batch.length - offset);
        chunks.push(batch.slice(offset, offset + size));
        length += size;
        offset += size;
      } else {
        chunks[chunks.length - 1] = last.concat(batch.slice(offset, offset + take));
        length += take;
        offset += take;
      }
    }
    let start = this.start;
    let dropped = 0;
    while (length > this.capacity) {
      const first = chunks[dropped]!;
      const visible = first.length - start;
      const excess = length - this.capacity;
      if (excess >= visible) {
        length -= visible;
        start = 0;
        dropped += 1;
      } else {
        start += excess;
        length -= excess;
      }
    }
    return new LineBuffer<T>(dropped ? chunks.slice(dropped) : chunks, start, length, this.capacity);
  }

  at(index: number): T | undefined {
    if (index < 0 || index >= this.length) return undefined;
    let rest = index;
    for (let c = 0; c < this.chunks.length; c += 1) {
      const chunk = this.chunks[c]!;
      const from = c === 0 ? this.start : 0;
      if (rest < chunk.length - from) return chunk[from + rest];
      rest -= chunk.length - from;
    }
    return undefined;
  }

  map<U>(fn: (line: T, index: number) => U): U[] {
    const out: U[] = [];
    let index = 0;
    for (const line of this) out.push(fn(line, index++));
    return out;
  }

  toArray(): T[] {
    return [...this];
  }

  *[Symbol.iterator](): Iterator<T> {
    for (let c = 0; c < this.chunks.length; c += 1) {
      const chunk = this.chunks[c]!;
      for (let i = c === 0 ? this.start : 0; i < chunk.length; i += 1) yield chunk[i]!;
    }
  }
}
