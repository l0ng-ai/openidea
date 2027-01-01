import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceEdit } from "@/bindings";
import { MessagesHost } from "@/workbench/messages";

const SOURCE = "@host = a\n\n### one\nGET {{host}}/1\n\n### two\nGET /2\n";
const disk = vi.hoisted(() => ({ files: new Map<string, { id: number; text: string; readOnly?: boolean }>() }));
const ok = (data: unknown) => ({ status: "ok", data });

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      httpRequests: vi.fn(async (text: string) =>
        ok(
          text.split("\n").flatMap((line, n, all) =>
            line.startsWith("GET ")
              ? [
                  {
                    index: n,
                    kind: "request",
                    method: "GET",
                    url: line.slice(4),
                    name: all[n - 1]?.slice(4) || null,
                    line: n,
                    startLine: n,
                    endLine: n,
                  },
                ]
              : [],
          ),
        ),
      ),
      findFiles: vi.fn(async (q: string) =>
        ok(["/p/a.http", "/p/b.http", "/p/x.http.md"].filter((p) => p.includes(q)).map((path) => ({ path }))),
      ),
      docOpen: vi.fn(async (path: string) => {
        const file = disk.files.get(path);
        return file ? ok(file) : { status: "error", error: { kind: "notFound", message: "no file" } };
      }),
      docClose: vi.fn(async () => ok(null)),
      fsReadTexts: vi.fn(async (paths: string[]) => ok(paths.map((path) => disk.files.get(path)?.text ?? null))),
      applyWorkspaceEdit: vi.fn(async () => ok(null)),
    },
  };
});

const { commands } = await import("@/platform/ipc");
const { useEditorRegistry } = await import("@/editor/api");
const { lspDoc } = await import("@/editor/lsp/lsp");
const { useProject } = await import("@/platform/project");
const { startMoveRequests, useMoveRequestsDialog } = await import("./moveRequests");
const { MoveRequestsDialog } = await import("./MoveRequestsDialog");

let view: EditorView;

async function open(caret: string, selectTo?: string, source = SOURCE) {
  const ctx = { doc: 1, path: "/p/a.http", language: "http", uiMode: null, readOnly: false };
  view = new EditorView({
    state: EditorState.create({
      doc: source,
      selection: { anchor: source.indexOf(caret), head: source.indexOf(selectTo ?? caret) },
      extensions: [lspDoc.of(ctx)],
    }),
  });
  useEditorRegistry.setState({ active: { view, ctx } as never });
  render(
    <>
      <MoveRequestsDialog />
      <MessagesHost />
    </>,
  );
  await act(startMoveRequests);
}

const destination = () => screen.getByRole("combobox");
const type = (value: string) => fireEvent.change(destination(), { target: { value } });
const refactor = () => screen.getByRole("button", { name: "Refactor" });
const applied = () => vi.mocked(commands.applyWorkspaceEdit).mock.calls.map(([edit]) => edit as WorkspaceEdit);

beforeEach(() => {
  vi.clearAllMocks();
  disk.files = new Map([
    ["/p/a.http", { id: 1, text: SOURCE }],
    ["/p/b.http", { id: 2, text: "GET {{host}}/b\n" }],
  ]);
  useProject.setState({ project: { root: "/p", name: "p" } as never });
});
afterEach(() => {
  view.destroy();
  useMoveRequestsDialog.setState({ request: null });
  useEditorRegistry.setState({ active: null });
  useProject.setState({ project: null });
});

it("checks the request at the caret and moves it to a new file", async () => {
  await open("/2");
  expect(screen.getByRole("checkbox", { name: "two" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "one" })).not.toBeChecked();
  expect(destination()).toHaveFocus();
  expect(refactor()).toBeDisabled();

  type("new/two.txt");
  expect(screen.getByRole("alert")).toHaveTextContent("The destination must be a .http or .rest file");
  type("new/two.http");
  fireEvent.keyDown(destination(), { key: "Enter" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(applied()).toEqual([
    {
      files: [
        { kind: "create", path: "/p/new/two.http", overwrite: false },
        expect.objectContaining({ kind: "edit", path: "/p/new/two.http" }),
        expect.objectContaining({ kind: "edit", path: "/p/a.http" }),
      ],
    },
  ]);
});

it("adds the variables read by the body files, and moves when one can't be read", async () => {
  disk.files.set("/p/body.json", { id: 3, text: '{"host": "{{host}}"}' });
  await open("/2", undefined, `${SOURCE}\n<@ ./body.json\n<@ ./gone.json\n`);
  type("new.http");
  fireEvent.click(refactor());
  await waitFor(() => expect(applied()).toHaveLength(1));
  expect(commands.fsReadTexts).toHaveBeenCalledWith(["/p/body.json", "/p/gone.json"]);
  expect(applied()[0]!.files[1]).toMatchObject({
    path: "/p/new.http",
    edits: [{ new_text: "@host = a\n\n### two\nGET /2\n\n<@ ./body.json\n<@ ./gone.json\n" }],
  });
});

it("does not check the request after whole selected lines", async () => {
  await open("### one", "### two");
  expect(screen.getByRole("checkbox", { name: "one" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "two" })).not.toBeChecked();
});

it("asks before moving into a file with an error", async () => {
  await open("/2");
  type("b.http");
  vi.mocked(commands.httpRequests).mockResolvedValueOnce({
    status: "error",
    error: { kind: "invalidInput", message: "script is not closed", detail: null },
  } as never);
  fireEvent.click(refactor());
  await screen.findByText(/b\.http has an error, so its requests cannot run: script is not closed/);
  expect(applied()).toEqual([]);
});

it("lists the other request files", async () => {
  await open("/2");
  fireEvent.click(screen.getByRole("button", { name: "Show list" }));
  expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["b.http"]);
});

it("asks about problems first, and applies nothing when cancelled", async () => {
  await open("/1");
  type("b.http");
  fireEvent.click(refactor());
  await screen.findByText(/Requests in b\.http already use the variable host/);
  fireEvent.click(screen.getAllByRole("button", { name: "Cancel" }).at(-1)!);
  await waitFor(() => expect(refactor()).toBeEnabled());
  expect(applied()).toEqual([]);

  fireEvent.click(refactor());
  fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
  await waitFor(() => expect(applied()).toHaveLength(1));
  expect(applied()[0]!.files.map((f) => f.kind)).toEqual(["edit", "edit"]);
});

it("applies nothing when a file changed while the dialog was open or asking", async () => {
  await open("/1");
  type("b.http");
  fireEvent.click(refactor());
  await screen.findByRole("button", { name: "Continue" });
  disk.files.set("/p/b.http", { id: 2, text: "GET /changed\n" });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await screen.findByText("The file changed; open the dialog again");

  view.dispatch({ changes: { from: 0, insert: "\n" } });
  type("c.http");
  fireEvent.click(refactor());
  await screen.findByText("The file changed; open the dialog again");
  expect(applied()).toEqual([]);
});

it("refuses another spelling of the file itself and a read-only destination", async () => {
  await open("/2");
  disk.files.set("/p/A.http", { id: 1, text: SOURCE });
  type("A.http");
  fireEvent.click(refactor());
  await screen.findByText("The destination is the file itself");
  disk.files.set("/p/b.http", { id: 2, text: "", readOnly: true });
  type("b.http");
  fireEvent.click(refactor());
  await screen.findByText("The destination file is read-only");
  expect(applied()).toEqual([]);
});
