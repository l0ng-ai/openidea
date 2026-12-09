import { describe, expect, it } from "vitest";
import { WINDOWS_TEXT_CURSOR, textCursorFor } from "./theme";

describe("the editor's I-beam on Windows (#8458)", () => {
  it("is drawn, not left to the system's inverted pointer", () => {
    expect(WINDOWS_TEXT_CURSOR.startsWith('url("data:image/svg+xml,')).toBe(true);
    // `text` stays as the fallback for a browser that cannot paint the image.
    expect(WINDOWS_TEXT_CURSOR.endsWith(", text")).toBe(true);
    // Both strokes: the dark one shows on a light background, the white one on a dark theme.
    expect(WINDOWS_TEXT_CURSOR).toContain("stroke='%23000'");
    expect(WINDOWS_TEXT_CURSOR).toContain("stroke='%23fff'");
  });

  it("puts the hotspot in the middle of the drawn bar", () => {
    const size = /width='(\d+)' height='(\d+)'/.exec(WINDOWS_TEXT_CURSOR);
    const hotspot = /"\) (\d+) (\d+), text$/.exec(WINDOWS_TEXT_CURSOR);
    expect(hotspot?.[1]).toBe(String(Number(size?.[1]) / 2));
    expect(hotspot?.[2]).toBe(String(Number(size?.[2]) / 2));
  });

  it("is used by the Windows editor only", () => {
    expect(textCursorFor("windows")).not.toEqual([]);
    for (const os of ["macos", "linux", "web"]) expect(textCursorFor(os)).toEqual([]);
  });
});
