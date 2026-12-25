import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ prompt: vi.fn(), confirm: vi.fn(), notify: vi.fn() }));
vi.mock("@/workbench/inputDialogs", () => ({ promptInput: mocks.prompt }));
vi.mock("@/workbench/messages", () => ({ confirm: mocks.confirm }));

import { parseSolution } from "@/platform/dotnet";
import { commands, type WorkspaceEdit } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import { newSolutionFolder, removeSolutionFolderAt, renameSolutionFolderAt } from "./edit";
import { useDotnet } from "./store";

const PATH = "/repo/App.slnx";
const ok = <T>(data: T) => ({ status: "ok" as const, data });
let disk = "";
const lf = (text: string) => text.replace(/\r\n/g, "\n");

/** What the backend does with the one edit: positions count the text without `\r`. */
function applyEdit(edit: WorkspaceEdit) {
  const [file] = edit.files;
  if (file?.kind !== "edit") throw new Error("not an edit");
  const [{ range, new_text }] = file.edits as [(typeof file.edits)[number]];
  const lines = lf(disk).split("\n");
  const offset = (p: { line: number; col: number }) =>
    lines.slice(0, p.line).join("\n").length + (p.line ? 1 : 0) + p.col;
  disk = lf(disk).slice(0, offset(range.start)) + new_text + lf(disk).slice(offset(range.end));
}

const folders = () => useDotnet.getState().model.solutions[0]!.folders?.map((f) => f.path.join("/")) ?? [];

beforeEach(() => {
  disk = [
    "<Solution>",
    '  <Folder Name="/a/">',
    '    <File Path="x.md" />',
    "  </Folder>",
    '  <Folder Name="/a/b/" />',
    '  <Folder Name="/c/b/" />',
    '  <Project Path="App.csproj" />',
    "</Solution>",
    "",
  ].join("\r\n");
  vi.spyOn(commands, "fsReadText").mockImplementation(async () => ok(disk));
  vi.spyOn(commands, "applyWorkspaceEdit").mockImplementation(async (edit) => (applyEdit(edit), ok(null)));
  provideNotificationService({ notify: mocks.notify });
  useProject.setState({ project: { root: "/repo" } as NonNullable<ReturnType<typeof useProject.getState>["project"]> });
  useDotnet.setState({ busy: false, model: { projects: [], solutions: [parseSolution(PATH, disk)] } });
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.values(mocks).forEach((mock) => mock.mockReset());
  useProject.setState({ project: null });
  useDotnet.setState({ model: { projects: [], solutions: [] } });
});

describe("solution folder actions", () => {
  it("creates a folder and shows it without evaluating the projects again", async () => {
    mocks.prompt.mockResolvedValue("new");
    await newSolutionFolder(PATH, ["a"]);
    expect(folders()).toContain("a/new");
    expect(lf(disk)).toContain('  <Folder Name="/a/new/" />\n');
  });

  it("refuses an empty name and one the level already has, but not the folder's own", async () => {
    mocks.prompt.mockResolvedValue(null);
    await renameSolutionFolderAt(PATH, ["a"]);
    const { validate, initial } = mocks.prompt.mock.calls[0]![0];
    expect(initial).toBe("a");
    expect(validate(" ")).toBeTruthy();
    expect(validate("C")).toBeTruthy();
    expect(validate("x/y")).toBeTruthy();
    expect(validate("A")).toBeNull();
    expect(commands.applyWorkspaceEdit).not.toHaveBeenCalled();
  });

  it("renames a folder", async () => {
    mocks.prompt.mockResolvedValue("z");
    await renameSolutionFolderAt(PATH, ["a"]);
    expect(folders().toSorted()).toEqual(["c/b", "z", "z/b"]);
  });

  it("removes an empty folder at once and asks about one with content", async () => {
    await removeSolutionFolderAt(PATH, ["c", "b"]);
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(folders()).toEqual(["a", "a/b", "c"]);

    mocks.confirm.mockResolvedValueOnce(false);
    await removeSolutionFolderAt(PATH, ["a"]);
    expect(folders()).toContain("a");

    mocks.confirm.mockResolvedValueOnce(true);
    await removeSolutionFolderAt(PATH, ["a"]);
    expect(folders().toSorted()).toEqual(["b", "c"]);
  });

  it("does not merge folders of the same name", async () => {
    mocks.prompt.mockResolvedValue("b");
    await newSolutionFolder(PATH);
    await removeSolutionFolderAt(PATH, ["c"]);
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error" }));
    expect(folders()).toContain("c/b");
  });

  it("reports a folder that was removed outside the IDE", async () => {
    mocks.prompt.mockImplementation(async () => {
      disk = "<Solution />";
      return "z";
    });
    await renameSolutionFolderAt(PATH, ["a"]);
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error" }));
    expect(disk).toBe("<Solution />");
  });
});
