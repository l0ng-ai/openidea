import { history, redo, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceEdit } from "@/bindings";
import { commands } from "@/platform/ipc";
import { ask } from "@/workbench/messages";
import { goTagRenameMode, setGoTagRenameMode } from "@/platform/goTagRename";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { readFileLines } from "../../files";
import { lspDoc } from "../../lsp";
import { offsetsToRange, textEditsToChanges } from "../../positions";
import { renameGoTags } from "./renameTags";

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: { ...actual.commands, lspGotos: vi.fn() },
  };
});
vi.mock("@/workbench/messages", () => ({ ask: vi.fn() }));
vi.mock("../../files", () => ({ readFileLines: vi.fn() }));

const support = await loadSupport(findLanguageDescription("Go", "demo.go")!);
const path = "C:\\工作 区\\model\\user.go";
const oldName = "UserID";
const newName = "AccountID";
const views: EditorView[] = [];

function open(source: string, readOnly = false) {
  const state = EditorState.create({
    doc: source,
    extensions: [support!, history(), lspDoc.of({ doc: 7, path, language: "go", uiMode: "Go", readOnly })],
  });
  const view = new EditorView({ state: completedSyntaxState(state) });
  views.push(view);
  const from = view.state.doc.toString().indexOf(oldName);
  const range = offsetsToRange(view.state.doc, from, from + oldName.length);
  const rename = { range, new_text: newName };
  const file = { kind: "edit" as const, path, version: 9, edits: [rename] };
  const edit: WorkspaceEdit = { files: [file], preconditions: [{ path, hash: "snapshot" }] };
  const apply = () =>
    renameGoTags({
      view,
      pos: range.start,
      oldName,
      newName,
      edit,
      request: 11,
      current: () => view.state.doc === state.doc,
    });
  return { view, apply, edit, file };
}

const struct = (...lines: string[]) => ["package model", "type T struct {", ...lines, "}", ""].join("\r\n");

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  vi.resetAllMocks();
  localStorage.clear();
});

