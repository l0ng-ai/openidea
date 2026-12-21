import { describe, expect, it } from "vitest";
import { LineBuffer } from "./lines";

const values = (buffer: LineBuffer<number>) => buffer.map((n) => n);

describe("LineBuffer", () => {
  it("keeps the newest lines up to the capacity, in order", () => {
    let buffer = LineBuffer.empty<number>(5);
    for (let i = 0; i < 12; i += 1) buffer = buffer.append([i]);
    expect(values(buffer)).toEqual([7, 8, 9, 10, 11]);
    expect(buffer.length).toBe(5);
  });

  it("drops a prefix of the oldest chunk without copying the rest", () => {
    let buffer = LineBuffer.empty<number>(4);
    buffer = buffer.append([1, 2, 3]).append([4, 5]);
    expect(values(buffer)).toEqual([2, 3, 4, 5]);
    expect(buffer.at(0)).toBe(2);
    expect(buffer.at(3)).toBe(5);
    expect(buffer.at(4)).toBeUndefined();
    expect(buffer.at(-1)).toBeUndefined();
  });

  it("keeps the tail of a batch larger than the capacity", () => {
    const buffer = LineBuffer.empty<number>(3).append([1, 2, 3, 4, 5]);
    expect(values(buffer)).toEqual([3, 4, 5]);
  });

  it("indexes across chunk boundaries", () => {
    const batch = Array.from({ length: 3000 }, (_, i) => i);
    const buffer = LineBuffer.empty<number>(6000)
      .append(batch)
      .append(batch.map((n) => n + 3000));
    expect(buffer.length).toBe(6000);
    expect(buffer.at(0)).toBe(0);
    expect(buffer.at(1023)).toBe(1023);
    expect(buffer.at(1024)).toBe(1024);
    expect(buffer.at(5999)).toBe(5999);
  });

  it("drops whole chunks once the capacity is exceeded", () => {
    const lines = Array.from({ length: 3000 }, (_, i) => i);
    const buffer = LineBuffer.empty<number>(1500).append(lines);
    expect(buffer.length).toBe(1500);
    expect(values(buffer)).toEqual(lines.slice(1500));
  });
});
