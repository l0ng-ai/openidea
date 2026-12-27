import { expect, it, vi } from "vitest";
import { lazyFunction } from "./lazyFunction";

it("loads the module on the first call only and keeps the order of calls", async () => {
  const seen: number[] = [];
  const load = vi.fn(async () => ({ add: (n: number) => seen.push(n) }));
  const add = lazyFunction(load, "add");
  expect(load).not.toHaveBeenCalled();
  await expect(Promise.all([add(1), add(2), add(3)])).resolves.toEqual([1, 2, 3]);
  expect(seen).toEqual([1, 2, 3]);
  expect(load).toHaveBeenCalledOnce();
});

it("tries a failed load again on the next call", async () => {
  const load = vi
    .fn<() => Promise<{ run: () => string }>>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ run: () => "ok" });
  const run = lazyFunction(load, "run");
  await expect(run()).rejects.toThrow("offline");
  await expect(run()).resolves.toBe("ok");
});
