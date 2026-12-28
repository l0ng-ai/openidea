import { expect, it, vi } from "vitest";
import { provideEditorService } from "@/workbench/contributions";
import { openReference } from "./ReferenceChip";

const openFile = vi.fn(async () => {});
provideEditorService({ openFile } as never);

it.each([
  [
    { from: 7, to: 13 },
    { line: 6, col: 0, endLine: 12, endCol: Number.MAX_SAFE_INTEGER },
  ],
  [
    { from: 7, to: 7 },
    { line: 6, col: 0 },
  ],
  [undefined, undefined],
])("opens a reference with its lines %j selected", (lines, selection) => {
  openReference("/p/main.ts", { rel: "main.ts", lines } as never);
  expect(openFile).toHaveBeenLastCalledWith("/p/main.ts", { selection, focus: true });
});
