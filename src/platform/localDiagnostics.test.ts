import { afterEach, expect, it, vi } from "vitest";
import {
  onLocalDiagnostics,
  onLocalDiagnosticsBatch,
  publishLocalDiagnostics,
  publishLocalDiagnosticsBatch,
} from "./localDiagnostics";

afterEach(() => vi.restoreAllMocks());

it("keeps notifying local diagnostics listeners after one throws", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const second = vi.fn();
  const offs = [
    onLocalDiagnostics(() => {
      throw new Error("boom");
    }),
    onLocalDiagnostics(second),
  ];
  try {
    publishLocalDiagnostics("/p/a.sql", "sql", []);
  } finally {
    offs.forEach((off) => off());
  }
  expect(second).toHaveBeenCalledWith("/p/a.sql", "sql", []);
  expect(error).toHaveBeenCalledOnce();
});

it("publishes a batch once to batched listeners and per replacement to legacy listeners", () => {
  const legacy = vi.fn();
  const batch = vi.fn();
  const offs = [onLocalDiagnostics(legacy), onLocalDiagnosticsBatch(batch)];
  const publications = [
    { producer: "sql", items: [] },
    { producer: "spell", items: [] },
  ];
  try {
    publishLocalDiagnosticsBatch("/p/a.sql", publications);
  } finally {
    offs.forEach((off) => off());
  }
  expect(legacy).toHaveBeenCalledTimes(2);
  expect(legacy).toHaveBeenNthCalledWith(1, "/p/a.sql", "sql", []);
  expect(legacy).toHaveBeenNthCalledWith(2, "/p/a.sql", "spell", []);
  expect(batch).toHaveBeenCalledTimes(1);
  expect(batch).toHaveBeenCalledWith("/p/a.sql", publications);
});
