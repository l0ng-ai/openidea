import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { TABLE_COLUMN_DEFAULT, TABLE_COLUMN_MAX, useTableColumnWidths } from "./useTableColumnWidths";

const KEY = "openidea.plugins.tableWidths.acme.lint/comments";

function keyEvent(key: string) {
  return { key, preventDefault() {}, stopPropagation() {} } as never;
}

describe("useTableColumnWidths", () => {
  beforeEach(() => localStorage.clear());

  it("defaults to the shared column width and exposes an accessible divider", () => {
    const { result } = renderHook(() => useTableColumnWidths("acme.lint", "comments", 3));
    expect(result.current.widthOf(0)).toBe(TABLE_COLUMN_DEFAULT);
    const divider = result.current.divider(0, "Comment");
    expect(divider.role).toBe("separator");
    expect(divider["aria-valuenow"]).toBe(TABLE_COLUMN_DEFAULT);
    expect(divider.tabIndex).toBe(0);
  });

  it("resizes via arrow keys and persists per-view widths", () => {
    const { result } = renderHook(() => useTableColumnWidths("acme.lint", "comments", 3));
    act(() => result.current.divider(1, "Author").onKeyDown(keyEvent("ArrowRight")));
    expect(result.current.widthOf(1)).toBe(TABLE_COLUMN_DEFAULT + 10);
    expect(JSON.parse(localStorage.getItem(KEY) ?? "{}")).toEqual({ 1: TABLE_COLUMN_DEFAULT + 10 });
  });

  it("clamps to the min/max on Home/End", () => {
    const { result } = renderHook(() => useTableColumnWidths("acme.lint", "comments", 3));
    act(() => result.current.divider(0, "Comment").onKeyDown(keyEvent("End")));
    expect(result.current.widthOf(0)).toBe(TABLE_COLUMN_MAX);
    act(() => result.current.divider(0, "Comment").onKeyDown(keyEvent("Home")));
    expect(result.current.widthOf(0)).toBe(60);
  });

  it("double-click resets a column to the default", () => {
    const { result } = renderHook(() => useTableColumnWidths("acme.lint", "comments", 3));
    act(() => result.current.divider(0, "Comment").onKeyDown(keyEvent("End")));
    expect(result.current.widthOf(0)).toBe(TABLE_COLUMN_MAX);
    act(() =>
      result.current.divider(0, "Comment").onDoubleClick({ preventDefault() {}, stopPropagation() {} } as never),
    );
    expect(result.current.widthOf(0)).toBe(TABLE_COLUMN_DEFAULT);
    expect(localStorage.getItem(KEY)).toBe("{}");
  });

  it("loads persisted widths on mount", () => {
    localStorage.setItem(KEY, JSON.stringify({ 2: 240 }));
    const { result } = renderHook(() => useTableColumnWidths("acme.lint", "comments", 3));
    expect(result.current.widthOf(2)).toBe(240);
    expect(result.current.widthOf(0)).toBe(TABLE_COLUMN_DEFAULT);
  });
});
