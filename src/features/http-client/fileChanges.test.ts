import { afterEach, expect, it, vi } from "vitest";
import { commands, type IdeError } from "@/platform/ipc";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { deletedDrafts, fileChanges } from "./fileChanges";

const entryKind = vi.spyOn(commands, "fsEntryKind");
afterEach(() => {
  entryKind.mockReset();
  provideEditorService({} as EditorService);
});

it("reads a file that is deleted and created again, and drops one only deleted", () => {
  const event = { created: ["/p/a.py"], modified: ["/p/c.py", "/p/c.txt"], removed: ["/p", "/p/a.py", "/p/b.py"] };
  expect(fileChanges(event, (path) => path.endsWith(".py"))).toEqual(
    new Map([
      ["/p/a.py", "read"],
      ["/p/b.py", "gone"],
      ["/p/c.py", "read"],
    ]),
  );
});

it("asks the disk only for the open files, and takes a file for deleted only when told so", async () => {
  const kinds = ["notFound", "invalidInput", "timedOut", "io", "permissionDenied", "protocol"] as const;
  const open = [...kinds.map((kind) => `/p/${kind}.ts`), "/p/there.ts", "/p/dropped.ts", "/p/not-imported.ts"];
  provideEditorService({ openPaths: () => open } as unknown as EditorService);
  entryKind.mockImplementation(async (path) => {
    const name = path.slice("/p/".length, -".ts".length);
    if (name === "there") return { status: "ok", data: "file" };
    if (name === "dropped") throw new Error("connection lost");
    return { status: "error", error: { kind: name, message: "", data: null } as IdeError };
  });
  const closed = Array.from({ length: 500 }, (_, i) => `/p/closed${i}.ts`);
  const deleted = await deletedDrafts([...closed, ...open.slice(0, -1)]);
  expect([...deleted]).toEqual(["/p/notFound.ts", "/p/invalidInput.ts"]);
  expect(entryKind).toHaveBeenCalledTimes(open.length - 1);
});
