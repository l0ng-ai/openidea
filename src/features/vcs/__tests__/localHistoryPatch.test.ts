import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ content: vi.fn(), open: vi.fn(), close: vi.fn(), write: vi.fn(), notify: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: { ...real.commands, historyContent: mocks.content, docOpen: mocks.open, docClose: mocks.close },
  };
});
vi.mock("@/platform/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/clipboard")>()),
  writeClipboardText: mocks.write,
}));
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify }),
}));

import { filePatch, localHistoryPatch } from "../localHistoryPatch";
import { copyLocalHistoryAsPatch } from "../patches";
import { useVcs } from "../store";

const ok = <T>(data: T) => ({ status: "ok", data });
const numbered = (n: number, edits: Record<number, string> = {}) =>
  Array.from({ length: n }, (_, i) => `${edits[i + 1] ?? `line ${i + 1}`}\n`).join("");

/** The snapshots by id, and the file as it is now. */
function files(snapshots: Record<string, string>, text = "", more: object = {}) {
  mocks.content.mockImplementation(async (id: string) => ok(snapshots[id]));
  mocks.open.mockResolvedValue(ok({ id: 7, text, lineEnding: "lf", hasBom: false, ...more }));
}

const originalVcs = useVcs.getState();
beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.close.mockResolvedValue(ok(null));
  mocks.write.mockResolvedValue(undefined);
});
afterEach(() => useVcs.setState(originalVcs));

describe("filePatch", () => {
  it("writes one hunk with three lines of context", () => {
    expect(filePatch("src/a.ts", numbered(9), numbered(9, { 5: "changed" }))).toBe(
      [
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -2,7 +2,7 @@",
        " line 2",
        " line 3",
        " line 4",
        "-line 5",
        "+changed",
        " line 6",
        " line 7",
        " line 8",
        "",
      ].join("\n"),
    );
  });

  it("joins changes whose context meets and splits those further apart", () => {
    const hunks = (second: number) =>
      filePatch("a", numbered(30), numbered(30, { 5: "x", [second]: "y" })).match(/^@@.*@@$/gm);
    expect(hunks(12)).toEqual(["@@ -2,14 +2,14 @@"]);
    expect(hunks(13)).toEqual(["@@ -2,7 +2,7 @@", "@@ -10,7 +10,7 @@"]);
  });

  it("shifts later hunks by the lines added before them", () => {
    const after = numbered(30, { 2: "line 2\nadded", 25: "y" });
    expect(filePatch("a", numbered(30), after).match(/^@@.*@@$/gm)).toEqual(["@@ -1,5 +1,6 @@", "@@ -22,7 +23,7 @@"]);
  });

  it("marks a last line without a line break", () => {
    expect(filePatch("a", "x\ny", "x\ny\n")).toContain("@@ -1,2 +1,2 @@\n x\n-y\n\\ No newline at end of file\n+y\n");
    expect(filePatch("a", "x\ny", "z\ny")).toContain("-x\n+z\n y\n\\ No newline at end of file\n");
  });

  it("writes a file that is absent, or empty, on one side", () => {
    expect(filePatch("a", null, "x\n")).toBe(
      "diff --git a/a b/a\nnew file mode 100644\n--- /dev/null\n+++ b/a\n@@ -0,0 +1,1 @@\n+x\n",
    );
    expect(filePatch("a", "x\n", null)).toBe(
      "diff --git a/a b/a\ndeleted file mode 100644\n--- a/a\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-x\n",
    );
    expect(filePatch("a", "", null)).toBe("diff --git a/a b/a\ndeleted file mode 100644\n");
    expect(filePatch("a", "", "x\n")).toBe("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1,1 @@\n+x\n");
  });

  it("quotes names as Git does and leaves other letters alone", () => {
    expect(filePatch('my "a"\\b\t.txt', "x\n", "y\n")).toContain('--- "a/my \\"a\\"\\\\b\\011.txt"\n');
    expect(filePatch("Größe.txt", "x\n", "y\n")).toContain("--- a/Größe.txt\n");
  });

  it("is empty when nothing changed", () => {
    expect(filePatch("a", "x\n", "x\n")).toBe("");
  });
});

describe("localHistoryPatch", () => {
  const change = { path: "/p/src/a.ts", before: "old", after: null, deleted: false };

  it("goes from the revision to the file as it is now, relative to the base directory", async () => {
    files({ old: "a\n" }, "b\n");
    expect(await localHistoryPatch(change, "/p")).toBe(
      "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n",
    );
    expect(await localHistoryPatch(change, "/p/src/", true)).toContain("+++ b/a.ts\n@@ -1,1 +1,1 @@\n-b\n+a\n");
    expect(mocks.close).toHaveBeenCalledTimes(2);
  });

  it("goes from one revision to another", async () => {
    files({ old: "a\n", new: "b\n" }, "c\n");
    expect(await localHistoryPatch({ ...change, after: "new" }, "/p")).toContain("-a\n+b\n");
  });

  it("leaves an empty side of a file with a BOM empty", async () => {
    files({ old: "" }, "a\n", { hasBom: true });
    expect(await localHistoryPatch(change, "/p")).toContain("@@ -0,0 +1,1 @@\n+\ufeffa\n");
  });

  it("restores the line endings and the BOM the snapshots leave out", async () => {
    files({ old: "a\nb\n" }, "a\nc\n", { lineEnding: "crLf", hasBom: true });
    expect(await localHistoryPatch(change, "/p")).toContain("\n \ufeffa\r\n-b\r\n+c\r\n");
  });

  it("deletes a file that is gone, and reversed creates it again", async () => {
    files({ old: "a\n" });
    const gone = { ...change, deleted: true };
    expect(await localHistoryPatch(gone, "/p")).toContain("deleted file mode 100644\n");
    expect(await localHistoryPatch(gone, "/p", true)).toContain("--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1,1 @@\n+a\n");
    files({ old: "a\n", new: "b\n" });
    expect(await localHistoryPatch({ ...gone, after: "new" }, "/p")).toContain(
      "+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n",
    );
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("refuses what a patch would get wrong", async () => {
    files({ old: "caf\ufffd\n" }, "b\n");
    await expect(localHistoryPatch(change, "/p")).rejects.toThrow("a.ts is not a UTF-8 text file");
    files({ old: "a\n" }, "", { tooLarge: true });
    await expect(localHistoryPatch(change, "/p")).rejects.toThrow("file is too large");
    files({ old: "a\n" }, "b\n");
    for (const base of ["/other", "/p/sr", "/p/src/a.ts"])
      // oxlint-disable-next-line no-await-in-loop -- one assertion per base
      await expect(localHistoryPatch(change, base)).rejects.toThrow("must contain every selected path");
  });
});

describe("Copy as Patch to Clipboard for a Local History revision", () => {
  it("starts the paths at the file's repository", async () => {
    useVcs.setState({ root: "/p", roots: ["/p/front"] });
    files({ old: "a\n" }, "b\n");
    await copyLocalHistoryAsPatch({ path: "/p/front/a.ts", before: "old", after: null, deleted: false });
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("--- a/a.ts\n"));
  });

  it("says so, and keeps the clipboard, when the revision equals the file", async () => {
    files({ old: "a\n" }, "a\n");
    await copyLocalHistoryAsPatch({ path: "/p/a.ts", before: "old", after: null, deleted: false });
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "No changes to create a patch from" }));
  });
});
