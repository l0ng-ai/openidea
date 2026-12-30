import { afterEach, beforeEach, expect, it, vi } from "vitest";

const executeAction = vi.fn(async () => true);
vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction: (...a: unknown[]) => executeAction(...(a as [])),
}));

import { _emitEditorEvent } from "@/editor/api";
import { installLinterOnTheFly, LINTER_ON_THE_FLY_DELAY_MS } from "../appearanceRuntime";

const edit = (path: string) =>
  _emitEditorEvent({ type: "docChanged", doc: 1, path, baseVersion: 0, version: 1, changes: [] });

let enabled = true;
let dispose: () => void;
beforeEach(async () => {
  executeAction.mockClear();
  enabled = true;
  dispose = installLinterOnTheFly(() => enabled);
  // The editor API is imported on demand.
  await import("@/editor/api");
  await new Promise((r) => setTimeout(r, 0));
  vi.useFakeTimers();
});
afterEach(() => {
  dispose();
  vi.useRealTimers();
});

it("saves once a moment after typing in a Rust file stops", () => {
  edit("/p/src/main.rs");
  vi.advanceTimersByTime(LINTER_ON_THE_FLY_DELAY_MS - 100);
  edit("/p/src/main.rs");
  vi.advanceTimersByTime(LINTER_ON_THE_FLY_DELAY_MS - 100);
  expect(executeAction).not.toHaveBeenCalled();
  vi.advanceTimersByTime(100);
  expect(executeAction).toHaveBeenCalledTimes(1);
  expect(executeAction).toHaveBeenCalledWith("file.save", { skipUntitled: true });
});

it("leaves other files and a turned-off setting alone", () => {
  edit("/p/src/main.ts");
  enabled = false;
  edit("/p/src/main.rs");
  vi.advanceTimersByTime(LINTER_ON_THE_FLY_DELAY_MS * 2);
  expect(executeAction).not.toHaveBeenCalled();
});
