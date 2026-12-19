import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onIndexListChanged } from "./indexState";
import { emitLocalIdeEvent } from "./ipc";

const indexState = (indexing: boolean, files: number) =>
  emitLocalIdeEvent({ type: "indexState", indexing, files, symbols: 0 });

describe("onIndexListChanged", () => {
  const fn = vi.fn();
  let off: () => void;
  beforeEach(() => {
    fn.mockReset();
    off = onIndexListChanged(fn);
  });
  afterEach(() => off());

  it("fires when a scan ends or the file count changes", () => {
    indexState(false, 10);
    expect(fn).toHaveBeenCalledTimes(1);
    indexState(false, 11);
    expect(fn).toHaveBeenCalledTimes(2);
    indexState(true, 11);
    expect(fn).toHaveBeenCalledTimes(2);
    indexState(false, 11);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("stays quiet for idle reports that list the same files", () => {
    // A running app appending to an ignored log: the index reports idle after each write.
    indexState(false, 10);
    for (let i = 0; i < 5; i++) indexState(false, 10);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("stops after unsubscribing", () => {
    off();
    indexState(false, 10);
    expect(fn).not.toHaveBeenCalled();
  });
});