describe("Go field tag rename", () => {
  it("leaves existing settings and the wire name untouched until enabled", async () => {
    expect(goTagRenameMode()).toBe("keep");
    const { apply } = open(struct('UserID int `json:"user_id"`'));
    expect(await apply()).toBeNull();
    setGoTagRenameMode("rename");
    expect(goTagRenameMode()).toBe("rename");
    expect((await apply())?.details).toHaveLength(1);
    setGoTagRenameMode("ask");
    expect(goTagRenameMode()).toBe("ask");
  });

  it("keeps options, aliases and UTF-16 offsets and attaches all names to the original edit", async () => {
    setGoTagRenameMode("rename");
    const original = struct(
      '  /* 𠮷 */ UserID int `json:"user_id,omitempty" yaml:"userId" xml:"user-id,attr" db:"user_id"` // UserID',
      'Alias string `json:"external_name"`',
      'Hidden string `json:"-"`',
      'Note string `json:",omitempty"`',
    );
    const { view, apply, edit } = open(original);
    const merged = (await apply())!.edit;
    expect(merged.preconditions).toEqual(edit.preconditions);
    expect(merged.files[0]).toMatchObject({ version: 9 });
    const file = merged.files[0];
    if (file?.kind !== "edit") throw new Error("missing declaration");
    const before = view.state.doc;
    view.dispatch({ changes: textEditsToChanges(before, file.edits), userEvent: "rename" });
    const after = view.state.doc;
    expect(after.toString()).toContain(
      '/* 𠮷 */ AccountID int `json:"account_id,omitempty" yaml:"accountId" xml:"account-id,attr" db:"account_id"` // UserID',
    );
    expect(undo(view)).toBe(true);
    expect(view.state.doc.eq(before)).toBe(true);
    expect(redo(view)).toBe(true);
    expect(view.state.doc.eq(after)).toBe(true);
  });

  it.each([
    "UserID int",
    'UserID `json:"user_id"`',
    'UserID int `json:"user_id"yaml:"userId"`',
    'UserID int `json:"-" yaml:",omitempty" xml:"path>userID"`',
    'UserID int `json:"external_name" yaml:"-"`',
    'UserID int `json: "user_id"`',
    'UserID int `json:"user_id" yaml: "user_id"`',
    'UserID int `json:"user_id,bad\\q"`',
    'UserID int `json:"user_id" yaml:"userId\\q"`',
    'UserID int `validate:"user_id"`',
    'UserID, Other int `json:"user_id"`',
    'UserID int "json:\\"user_id\\""',
    'UserID int `json:"-" json:"user_id"`',
  ])("offers nothing for %s", async (line) => {
    setGoTagRenameMode("rename");
    expect(await open(struct(line)).apply()).toBeNull();
  });

  it("checks explicit and implicit sibling names in the same struct only", async () => {
    setGoTagRenameMode("rename");
    const tagged = 'UserID int `json:"user_id"`';
    await expect(open(struct(tagged, 'Other string `json:"account_id"`')).apply()).rejects.toThrow("account_id");
    await expect(open(struct('UserID int `json:"UserID"`', "AccountID string")).apply()).rejects.toThrow("AccountID");
    expect(await open(struct(tagged, 'Nested struct { Other int `json:"account_id"` }')).apply()).not.toBeNull();
  });

  it("leaves the key alone when an escaped sibling could have the same wire name", async () => {
    setGoTagRenameMode("rename");
    const tagged = 'UserID int `json:"user_id" yaml:"userId"`';
    const { apply } = open(struct(tagged, 'Other string `json:"account\\u005fid"`'));
    expect((await apply())?.details).toEqual(['yaml:"userId" → "accountId"']);
  });

  it("does not duplicate edits and refuses incompatible replacements", async () => {
    setGoTagRenameMode("rename");
    const { apply, file } = open(struct('UserID int `json:"user_id"`'));
    const merged = (await apply())!.edit.files[0];
    if (merged?.kind !== "edit") throw new Error("missing edit");
    const added = merged.edits.at(-1)!;
    file.edits.push(added);
    expect((await apply())?.edit.files[0]).toEqual(merged);
    file.edits[1] = { ...added, new_text: "other" };
    await expect(apply()).rejects.toThrow();
    file.edits.splice(0, 2);
    expect(await apply()).toBeNull();
  });

  it.each(["return u.UserID", "return api.User{UserID: 0}"])(
    "checks the unique cross-package declaration for %s",
    async (use) => {
      setGoTagRenameMode("rename");
      const { apply, edit } = open("package service\nfunc get() any { " + use + " }");
      const other = "c:/工作 区/api/定义.go";
      const range = { start: { line: 2, col: 0 }, end: { line: 2, col: 6 } };
      const target = { path: other, range };
      vi.mocked(commands.lspGotos).mockResolvedValue({ status: "ok", data: [[target]] });
      const lines = struct('UserID int `json:"user_id"`').split("\r\n");
      vi.mocked(readFileLines).mockResolvedValue(lines);
      const declaration = {
        kind: "edit" as const,
        path: "C:\\工作 区\\api\\定义.go",
        edits: [{ range, new_text: newName }],
      };
      edit.files.push(declaration);
      expect((await apply())?.edit.files).toMatchObject([
        edit.files[0],
        { edits: [declaration.edits[0], { new_text: "account_id" }] },
      ]);
      vi.mocked(commands.lspGotos).mockResolvedValueOnce({ status: "ok", data: [[target, target]] });
      expect(await apply()).toBeNull();
      edit.files.pop();
      expect(await apply()).toBeNull();
    },
  );
  it.each([
    ["UserID", "AccountID"],
    ["userID", "accountID"],
    ["userId", "accountId"],
    ["user_id", "account_id"],
    ["user-id", "account-id"],
    ["USER_ID", "ACCOUNT_ID"],
  ])("preserves the spelling of %s", async (name, expected) => {
    setGoTagRenameMode("rename");
    const { apply } = open(struct(`UserID int \`json:"${name},omitempty" custom:"${name}" validate:"${name}"\``));
    expect((await apply())?.details).toEqual([`json:"${name},omitempty" → "${expected},omitempty"`]);
  });

  it("avoids a definition request for unrelated declarations", async () => {
    setGoTagRenameMode("rename");
    expect(await open("package service\nfunc UserID() {}").apply()).toBeNull();
    expect(commands.lspGotos).not.toHaveBeenCalled();
  });

  it("does not accept a late definition for an edited buffer", async () => {
    setGoTagRenameMode("rename");
    const { view, apply, edit } = open("package service\nfunc get() any { return u.UserID }");
    const other = "c:/工作 区/api/定义.go";
    const range = { start: { line: 2, col: 0 }, end: { line: 2, col: 6 } };
    edit.files.push({ kind: "edit", path: other, edits: [{ range, new_text: newName }] });
    vi.mocked(commands.lspGotos).mockImplementation(async () => {
      view.dispatch({ changes: { from: 0, insert: "// changed\n" } });
      return { status: "ok", data: [[{ path: other, range }]] };
    });
    expect(await apply()).toBeNull();
    expect(readFileLines).not.toHaveBeenCalled();
  });

  it("offers no rename for a read-only declaration", async () => {
    setGoTagRenameMode("rename");
    const { apply } = open(struct('UserID int `json:"user_id"`'), true);
    expect(await apply()).toBeNull();
  });

  it("cancels or keeps the field tags and defers remembering a choice until apply succeeds", async () => {
    setGoTagRenameMode("ask");
    const { apply, edit } = open(struct('UserID int `json:"user_id"`'));
    vi.mocked(ask).mockResolvedValueOnce({ button: "cancel", checked: true });
    await expect(apply()).rejects.toMatchObject({ kind: "cancelled" });
    expect(goTagRenameMode()).toBe("ask");
    vi.mocked(ask).mockResolvedValueOnce({ button: "keep", checked: true });
    const plan = await apply();
    expect(plan?.edit).toBe(edit);
    expect(goTagRenameMode()).toBe("ask");
    plan?.remember?.();
    expect(goTagRenameMode()).toBe("keep");
  });
});
