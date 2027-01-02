import { act, fireEvent, render, screen } from "@testing-library/react";
import { mockGridClipboard } from "./gridClipboardTestUtils";
import userEvent from "@testing-library/user-event";
import { ChangeSet, Text } from "@codemirror/state";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  ChannelFrame,
  DbDriver,
  ExecutionEvent,
  DbQueryResult,
  DbTableDetails,
  SqlStatement,
} from "@/platform/ipc";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { usePairedHost } from "@/platform/hostCommands";
import { disableRemote, enableRemote } from "@/platform/remote";
import { useProject } from "@/platform/project";
import { ContextMenuHost } from "@/ui";
import { moveResults } from "@/editor/resultPositions";
import { installCellActions } from "./cellActions";
import { getContext } from "@/platform/context";
import { ResultsContent, ResultsView } from "./ResultsView";
import { streamExecution } from "./executeStream.fixture";
import {
  cancelConsole,
  cancelResultLoad,
  closeResult,
  consoleHasPending,
  consoleUsesManualCommit,
  countResult,
  executeConsole,
  explainConsole,
  finishTransaction,
  loadResultPage,
  pinResult,
  readResultPage,
  readResultRow,
  rebindConsole,
  rerunResult,
  runSql,
  setManualCommit,
  useDatabase,
  watchConsoleSessions,
  type ResultTab,
} from "./store";
import { hashOf } from "./cutCells";
import { ALL_ROWS, ALL_ROWS_CHUNK } from "./resultView";
import { registerResultTabActions } from "./resultTabActions";
import { activeTableEditor, installTableEditorFocus, type TableCommand } from "./tableEditorFocus";
import { MessagesHost } from "@/workbench/messages";
import * as messages from "@/workbench/messages";
import * as contributions from "@/workbench/contributions";
import { provideEditorService, provideToolWindowService } from "@/workbench/contributions";

const backend = vi.hoisted(() => ({
  driver: "postgres" as DbDriver,
  readOnly: false,
  details: vi.fn(),
  applyEdits: vi.fn(),
  editStatements: vi.fn(),
  execute: vi.fn(),
  resultRow: vi.fn(),
  releaseConsole: vi.fn(),
  releaseResult: vi.fn(),
  setConsoleManualCommit: vi.fn(),
  finishConsoleTransaction: vi.fn(),
  stream: vi.fn(),
  cancel: vi.fn(),
  connected: vi.fn(),
  completion: vi.fn(),
  schemas: vi.fn(),
  statements: vi.fn(),
  explain: vi.fn(),
  probe: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      dbTableDetails: backend.details,
      dbApplyEdits: backend.applyEdits,
      dbEditStatements: backend.editStatements,
      dbExecute: backend.execute,
      dbExecuteCursor: (input: {
        request: number;
        id: string;
        statements: SqlStatement[];
        skip?: number;
        maxRows: number;
        schema: string | null;
        cellLimit?: number | null;
        console?: string | null;
        consoleManual?: boolean | null;
        cursor: string;
      }) =>
        backend.execute(
          input.request,
          input.id,
          input.statements,
          input.skip ?? 0,
          input.maxRows,
          input.schema,
          input.cellLimit ?? null,
          input.console ?? null,
          input.consoleManual ?? null,
          input.cursor,
        ),
      dbResultRow: backend.resultRow,
      dbReleaseConsole: backend.releaseConsole,
      dbReleaseResult: backend.releaseResult,
      dbSetConsoleManualCommit: backend.setConsoleManualCommit,
      dbFinishConsoleTransaction: backend.finishConsoleTransaction,
      dbExecuteStream: backend.stream,
      cancelRequest: backend.cancel,
      dbConnected: backend.connected,
      dbCompletion: backend.completion,
      dbSchemas: backend.schemas,
      dbStatements: backend.statements,
      dbExplain: backend.explain,
      fsProbe: backend.probe,
    },
  };
});

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = (_event: unknown) => {};
  },
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 24,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 24, key: index })),
    scrollToIndex: () => {},
    measure: () => {},
  }),
}));

const details: DbTableDetails = {
  columns: [
    { name: "id", dataType: "int4", primaryKey: true, nullable: false, default: null },
    { name: "name", dataType: "text", primaryKey: false, nullable: false, default: null },
  ],
  indexes: [],
  foreignKeys: [],
  triggers: [],
};

const result = (columns: Array<{ name: string }>, rows: (string | null)[][]): DbQueryResult => ({
  statement: "select",
  columns: columns.map((c) => ({ ...c, typeName: "text" })),
  rows,
  affected: null,
  hasMore: false,
  elapsedMs: 1,
  executionMs: 1,
  truncated: [],
});

let nextId = 1;

function show(text: string, columns: Array<{ name: string }>, rows: (string | null)[][]) {
  const outcome = { statement: { from: 0, to: text.length, text }, result: result(columns, rows), error: null };
  const tab: ResultTab = {
    id: nextId++,
    title: "Result 1",
    path: "console.sql",
    sourceId: "pg",
    outcome,
    page: 0,
    pageSize: 500,
  };
  useDatabase.setState({
    sources: [{ id: "pg", name: "Local", driver: backend.driver, readOnly: backend.readOnly }],
    completion: {
      pg: {
        defaultSchema: "public",
        tables: [{ schema: "public", name: "users", kind: "table", columns: [] }],
        foreignKeys: [],
      },
    },
    results: [tab],
    activeResult: tab.id,
    output: [],
    details: {},
    consoleSchemas: {},
  });
  return tab;
}

beforeEach(() => {
  provideToolWindowService({ show: () => {} } as never);
  vi.clearAllMocks();
  backend.stream.mockReset().mockImplementation(streamExecution(backend.execute));
  backend.cancel.mockResolvedValue(undefined);
  backend.releaseResult.mockResolvedValue({ status: "ok", data: null });
  backend.connected.mockResolvedValue({ status: "ok", data: ["pg"] });
  backend.completion.mockResolvedValue({
    status: "ok",
    data: { defaultSchema: "public", tables: [], foreignKeys: [] },
  });
  backend.schemas.mockResolvedValue({ status: "ok", data: ["main"] });
  backend.statements.mockImplementation((_id: unknown, text: string) =>
    Promise.resolve({ status: "ok", data: [{ from: 0, to: text.length, text }] }),
  );
  backend.driver = "postgres";
  backend.readOnly = false;
  backend.details.mockResolvedValue({ status: "ok", data: details });
  backend.applyEdits.mockResolvedValue({ status: "ok", data: 1 });
  backend.editStatements.mockResolvedValue({ status: "ok", data: [] });
  backend.execute.mockImplementation((_request: unknown, _id: unknown, statements: Array<{ text: string }>) => {
    const st = statements[0]!;
    const r = result(
      [{ name: "id" }, { name: "name" }],
      [
        ["1", "Ann"],
        ["2", "Bob"],
      ],
    );
    return Promise.resolve({
      status: "ok",
      data: [{ statement: st, result: { ...r, statement: st.text }, error: null }],
    });
  });
});

describe("editable result grid", () => {
  it("previews the statements the backend writes for the changes, and submits nothing", async () => {
    const statements = [`UPDATE "public"."users" SET "name" = 'O''Hara' WHERE "id" = '1'`];
    backend.editStatements.mockResolvedValue({ status: "ok", data: statements });
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    const preview = screen.getByRole("button", { name: "Preview Pending Changes" });
    expect(preview).toBeDisabled();
    fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
    const input = screen.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(input, { target: { value: "O'Hara" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => fireEvent.click(preview));
    expect(backend.editStatements).toHaveBeenCalledWith("pg", "public", "users", [
      { kind: "update", key: [{ column: "id", value: "1" }], values: [{ column: "name", value: "O'Hara" }] },
    ]);
    expect(useDatabase.getState().dialog).toEqual({ kind: "pendingChanges", statements });
    expect(backend.applyEdits).not.toHaveBeenCalled();
    useDatabase.setState({ dialog: null });
  });

  it("submits without the statements in the Output log on an older paired desktop", async () => {
    usePairedHost.setState({ host: false, commands: ["db_execute", "db_apply_edits"] }, true);
    try {
      show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
      await act(async () => render(<ResultsView />));
      fireEvent.mouseDown(await screen.findByRole("gridcell", { name: "Ann" }), { button: 0 });
      fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => "Eve" } });
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
      expect(backend.editStatements).not.toHaveBeenCalled();
      expect(backend.applyEdits).toHaveBeenCalledExactlyOnceWith("pg", "public", "users", [
        { kind: "update", key: [{ column: "id", value: "1" }], values: [{ column: "name", value: "Eve" }] },
      ]);
    } finally {
      usePairedHost.setState(null, true);
    }
  });

  it("pastes a copied rectangle from one cell and stages overflow as new rows", async () => {
    const { writeText, clipboardData } = mockGridClipboard();
    show(
      "SELECT * FROM users",
      [{ name: "id" }, { name: "name" }],
      [
        ["1", "North, East"],
        ["2", 'Line\n"two"'],
      ],
    );
    await act(async () => render(<ResultsView />));
    const cells = screen.getAllByRole("gridcell");
    const grid = screen.getByRole("grid");
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseEnter(cells[3]!);
    fireEvent.mouseUp(window);
    await act(async () => fireEvent.keyDown(grid, { key: "c", ctrlKey: true }));
    expect(writeText).toHaveBeenCalledWith('1,"North, East"\r\n2,"Line\n""two"""');
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[4]!, { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.paste(grid, { clipboardData });
    expect(screen.getAllByRole("gridcell")).toHaveLength(8);
    expect(backend.applyEdits).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
    expect(backend.applyEdits.mock.calls[0]?.[3]).toEqual([
      {
        kind: "insert",
        values: [
          { column: "id", value: "1" },
          { column: "name", value: "North, East" },
        ],
      },
      {
        kind: "insert",
        values: [
          { column: "id", value: "2" },
          { column: "name", value: 'Line\n"two"' },
        ],
      },
    ]);
  });

  it("keeps external multiline comma text in the selected column", async () => {
    show(
      "SELECT * FROM users",
      [{ name: "id" }, { name: "name" }],
      [
        ["1", "Ann"],
        ["2", "Bob"],
      ],
    );
    await act(async () => render(<ResultsView />));
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => "North, East\nSouth, West" } });
    expect(cells.map((cell) => cell.textContent)).toEqual(["North, East", "Ann", "South, West", "Bob"]);
  });

  it("pastes one copied CSV row from a single cell without splitting unrelated prose", async () => {
    const { clipboardData } = mockGridClipboard();
    show(
      "SELECT * FROM users",
      [{ name: "id" }, { name: "name" }],
      [
        ["1", "Ann"],
        ["2", "Bob"],
      ],
    );
    await act(async () => render(<ResultsView />));
    const cells = screen.getAllByRole("gridcell");
    const grid = screen.getByRole("grid");
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseEnter(cells[1]!);
    fireEvent.mouseUp(window);
    await act(async () => fireEvent.keyDown(grid, { key: "c", ctrlKey: true }));
    fireEvent.mouseDown(cells[2]!, { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.paste(grid, { clipboardData: { getData: () => "North, East" } });
    expect(cells[2]).toHaveTextContent("North, East");
    expect(cells[3]).toHaveTextContent("Bob");
    fireEvent.paste(grid, { clipboardData });
    expect(cells[2]).toHaveTextContent("1");
    expect(cells[3]).toHaveTextContent("Ann");
  });

  it("updates visible rows and appends overflow without losing empty TSV cells", async () => {
    show(
      "SELECT * FROM users",
      [{ name: "id" }, { name: "name" }],
      [
        ["1", "Ann"],
        ["2", "Bob"],
      ],
    );
    await act(async () => render(<ResultsView />));
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[2]!, { button: 0 });
    fireEvent.mouseUp(window);
    fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => "3\t\r\n4\tDana\r\n" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
    expect(backend.applyEdits.mock.calls[0]?.[3]).toEqual([
      {
        kind: "update",
        key: [{ column: "id", value: "2" }],
        values: [
          { column: "id", value: "3" },
          { column: "name", value: "" },
        ],
      },
      {
        kind: "insert",
        values: [
          { column: "id", value: "4" },
          { column: "name", value: "Dana" },
        ],
      },
    ]);
  });

  it("keeps every cell of a pasted row in the submitted edits", async () => {
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[2]!, { button: 0 });
    fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => "3\tCara" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
    expect(backend.applyEdits).toHaveBeenCalledWith("pg", "public", "users", [
      {
        kind: "insert",
        values: [
          { column: "id", value: "3" },
          { column: "name", value: "Cara" },
        ],
      },
    ]);
  });

  it("keeps the original key and field when editing a moved result column", async () => {
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    const headers = screen.getAllByRole("columnheader");
    vi.spyOn(screen.getByRole("grid"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 120));
    fireEvent.mouseDown(headers[1]!, { button: 0, clientX: 175, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 60, clientY: 10 });
    fireEvent.pointerUp(window, { clientX: 60, clientY: 10 });
    const cell = screen.getAllByRole("gridcell")[0]!;
    expect(cell.textContent).toBe("Ann");
    fireEvent.doubleClick(cell);
    const input = screen.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(input, { target: { value: "Bob" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    expect(backend.applyEdits).toHaveBeenCalledWith("pg", "public", "users", [
      { kind: "update", key: [{ column: "id", value: "1" }], values: [{ column: "name", value: "Bob" }] },
    ]);
  });

  it("makes a single-table select with its primary key editable and submits in one transaction", async () => {
    const statement = `UPDATE "public"."users" SET "name" = 'Bob' WHERE "id" = '1'`;
    backend.editStatements.mockResolvedValue({ status: "ok", data: [statement] });
    const tab = show("SELECT * FROM users WHERE id < 10", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    expect(screen.queryByRole("note")).toBeNull();
    fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
    const input = screen.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(input, { target: { value: "Bob" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("gridcell", { name: "Bob" })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    expect(backend.applyEdits).toHaveBeenCalledWith("pg", "public", "users", [
      { kind: "update", key: [{ column: "id", value: "1" }], values: [{ column: "name", value: "Bob" }] },
    ]);
    // The backend's statement is in the console's Output log, and the grid refreshed.
    const output = useDatabase.getState().output.map((l) => l.text);
    expect(output).toContain(statement);
    await screen.findByRole("gridcell", { name: "Ann" });
    expect(useDatabase.getState().results[0]!.id).toBe(tab.id);
  });

  it("keeps navigation focus after leaving an inline cell editor and releases it outside Results", async () => {
    const first = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    useDatabase.setState({ results: [first, { ...first, id: nextId++, title: "Result 2" }] });
    const keymap = useKeymap.getState();
    useKeymap.setState({ preset: "intellij-macos", overrides: {}, extensions: {} });
    const dispose = registerResultTabActions();
    const uninstall = installKeyboardDispatcher(window);
    try {
      await act(async () =>
        render(
          <>
            <ResultsView />
            <button>Outside results</button>
          </>,
        ),
      );
      fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
      const input = screen.getByRole("textbox", { name: "Edit name" });
      fireEvent.change(input, { target: { value: "Bob" } });
      await act(async () => {
        fireEvent.keyDown(input, { key: "}", code: "BracketRight", metaKey: true, shiftKey: true });
      });
      expect(screen.getByRole("tab", { name: "Result 2" })).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("tab", { name: "Result 2" })).toHaveFocus();
      await act(async () => {
        fireEvent.keyDown(document.activeElement!, { key: "{", code: "BracketLeft", metaKey: true, shiftKey: true });
      });
      expect(screen.getByRole("tab", { name: "Result 1" })).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("tab", { name: "Result 1" })).toHaveFocus();
      act(() => screen.getByRole("button", { name: "Outside results" }).focus());
      await act(async () => {
        fireEvent.keyDown(document.activeElement!, { key: "}", code: "BracketRight", metaKey: true, shiftKey: true });
      });
      expect(screen.getByRole("tab", { name: "Result 1" })).toHaveAttribute("aria-selected", "true");
      expect(backend.applyEdits).not.toHaveBeenCalled();
    } finally {
      uninstall();
      dispose();
      useKeymap.setState(keymap, true);
    }
  });

  it.each(["s2", ""])("records the selected schema or connection default: %s", async (schema) => {
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    useDatabase.setState({ consoles: { "console.sql": "pg" }, consoleSchemas: { "console.sql": schema } });
    await executeConsole("console.sql", "SELECT * FROM users", 0, 0);
    const expected = schema || "public";
    expect(backend.execute.mock.calls.at(-1)?.[5]).toBe(expected);
    expect(useDatabase.getState().results.at(-1)?.schema).toBe(expected);
  });

  it("prevents repeated submission while edits are being applied", async () => {
    let finish!: (value: { status: string; data: number }) => void;
    backend.applyEdits.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
    expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add Row" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(backend.applyEdits).toHaveBeenCalledTimes(1);
    await act(async () => finish({ status: "ok", data: 1 }));
  });

  it("keeps a submission in flight from being repeated after switching result tabs", async () => {
    let finish!: (value: { status: string; data: number }) => void;
    backend.applyEdits.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    backend.execute.mockImplementation(() => new Promise(() => {}));
    const first = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    const second: ResultTab = {
      ...first,
      id: nextId++,
      title: "Result 2",
      outcome: { ...first.outcome, result: { ...first.outcome.result! } },
    };
    useDatabase.setState((s) => ({ results: [...s.results, second] }));
    await act(async () => render(<ResultsView />));
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));

    await act(async () => useDatabase.setState({ activeResult: second.id }));
    await act(async () => useDatabase.setState({ activeResult: first.id }));
    expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(backend.applyEdits).toHaveBeenCalledTimes(1);

    await act(async () => finish({ status: "ok", data: 1 }));
    // The applied row is not offered again while the result re-runs.
    expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
  });

  it("blocks paging while a remounted result is applying edits", async () => {
    let finish!: (value: { status: string; data: number }) => void;
    const applying = new Promise((resolve) => {
      finish = resolve;
    });
    backend.applyEdits.mockReturnValue(applying);
    const first = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    first.outcome.result!.hasMore = true;
    useDatabase.setState({
      results: [
        first,
        {
          ...first,
          id: nextId++,
          title: "Result 2",
          outcome: { ...first.outcome, result: { ...first.outcome.result! } },
        },
      ],
    });
    await act(async () => render(<ResultsView />));
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[2]!, { button: 0 });
    fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => "3\tCara" } });
    try {
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
      fireEvent.click(screen.getByRole("tab", { name: "Result 2" }));
      fireEvent.click(screen.getByRole("tab", { name: "Result 1" }));
      expect(screen.getByRole("gridcell", { name: "Cara" })).toBeTruthy();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Next Page" })));
      expect(backend.execute).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Add Row" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Rerun Query" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Last Page" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Page size" })).toBeDisabled();
      expect(backend.applyEdits).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => finish({ status: "ok", data: 1 }));
    }
  });

  it("finishes an apply after its result closes without refreshing another tab", async () => {
    let finish!: (value: { status: string; data: number }) => void;
    backend.applyEdits.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const first = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    useDatabase.setState({
      results: [
        first,
        {
          ...first,
          id: nextId++,
          title: "Result 2",
          outcome: { ...first.outcome, result: { ...first.outcome.result! } },
        },
      ],
    });
    await act(async () => render(<ResultsView />));
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
    fireEvent.keyDown(screen.getByRole("tab", { name: "Result 1" }), { key: "Delete" });
    expect(screen.getByRole("tab", { name: "Result 2" })).toHaveAttribute("aria-selected", "true");
    await act(async () => finish({ status: "ok", data: 1 }));
    expect(screen.queryByRole("tab", { name: "Result 1" })).toBeNull();
    expect(screen.getByRole("gridcell", { name: "Ann" })).toBeTruthy();
    expect(backend.execute).not.toHaveBeenCalled();
    expect(backend.applyEdits).toHaveBeenCalledTimes(1);
    expect(useDatabase.getState().output.map((line) => line.text)).toContain("users: 1 row(s) changed");
  });

  it("drops applied edits from a remounted pane even when the refresh fails", async () => {
    let finish!: (value: { status: string; data: number }) => void;
    backend.applyEdits.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    backend.execute.mockResolvedValue({ status: "error", error: { kind: "invalid", message: "gone" } });
    const first = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    const second: ResultTab = {
      ...first,
      id: nextId++,
      title: "Result 2",
      outcome: { ...first.outcome, result: { ...first.outcome.result! } },
    };
    useDatabase.setState((s) => ({ results: [...s.results, second] }));
    await act(async () => render(<ResultsView />));
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
    await act(async () => useDatabase.setState({ activeResult: second.id }));
    await act(async () => useDatabase.setState({ activeResult: first.id }));

    await act(async () => finish({ status: "ok", data: 1 }));
    expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
    expect(backend.applyEdits).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["mysql", "USE shop", true],
    ["postgres", "SET search_path TO shop", true],
    ["postgres", "CREATE TEMP TABLE users AS SELECT * FROM public.users", true],
    ["mysql", "CREATE TEMPORARY TABLE users (id INT)", false],
    ["sqlServer", "USE shop", false],
  ] as const)("keeps unqualified results read-only after %s session SQL %s", async (driver, sql, safeQualified) => {
    const path = `session-${nextId++}.sql`;
    useDatabase.setState({
      sources: [{ id: "pg", name: "Local", driver }],
      completion: { pg: { defaultSchema: "public", tables: [], foreignKeys: [] } },
      consoles: { [path]: "pg" },
      consoleSchemas: { [path]: "public" },
      results: [],
      details: {},
    });
    await executeConsole(path, sql, 0, sql.length);
    const query = "SELECT * FROM users";
    await executeConsole(path, query, 0, query.length);
    await act(async () => render(<ResultsView />));
    expect(await screen.findByRole("gridcell", { name: "Ann" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add Row" })).toBeDisabled();
    expect(backend.details).not.toHaveBeenCalled();

    const qualified = "SELECT * FROM public.users";
    await act(async () => {
      await executeConsole(path, qualified, 0, qualified.length);
    });
    if (safeQualified) {
      expect(backend.details).toHaveBeenCalledWith("pg", "public", "users");
      expect(screen.getByRole("button", { name: "Add Row" })).toBeEnabled();
    } else {
      expect(backend.details).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Add Row" })).toBeDisabled();
    }
  });

  it("uses the execution schema even after the console selection changes", async () => {
    const tab = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    Object.assign(tab, { schema: "s2" });
    useDatabase.setState({ consoleSchemas: { "console.sql": "s1" } });
    await act(async () => render(<ResultsView />));
    expect(backend.details).toHaveBeenCalledWith("pg", "s2", "users");
    fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
    const input = screen.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(input, { target: { value: "Changed" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
    expect(backend.applyEdits).toHaveBeenCalledWith("pg", "s2", "users", [
      { kind: "update", key: [{ column: "id", value: "1" }], values: [{ column: "name", value: "Changed" }] },
    ]);
    expect(backend.execute.mock.calls.at(-1)?.[5]).toBe("s2");
  });

  it("does not show Loading all rows while submitting an All result", async () => {
    let finish!: (value: { status: string; data: number }) => void;
    backend.applyEdits.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const tab = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    tab.pageSize = ALL_ROWS;
    tab.total = null;
    await act(async () => render(<ResultsView />));
    fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
    const input = screen.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(input, { target: { value: "Changed" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
    expect(backend.applyEdits).toHaveBeenCalled();
    expect(screen.queryByTitle("Loading all rows")).toBeNull();
    expect(screen.getByText("1-1 of 1")).toBeVisible();
    expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
    await act(async () => finish({ status: "ok", data: 1 }));
  });

  it("preserves pending edits and shows the error when submit fails", async () => {
    backend.applyEdits.mockResolvedValue({ status: "error", error: { kind: "invalid", message: "Duplicate key" } });
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
    const input = screen.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(input, { target: { value: "Changed" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
    expect(screen.getByRole("gridcell", { name: "Changed" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Submit" })).toBeEnabled();
    expect(useDatabase.getState().output.some((line) => line.kind === "error" && line.text === "Duplicate key")).toBe(
      true,
    );
    expect(backend.execute).not.toHaveBeenCalled();
  });

  it("highlights the edit and reverts it", async () => {
    show("SELECT * FROM users WHERE id < 10", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
    const input = screen.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(input, { target: { value: "Bob" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Submit" }).hasAttribute("disabled")).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Revert" }));
    });
    expect(screen.getByRole("gridcell", { name: "Ann" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Submit" }).hasAttribute("disabled")).toBe(true);
    expect(backend.applyEdits).not.toHaveBeenCalled();
  });

  it("keeps pinned pending edits when moving the same result between output windows", async () => {
    const result = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    const view = render(<ResultsContent path={result.path} />);
    fireEvent.click(await screen.findByRole("button", { name: "Pin Tab" }));
    fireEvent.doubleClick(screen.getByRole("gridcell", { name: "Ann" }));
    const cell = screen.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(cell, { target: { value: "Bob" } });
    fireEvent.keyDown(cell, { key: "Enter" });

    view.rerender(<ResultsView />);
    expect(screen.getByRole("gridcell", { name: "Bob" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Submit" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Pin Tab" })).toHaveAttribute("aria-pressed", "true");
    expect(backend.applyEdits).not.toHaveBeenCalled();
  });

  it("keeps unsubmitted edits while another result tab is shown", async () => {
    const first = show("SELECT * FROM users WHERE id < 10", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    const second: ResultTab = {
      ...first,
      id: nextId++,
      title: "Result 2",
      outcome: { ...first.outcome, result: { ...first.outcome.result! } },
    };
    useDatabase.setState((s) => ({ results: [...s.results, second] }));
    await act(async () => render(<ResultsView />));
    fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
    const input = screen.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(input, { target: { value: "Bob" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await act(async () => useDatabase.setState({ activeResult: second.id }));
    expect(screen.getByRole("button", { name: "Submit" }).hasAttribute("disabled")).toBe(true);
    await act(async () => useDatabase.setState({ activeResult: first.id }));

    expect(screen.getByRole("gridcell", { name: "Bob" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Submit" }).hasAttribute("disabled")).toBe(false);
  });

  it("fills editable cells without changing computed columns or submitting", async () => {
    show(
      "SELECT id, length(name) AS size, name FROM users",
      [{ name: "id" }, { name: "size" }, { name: "name" }],
      [
        ["1", "3", "Ann"],
        ["2", "3", "Bob"],
      ],
    );
    await act(async () => render(<ResultsView />));
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[1]!, { button: 0 });
    fireEvent.mouseEnter(cells[5]!);
    fireEvent.mouseUp(window);
    fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => "Ada" } });
    expect(cells.map((cell) => cell.textContent)).toEqual(["1", "3", "Ada", "2", "3", "Ada"]);
    expect(backend.applyEdits).not.toHaveBeenCalled();
  });

  it("keeps an aliased column read-only while the plain ones stay editable", async () => {
    show("SELECT id, name AS n FROM users", [{ name: "id" }, { name: "n" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    expect(screen.queryByRole("note")).toBeNull();
    fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
    const input = screen.getByRole("textbox", { name: "Edit n" });
    fireEvent.change(input, { target: { value: "Bob" } });
    fireEvent.keyDown(input, { key: "Enter" });
    // The aliased column ignores the edit; Submit stays out of reach.
    expect(screen.getByRole("gridcell", { name: "Ann" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Submit" }).hasAttribute("disabled")).toBe(true);
    expect(backend.applyEdits).not.toHaveBeenCalled();
  });

  it("takes nothing from the table for a computed column that is named like one of its columns", async () => {
    show("SELECT id, length(name) AS name FROM users", [{ name: "id" }, { name: "name" }], [["1", "3"]]);
    backend.details.mockResolvedValue({
      status: "ok",
      data: { ...details, columns: [details.columns[0]!, { ...details.columns[1]!, dataType: "varchar(20)" }] },
    });
    await act(async () => render(<ResultsView />));
    const types = screen.getAllByRole("columnheader").flatMap((h) => h.title.split("\n")[0] || []);
    expect(types).toEqual(["id: int4", "name: text"]);
  });
});

describe("pasting Copy as INSERT into result rows", () => {
  const paste = (text: string) => fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => text } });
  const submit = async () => {
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
  };

  it("maps columns by name into an added row without submitting it", async () => {
    show("SELECT * FROM users u", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    fireEvent.click(await screen.findByRole("button", { name: "Add Row" }));
    paste("INSERT INTO public.users (name, id) VALUES ('O''Hara, Jr.', 3);");
    expect(backend.applyEdits).not.toHaveBeenCalled();
    expect(screen.getByRole("gridcell", { name: "3" })).toBeTruthy();
    expect(screen.getByRole("gridcell", { name: "O'Hara, Jr." })).toBeTruthy();
    await submit();
    expect(backend.applyEdits).toHaveBeenCalledWith("pg", "public", "users", [
      {
        kind: "insert",
        values: [
          { column: "id", value: "3" },
          { column: "name", value: "O'Hara, Jr." },
        ],
      },
    ]);
  });

  it("uses the table target queryTable exports for a schema-qualified query", async () => {
    show("SELECT * FROM s2.users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    fireEvent.click(await screen.findByRole("button", { name: "Add Row" }));
    const wrongTable = "INSERT INTO public.users (id, name) VALUES (6, 'Bad');";
    paste(wrongTable);
    expect(backend.applyEdits).not.toHaveBeenCalled();
    expect(screen.getByRole("gridcell", { name: wrongTable })).toBeTruthy();
    expect(screen.queryByRole("gridcell", { name: "6" })).toBeNull();
    expect(screen.queryByRole("gridcell", { name: "Bad" })).toBeNull();
    paste("INSERT INTO s2.users (id, name) VALUES (7, 'Cara');");
    await submit();
    expect(backend.applyEdits).toHaveBeenCalledWith("pg", "s2", "users", [
      {
        kind: "insert",
        values: [
          { column: "id", value: "7" },
          { column: "name", value: "Cara" },
        ],
      },
    ]);
  });

  it("falls back to the normal grid paste for another table, malformed statements and empty lists", async () => {
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    for (const text of [
      "INSERT INTO public.other (id, name) VALUES (9, 'Bad');",
      "INSERT INTO other.users (id, name) VALUES (9, 'Bad');",
      "INSERT INTO public.users (id, bogus) VALUES (9, 'Bad');",
      "INSERT INTO public.users (id, name) VALUES (9);",
      "INSERT INTO public.users (id, name) VALUES (9, 'Bad');\nINSERT INTO public.users (id, name) VALUES (10, 'Bad');",
      "INSERT INTO public.users (id, name) VALUES (9, 'unterminated);",
      "INSERT INTO public.users (id, name) VALUES (9, 'Bad')",
      "INSERT INTO public.users () VALUES ();",
    ]) {
      fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
      paste(text);
      const firstLine = text.split("\n")[0]!;
      expect(screen.getByRole("gridcell", { name: firstLine })).toBeTruthy();
      expect(screen.queryByRole("gridcell", { name: "9" })).toBeNull();
      expect(screen.queryByRole("gridcell", { name: "Bad" })).toBeNull();
      expect(backend.applyEdits).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Revert" }));
    }
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    paste("INSERT INTO public.users (name) VALUES ('Cara');");
    await submit();
    expect(backend.applyEdits).toHaveBeenCalledWith("pg", "public", "users", [
      { kind: "insert", values: [{ column: "name", value: "Cara" }] },
    ]);
  });

  it.each([
    [
      "aliased",
      "SELECT id, name AS n FROM users",
      [{ name: "id" }, { name: "n" }],
      "INSERT INTO public.users (id, n) VALUES (3, 'Cara');",
    ],
    [
      "computed",
      "SELECT id, lower(name) AS lower_name FROM users",
      [{ name: "id" }, { name: "lower_name" }],
      "INSERT INTO public.users (id, lower_name) VALUES (3, 'cara');",
    ],
  ])(
    "falls back to the normal grid paste for an unwritable %s column without partial writes",
    async (_label, text, cols, bad) => {
      show(text, cols, [["1", "Ann"]]);
      await act(async () => render(<ResultsView />));
      fireEvent.click(await screen.findByRole("button", { name: "Add Row" }));
      paste(bad);
      expect(backend.applyEdits).not.toHaveBeenCalled();
      expect(screen.getByRole("gridcell", { name: bad })).toBeTruthy();
      expect(screen.queryByRole("gridcell", { name: "3" })).toBeNull();
      expect(screen.queryByRole("gridcell", { name: "Cara" })).toBeNull();
      expect(screen.queryByRole("gridcell", { name: "cara" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Revert" }));
      fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
      paste("INSERT INTO public.users (id) VALUES (4);");
      await submit();
      expect(backend.applyEdits).toHaveBeenCalledWith("pg", "public", "users", [
        { kind: "insert", values: [{ column: "id", value: "4" }] },
      ]);
    },
  );

  it("does not offer or accept INSERT paste when result column names are ambiguous", async () => {
    show(
      "SELECT id, name, name FROM users",
      [{ name: "id" }, { name: "name" }, { name: "name" }],
      [["1", "Ann", "Ann"]],
    );
    await act(async () => render(<ResultsView />));
    expect(screen.getByRole("button", { name: "Add Row" })).toBeDisabled();
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[0]!, { button: 0 });
    fireEvent.mouseUp(window);
    paste("INSERT INTO public.users (id, name) VALUES (9, 'Bad');");
    expect(screen.getAllByRole("gridcell", { name: "Ann" })).toHaveLength(2);
    expect(screen.queryByRole("gridcell", { name: "Bad" })).toBeNull();
    expect(backend.applyEdits).not.toHaveBeenCalled();
  });

  it("falls back to the normal grid paste in an existing result row", async () => {
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    const cell = await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.mouseDown(cell, { button: 0 });
    fireEvent.mouseUp(window);
    const text = "INSERT INTO public.users (id, name) VALUES (9, 'Bad');";
    paste(text);
    expect(backend.applyEdits).not.toHaveBeenCalled();
    expect(screen.getByRole("gridcell", { name: text })).toBeTruthy();
    expect(screen.queryByRole("gridcell", { name: "9" })).toBeNull();
    expect(screen.queryByRole("gridcell", { name: "Bad" })).toBeNull();
    await submit();
    expect(backend.applyEdits).toHaveBeenCalledWith("pg", "public", "users", [
      { kind: "update", key: [{ column: "id", value: "1" }], values: [{ column: "name", value: text }] },
    ]);
  });

  it("does not paste INSERT into a read-only result", async () => {
    show(
      "SELECT u.id, u.name FROM users u JOIN users x ON u.id = x.id",
      [{ name: "id" }, { name: "name" }],
      [["1", "Ann"]],
    );
    await act(async () => render(<ResultsView />));
    expect(screen.getByRole("button", { name: "Add Row" })).toBeDisabled();
    const cell = await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.mouseDown(cell, { button: 0 });
    fireEvent.mouseUp(window);
    paste("INSERT INTO public.users (id, name) VALUES (9, 'Bad');");
    expect(screen.getByRole("gridcell", { name: "Ann" })).toBeTruthy();
    expect(screen.queryByRole("gridcell", { name: "Bad" })).toBeNull();
    expect(backend.applyEdits).not.toHaveBeenCalled();
  });
});

describe("SQL copied from a result", () => {
  it.each([
    ["postgres", "SELECT * FROM users", undefined, "public.users"],
    ["postgres", "SELECT * FROM users u", "s2", "s2.users"],
    ["postgres", "SELECT * FROM Users", undefined, "public.Users"],
    ["postgres", "SELECT * FROM s2.users", undefined, "s2.users"],
    ["postgres", 'SELECT * FROM "S 2"."Users"', undefined, '"S 2"."Users"'],
    ["sqlServer", "SELECT * FROM crm.s2.users", undefined, "crm.s2.users"],
    ["sqlite", "SELECT * FROM users", "main", "users"],
    // Not a table the schema is known to have (a temporary table).
    ["postgres", "SELECT * FROM scratch", undefined, "scratch"],
    ["postgres", "SELECT 1", undefined, '"MY_TABLE"'],
  ] as const)("in %s from %s in schema %s is for %s", async (driver, text, schema, target) => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    backend.driver = driver;
    Object.assign(show(text, [{ name: "id" }, { name: "name" }], [["1", "Ann"]]), { schema });
    const table = { name: "users", kind: "table" as const, columns: [] };
    useDatabase.setState({
      completion: {
        pg: {
          defaultSchema: "public",
          tables: ["public", "s2", "main"].map((s) => ({ ...table, schema: s })),
          foreignKeys: [],
        },
      },
    });
    await act(async () =>
      render(
        <>
          <ResultsView />
          <ContextMenuHost />
        </>,
      ),
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Export Data" })));
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Copy as SQL Inserts" })));
    expect(writeText.mock.lastCall?.[0]).toMatch(new RegExp(`^INSERT INTO ${target.replaceAll(".", "\\.")} \\(`));
  });
});

it.each([
  ["SELECT id, total FROM orders", "INSERT INTO orders (id) VALUES (1);"],
  // An expression is not the table's column, also when it has its name.
  ["SELECT id, id + 4 AS total FROM orders", "INSERT INTO orders (id, total) VALUES (1, 5);"],
])("leaves the computed column of its table out of the INSERT of %s", async (text, insert) => {
  const writeText = vi.fn((_text: string) => Promise.resolve());
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const column = { dataType: "integer", nullable: true, default: null, primaryKey: false };
  backend.details.mockResolvedValue({
    status: "ok",
    data: {
      columns: [
        { ...column, name: "id", primaryKey: true },
        { ...column, name: "total", generation: "computed" },
      ],
      indexes: [],
      foreignKeys: [],
      triggers: [],
    },
  });
  const tab = show(text, [{ name: "id" }, { name: "total" }], [["1", "5"]]);
  for (const c of tab.outcome.result!.columns) c.typeName = "INT4";
  await act(async () =>
    render(
      <>
        <ResultsView />
        <ContextMenuHost />
      </>,
    ),
  );
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Export Data" })));
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Copy as SQL Inserts" })));
  expect(writeText.mock.calls).toEqual([[insert]]);
});

it("leaves the computed column of its table out of a duplicated row and of a pasted block", async () => {
  onTestFinished(installTableEditorFocus());
  const column = { dataType: "integer", nullable: true, default: null, primaryKey: false };
  backend.driver = "sqlite";
  backend.details.mockResolvedValue({
    status: "ok",
    data: {
      columns: [
        { ...column, name: "id", primaryKey: true },
        { ...column, name: "price" },
        { ...column, name: "doubled", generation: "computed" },
        { ...column, name: "note", dataType: "text" },
      ],
      indexes: [],
      foreignKeys: [],
      triggers: [],
    },
  });
  show(
    "SELECT * FROM orders",
    [{ name: "id" }, { name: "price" }, { name: "doubled" }, { name: "note" }],
    [
      ["1", "5", "10", "new"],
      ["2", "6", "12", "paid"],
    ],
  );
  await act(async () => render(<ResultsView />));
  fireEvent.mouseDown(screen.getAllByRole("gridcell")[1]!, { button: 0 });
  fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => "7\t99\tsent" } });
  act(() => screen.getByRole("grid").focus());
  await act(async () => activeTableEditor()!.commands!.duplicateRows!.run([1]));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
  expect(backend.applyEdits.mock.lastCall?.[3]).toEqual([
    {
      kind: "update",
      key: [{ column: "id", value: "1" }],
      values: [
        { column: "price", value: "7" },
        { column: "note", value: "sent" },
      ],
    },
    {
      kind: "insert",
      values: [
        { column: "price", value: "6" },
        { column: "note", value: "paid" },
      ],
    },
  ]);
});

it("names the row as its page numbers it when a cell to export cannot be written as XML", async () => {
  const writeText = vi.fn();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const notify = vi.fn();
  const notifications = vi.spyOn(contributions, "notifications").mockReturnValue({ notify });
  show("SELECT note FROM users", [{ name: "note" }], [["one"], ["a\u0001b"]]).page = 1;
  await act(async () =>
    render(
      <>
        <ResultsView />
        <ContextMenuHost />
      </>,
    ),
  );
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Export Data" })));
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Copy as XML" })));
  expect(notify.mock.calls).toEqual([
    [
      {
        level: "error",
        title: "Cannot export data",
        body: "Row 502, column 'note' holds a character that XML cannot contain (U+0001).",
      },
    ],
  ]);
  expect(writeText).not.toHaveBeenCalled();
  notifications.mockRestore();
});

describe("unsubmitted edits of a result", () => {
  const button = (name: string) => screen.getByRole("button", { name });
  const command = (name: TableCommand) => activeTableEditor()!.commands![name]!.run([]);

  async function edited() {
    const tab = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    Object.assign(tab, { page: 1, total: 1600 });
    tab.outcome.result!.hasMore = true;
    await act(async () =>
      render(
        <>
          <ResultsView />
          <MessagesHost />
        </>,
      ),
    );
    fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
    const input = screen.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(input, { target: { value: "Changed" } });
    fireEvent.keyDown(input, { key: "Enter" });
    act(() => screen.getByRole("grid").focus());
  }

  let uninstall = () => {};
  beforeEach(() => {
    uninstall = installTableEditorFocus();
  });
  afterEach(() => uninstall());

  it.each<[string, () => void, number, number]>([
    ["Rerun Query", () => fireEvent.click(button("Rerun Query")), 1, 500],
    [
      "Execute of the SQL button",
      () => {
        fireEvent.click(button("SQL"));
        fireEvent.click(button("Execute"));
      },
      1,
      500,
    ],
    ["First Page", () => fireEvent.click(button("First Page")), 0, 500],
    ["Previous Page", () => fireEvent.click(button("Previous Page")), 0, 500],
    ["Next Page", () => fireEvent.click(button("Next Page")), 2, 500],
    ["Last Page", () => fireEvent.click(button("Last Page")), 3, 500],
    [
      "a page size",
      () => {
        fireEvent.click(button("Page size"));
        fireEvent.click(screen.getByRole("option", { name: "100" }));
      },
      0,
      100,
    ],
    ["the Reload shortcut", () => command("reload"), 1, 500],
    ["the Next Page shortcut", () => command("nextPage"), 2, 500],
    ["the Last Page shortcut", () => command("lastPage"), 3, 500],
  ])("%s asks before dropping them", async (_label, run, page, pageSize) => {
    await edited();
    run();
    await act(async () => {});
    expect(screen.getByRole("dialog", { name: "Ignore Unsubmitted Changes" })).toBeVisible();
    await act(async () => fireEvent.click(button("Cancel")));
    expect(backend.execute).not.toHaveBeenCalled();
    expect(screen.getByRole("gridcell", { name: "Changed" })).toBeVisible();
    expect(useDatabase.getState().results[0]).toMatchObject({ page: 1, pageSize: 500 });

    act(() => screen.getByRole("grid").focus());
    run();
    await act(async () => {});
    await act(async () => fireEvent.click(button("Continue")));
    expect(backend.execute).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("gridcell", { name: "Changed" })).toBeNull();
    expect(useDatabase.getState().results[0]).toMatchObject({ page, pageSize });
  });

  it.each([
    [
      "the whole value",
      "Ann, the whole name",
      [{ kind: "insert", values: [{ column: "name", value: "Ann, the whole name" }] }],
    ],
    ["nothing, when the row changed meanwhile,", "Bob", undefined],
  ])("Duplicate Rows copies %s of a value the page cut short", async (_what, stored, submitted) => {
    const tab = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    const whole = "Ann, the whole name";
    tab.outcome.result!.truncated = [{ row: 0, column: 1, length: whole.length, hash: hashOf(whole) }];
    backend.resultRow.mockResolvedValue({
      status: "ok",
      data: result([{ name: "id" }, { name: "name" }], [["1", stored]]),
    });
    await act(async () => render(<ResultsView />));
    act(() => screen.getByRole("grid").focus());
    const duplicate = () => activeTableEditor()!.commands!.duplicateRows!;
    act(() => {
      duplicate().run([0]);
    });
    // The result is busy while the value is read, so nothing is submitted meanwhile.
    expect(duplicate().enabled([0])).toBe(false);
    await act(async () => {});
    expect(duplicate().enabled([0])).toBe(true);
    await act(async () => fireEvent.click(button("Submit")));
    expect(backend.applyEdits.mock.lastCall?.[3]).toEqual(submitted);
  });

  it("Duplicate Rows copies an edit of a value the page cut short without reading the value", async () => {
    const tab = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    tab.outcome.result!.truncated = [{ row: 0, column: 1, length: 9, hash: 1 }];
    await act(async () => render(<ResultsView />));
    fireEvent.mouseDown(screen.getAllByRole("gridcell")[1]!, { button: 0 });
    fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => "Eve" } });
    act(() => screen.getByRole("grid").focus());
    await act(async () => activeTableEditor()!.commands!.duplicateRows!.run([0]));
    expect(backend.resultRow).not.toHaveBeenCalled();
    expect(screen.getAllByRole("gridcell")[3]!.textContent).toBe("Eve");
  });

  it("does not ask once they are reverted", async () => {
    await edited();
    await act(async () => fireEvent.click(button("Revert")));
    await act(async () => fireEvent.click(button("Next Page")));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(backend.execute).toHaveBeenCalledTimes(1);
  });
});

describe("counting the rows of a result", () => {
  /** The server's error for each rejected count query, else 1600 rows. */
  const rejected = new Map<string, string>();
  beforeEach(() => {
    rejected.clear();
    backend.execute.mockImplementation((_r: unknown, _id: unknown, statements: Array<{ text: string }>) => {
      const st = statements[0]!;
      const error = rejected.get(st.text) ?? null;
      const counted = { ...result([{ name: "" }], [["1600"]]), statement: st.text };
      return Promise.resolve({ status: "ok", data: [{ statement: st, result: error ? null : counted, error }] });
    });
  });

  // SQL Server (Azure SQL Edge) gave these errors for the plain wrapper.
  const orderBy =
    "[1033] The ORDER BY clause is invalid in views, inline functions, derived tables, subqueries, and common table expressions, unless TOP, OFFSET or FOR XML is also specified.";
  it.each([
    ["SELECT a FROM t ORDER BY a", "select count(*) from (\nSELECT a FROM t\n) q", orderBy],
    [
      "SELECT a FROM t UNION SELECT a FROM u ORDER BY 1 DESC",
      "select count(*) from (\nSELECT a FROM t UNION SELECT a FROM u\n) q",
      orderBy,
    ],
    [
      "WITH x AS (SELECT a FROM t), y (n) AS (SELECT 1)\nSELECT a FROM x CROSS JOIN y ORDER BY a",
      "WITH x AS (SELECT a FROM t), y (n) AS (SELECT 1)\nselect count(*) from (\nSELECT a FROM x CROSS JOIN y\n) q",
      "[156] Incorrect syntax near the keyword 'WITH'.",
    ],
    [
      "SELECT a FROM t ORDER BY a OPTION (MAXDOP 1)",
      "select count(*) from (\nSELECT a FROM t\n) q OPTION (MAXDOP 1)",
      "[156] Incorrect syntax near the keyword 'OPTION'.",
    ],
    [
      "  -- SELECT before the CTE\r\n/* outer /* inner */ comment */\nWITH x AS (SELECT a FROM t)\n-- main query\nSELECT a FROM x -- rows to count\nORDER BY a OPTION (MAXDOP 1) -- hint",
      "-- SELECT before the CTE\r\n/* outer /* inner */ comment */\nWITH x AS (SELECT a FROM t)\n-- main query\nselect count(*) from (\nSELECT a FROM x -- rows to count\n) q OPTION (MAXDOP 1) -- hint",
      null,
    ],
    // TOP and OFFSET … FETCH keep the ORDER BY that picks their rows; one in parentheses is a subquery's.
    [
      "SELECT TOP 2 a FROM t ORDER BY a DESC",
      "select count(*) from (\nSELECT TOP 2 a FROM t ORDER BY a DESC\n) q",
      null,
    ],
    [
      "SELECT a FROM t ORDER BY a OFFSET 1 ROWS FETCH NEXT 5 ROWS ONLY",
      "select count(*) from (\nSELECT a FROM t ORDER BY a OFFSET 1 ROWS FETCH NEXT 5 ROWS ONLY\n) q",
      null,
    ],
    [
      "SELECT a FROM t WHERE a IN (SELECT TOP 1 a FROM u ORDER BY a)",
      "select count(*) from (\nSELECT a FROM t WHERE a IN (SELECT TOP 1 a FROM u ORDER BY a)\n) q",
      null,
    ],
  ])("counts SQL Server's %s", async (text, sent, error) => {
    backend.driver = "sqlServer";
    if (error) rejected.set(`select count(*) from (\n${text}\n) q`, error);
    const tab = show(text, [{ name: "a" }], [["1"]]);
    expect(await countResult(tab.id)).toBe(1600);
    expect(useDatabase.getState().results[0]?.total).toBe(1600);
    expect(backend.execute.mock.lastCall?.[2]).toEqual([{ from: 0, to: sent.length, text: sent }]);
  });

  it.each(["postgres", "mysql", "sqlite", "oracle", "snowflake", "clickhouse", "jdbc"] as const)(
    "counts %s's query as it is written",
    async (driver) => {
      backend.driver = driver;
      const text = "WITH x AS (SELECT a FROM t) SELECT a FROM x ORDER BY a";
      const tab = show(text, [{ name: "a" }], [["1"]]);
      expect(await countResult(tab.id)).toBe(1600);
      expect(backend.execute.mock.lastCall?.[2]?.[0]?.text).toBe(`select count(*) from (\n${text}\n) q`);
    },
  );

  it.each([
    ["sqlite", "-- export\r\nSELECT a FROM t -- final comment"],
    ["mysql", "/* report */\n# export\nSELECT a FROM t -- final comment"],
    ["postgres", "/* outer /* inner */ comment */\n-- export\nWITH x AS (SELECT a FROM t) SELECT a FROM x"],
    ["postgres", "/* report */\n-- export\n(SELECT a FROM t)"],
    ["postgres", "/* report */ VALUES (1), (2)"],
    ["postgres", "/* report */ TABLE t"],
  ] as const)("preserves comments when counting %s's %s", async (driver, text) => {
    backend.driver = driver;
    const tab = show(text, [{ name: "a" }], [["1"]]);
    expect(await countResult(tab.id)).toBe(1600);
    expect(backend.execute.mock.lastCall?.[2]?.[0]?.text).toBe(`select count(*) from (\n${text}\n) q`);
  });

  it.each([
    ["sqlite", "INSERT INTO t VALUES (1)"],
    ["sqlite", "UPDATE t SET a = 1"],
    ["sqlite", "EXPLAIN SELECT a FROM t"],
    ["mysql", "SHOW TABLES"],
    ["sqlite", "PRAGMA table_info(t)"],
    ["mysql", "--not a MySQL comment\nSELECT a FROM t"],
    ["mysql", "/*! SELECT a FROM t */ SELECT a FROM t"],
  ] as const)("does not count %s's %s", async (driver, text) => {
    backend.driver = driver;
    const columns = [{ name: "a" }];
    expect(await countResult(show(text, columns, [["1"]]).id)).toBeNull();
    expect(await countResult(show(`/* report */\n-- export\n${text}`, columns, [["1"]]).id)).toBeNull();
    expect(backend.execute).not.toHaveBeenCalled();
  });

  it("enables Count rows and Last Page for a commented query and fetches the last page", async () => {
    backend.driver = "sqlite";
    const columns = [{ name: "n" }];
    const text = "-- Recent rows for export\nSELECT n FROM audit_numbers ORDER BY n";
    const tab = show(
      text,
      columns,
      Array.from({ length: 10 }, (_, i) => [String(i + 1)]),
    );
    tab.pageSize = 10;
    tab.outcome.result!.hasMore = true;
    const countText = `select count(*) from (\n${text}\n) q`;
    backend.execute
      .mockResolvedValueOnce({
        status: "ok",
        data: [
          {
            statement: { from: 0, to: countText.length, text: countText },
            result: result([{ name: "" }], [["25"]]),
            error: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        status: "ok",
        data: [
          {
            statement: tab.outcome.statement,
            result: result(columns, [["21"], ["22"], ["23"], ["24"], ["25"]]),
            error: null,
          },
        ],
      });

    await act(async () => render(<ResultsView />));
    expect(screen.getByTitle("Count rows")).toBeEnabled();
    const lastPage = screen.getByRole("button", { name: "Last Page" });
    expect(lastPage).toBeEnabled();
    await act(async () => fireEvent.click(lastPage));

    expect(backend.execute.mock.calls.map((call) => call.slice(2, 5))).toEqual([
      [[{ from: 0, to: countText.length, text: countText }], 0, 1],
      [[tab.outcome.statement], 20, 10],
    ]);
    expect(useDatabase.getState().results[0]).toMatchObject({ page: 2, total: 25 });
    expect(screen.getByRole("gridcell", { name: "25" })).toBeVisible();
  });
});

describe("read-only results with a reason", () => {
  it.each([
    ["SELECT * FROM a JOIN b ON a.id = b.id", [{ name: "id" }], [["1"]], "Read-only: the query joins several tables."],
    [
      "SELECT count(*) FROM users",
      [{ name: "count" }],
      [["2"]],
      "Read-only: the result is aggregated (DISTINCT, GROUP BY or an aggregate function).",
    ],
    [
      "SELECT id FROM a UNION SELECT id FROM b",
      [{ name: "id" }],
      [["1"]],
      "Read-only: the result combines several queries (UNION / INTERSECT / EXCEPT).",
    ],
    [
      "SELECT name FROM users",
      [{ name: "name" }],
      [["Ann"]],
      "Read-only: the result has no primary key of public.users.",
    ],
    [
      "SELECT name, users.* FROM users",
      [{ name: "name" }, { name: "id" }, { name: "name" }],
      [["Ann", "1", "Annie"]],
      "Read-only: the result has several columns with the same name.",
    ],
  ])("explains %s", async (text, columns, rows, expected) => {
    show(text, columns, rows);
    await act(async () => render(<ResultsView />));
    expect(await screen.findByRole("note")).toHaveTextContent(expected);
    fireEvent.doubleClick(screen.getByRole("gridcell", { name: String(rows[0]![0]) }));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).readOnly).toBe(true);
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
    expect(backend.applyEdits).not.toHaveBeenCalled();
  });

  it("resolves an unqualified SQL Server table in the console's schema", async () => {
    backend.driver = "sqlServer";
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    expect(backend.details).toHaveBeenCalledWith("pg", "public", "users");
  });

  it.each(["postgres", "sqlServer"] as const)("matches case-sensitive key columns exactly for %s", async (driver) => {
    backend.driver = driver;
    show('SELECT "ID", name FROM public.users', [{ name: "ID" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    expect(await screen.findByRole("note")).toHaveTextContent(
      "Read-only: the result has no primary key of public.users.",
    );
    expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
  });

  it.each(["clickhouse", "jdbc"] as const)("keeps %s read-only", async (driver) => {
    backend.driver = driver;
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    expect(await screen.findByRole("note")).toHaveTextContent(
      driver === "jdbc"
        ? "Use the query console to change JDBC data."
        : "Use the query console to change ClickHouse data.",
    );
    expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
  });

  it("keeps a read-only data source read-only", async () => {
    backend.readOnly = true;
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    expect(await screen.findByRole("note")).toHaveTextContent("Read-only data source.");
    expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
  });

  it("keeps a table without a primary key read-only", async () => {
    backend.details.mockResolvedValue({
      status: "ok",
      data: { ...details, columns: details.columns.map((c) => ({ ...c, primaryKey: false })) },
    });
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    await act(async () => render(<ResultsView />));
    expect(await screen.findByRole("note")).toHaveTextContent(
      "Read-only: the table has no primary key to identify rows.",
    );
  });
});

describe("the SQL button of a query result", () => {
  const statement = "SELECT id,\n  name\nFROM users";
  const script = `SELECT 1;\n\n${statement};`;
  const button = (name: string) => screen.getByRole("button", { name });
  let text = Text.empty;
  const edit = (changes: ChangeSet) => {
    const before = text;
    text = changes.apply(before);
    moveResults(["a.sql"], before, changes, text, { id: 1, version: 1 });
  };
  /** Types a line above both statements. */
  const addLine = () => edit(ChangeSet.of({ from: 0, insert: "-- report\n" }, text.length));

  /** Runs the script and opens the popup of its second result, which is selected. */
  async function openPopup() {
    text = Text.of(script.split("\n"));
    show("SELECT 0", [{ name: "v" }], [["0"]]);
    useDatabase.setState({ consoles: { "a.sql": "pg" }, results: [], running: {}, executions: {} });
    const from = script.indexOf(statement);
    backend.statements.mockResolvedValue({
      status: "ok",
      data: [
        { from: 0, to: 8, text: "SELECT 1" },
        { from, to: from + statement.length, text: statement },
      ],
    });
    await executeConsole("a.sql", script, 0, script.length);
    await act(async () => render(<ResultsView />));
    await userEvent.click(button("SQL"));
  }

  beforeEach(() => {
    backend.probe.mockResolvedValue({ status: "ok", data: { size: 1, binary: false } });
    backend.execute.mockImplementation((_r: unknown, _id: unknown, statements: SqlStatement[]) =>
      Promise.resolve({
        status: "ok",
        data: statements.map((st) => ({ statement: st, result: result([{ name: "v" }], [["1"]]), error: null })),
      }),
    );
  });

  it("shows the result's own statement, copies exactly that, and gives the focus back on Escape", async () => {
    const { writeText } = mockGridClipboard();
    await openPopup();
    expect(screen.getByRole("dialog", { name: "SQL" }).querySelector("pre")?.textContent).toBe(statement);
    await act(async () => fireEvent.click(button("Copy")));
    expect(writeText.mock.calls).toEqual([[statement]]);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "SQL" })).toBeNull();
    expect(document.activeElement).toBe(button("SQL"));
  });

  it("Execute runs that statement again and closes the popup", async () => {
    await openPopup();
    backend.execute.mockImplementation((_r: unknown, _id: unknown, [st]: SqlStatement[]) =>
      Promise.resolve({
        status: "ok",
        data: [{ statement: st, result: result([{ name: "v" }], [["2"]]), error: null }],
      }),
    );
    await act(async () => fireEvent.click(button("Execute")));
    expect(backend.execute.mock.lastCall?.[2].map((st: SqlStatement) => st.text)).toEqual([statement]);
    expect(screen.queryByRole("dialog", { name: "SQL" })).toBeNull();
    expect(screen.getAllByRole("gridcell").map((cell) => cell.textContent)).toEqual(["2"]);
  });

  it("Navigate to Source goes to where the statement is after edits during and since the run", async () => {
    const openFile = vi.fn(() => Promise.resolve());
    provideEditorService({ openFile } as never);
    const execute = backend.execute.getMockImplementation()!;
    backend.execute.mockImplementationOnce((...args) => {
      addLine();
      return execute(...args);
    });
    await openPopup();
    addLine();
    await act(async () => fireEvent.click(button("Navigate to Source")));
    // The third line of the script, below the two added ones.
    expect(openFile.mock.calls).toEqual([["a.sql", { selection: { line: 4, col: 0 }, focus: true }]]);
    expect(screen.queryByRole("dialog", { name: "SQL" })).toBeNull();
  });

  it("does not offer Navigate to Source when the file no longer exists", async () => {
    backend.probe.mockResolvedValue({ status: "error", error: { kind: "notFound", message: "a.sql" } });
    await openPopup();
    expect(backend.probe.mock.calls).toEqual([["a.sql"]]);
    expect(button("Navigate to Source")).toBeDisabled();
    expect(button("Execute")).toBeEnabled();
  });

  it("does not offer Navigate to Source while the statement is deleted from the file", async () => {
    await openPopup();
    const from = script.indexOf(statement);
    const remove = ChangeSet.of({ from, to: script.length }, text.length);
    const undo = remove.invert(text);
    const reopen = async () => {
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await userEvent.click(button("SQL"));
    };
    edit(remove);
    await reopen();
    expect(button("Navigate to Source")).toBeDisabled();
    edit(undo);
    await reopen();
    expect(button("Navigate to Source")).toBeEnabled();
  });
});

describe("result grid keyboard Submit / Revert (#2332)", () => {
  it("confirms the cell being edited, then submits; reverts pending edits", async () => {
    const uninstall = installTableEditorFocus();
    try {
      show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
      await act(async () => render(<ResultsView />));
      const submit = await screen.findByRole("button", { name: "Submit" });
      expect(submit.getAttribute("data-tooltip-shortcut")).toBeTruthy();
      const grid = screen.getByRole("grid");
      act(() => grid.focus());
      expect(getContext()).toMatchObject({ dbTableEditorFocus: true, dbTableEditorChanges: false });

      fireEvent.doubleClick(screen.getByRole("gridcell", { name: "Ann" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Edit name" }), { target: { value: "Bob" } });
      // Still the grid while a cell is being edited: ⌘↩ confirms the cell, then submits.
      expect(getContext()).toMatchObject({ dbTableEditorFocus: true, dbTableEditorChanges: true });
      await act(async () => activeTableEditor()!.submit());
      expect(backend.applyEdits).toHaveBeenCalledWith("pg", "public", "users", [
        { kind: "update", key: [{ column: "id", value: "1" }], values: [{ column: "name", value: "Bob" }] },
      ]);

      fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Edit name" }), { target: { value: "Cara" } });
      act(() => activeTableEditor()!.revert());
      expect(screen.queryByRole("textbox", { name: "Edit name" })).toBeNull();
      expect(screen.getByRole("gridcell", { name: "Ann" })).toBeTruthy();
      expect(getContext().dbTableEditorChanges).toBe(false);
    } finally {
      uninstall();
    }
  });
});

describe("Tab in the results (IDEA: Tab enters the table and moves between its cells)", () => {
  const selectedCells = () =>
    screen
      .getAllByRole("gridcell")
      .filter((cell) => cell.getAttribute("aria-selected") === "true")
      .map((cell) => cell.textContent);
  const rows = [
    ["1", "Ann"],
    ["2", "Bob"],
  ];

  it("goes from the result tab to the first cell, cell by cell, and back through the toolbar's one stop", async () => {
    const user = userEvent.setup();
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], rows);
    await act(async () => render(<ResultsView />));
    await screen.findByRole("button", { name: "Add Row" });
    act(() => screen.getByRole("tab", { name: "Result 1" }).focus());
    await user.tab();
    expect(screen.getByRole("grid")).toHaveFocus();
    expect(selectedCells()).toEqual(["1"]);
    await user.tab();
    expect(selectedCells()).toEqual(["Ann"]);
    await user.tab();
    expect(selectedCells()).toEqual(["2"]);
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(selectedCells()).toEqual(["1"]);
    await user.tab({ shift: true });
    expect(screen.getByRole("toolbar", { name: "Result actions" })).toContainElement(
      document.activeElement as HTMLElement,
    );
    await user.tab({ shift: true });
    expect(screen.getByRole("tab", { name: "Result 1" })).toHaveFocus();
  });

  it("leaves the grid after the last cell", async () => {
    const user = userEvent.setup();
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], rows);
    await act(async () => render(<ResultsView />));
    fireEvent.mouseDown(screen.getByRole("gridcell", { name: "Bob" }), { button: 0 });
    await user.tab();
    expect(screen.getByRole("grid")).not.toHaveFocus();
    expect(selectedCells()).toEqual(["Bob"]);
  });

  it("commits the cell editor with Tab and selects the next cell", async () => {
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], rows);
    await act(async () => render(<ResultsView />));
    fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
    const input = screen.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(input, { target: { value: "Cara" } });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(screen.getByRole("gridcell", { name: "Cara" })).toBeTruthy();
    expect(selectedCells()).toEqual(["2"]);
    expect(screen.getByRole("grid")).toHaveFocus();
  });

  it("goes from the Output tab to the log, past its toolbar", async () => {
    const user = userEvent.setup();
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], rows);
    useDatabase.setState({ output: [{ id: 1, time: 0, kind: "statement", text: "SELECT * FROM users" }] });
    await act(async () => render(<ResultsView />));
    fireEvent.click(screen.getByRole("tab", { name: "Output" }));
    act(() => screen.getByRole("tab", { name: "Output" }).focus());
    await user.tab();
    expect(screen.getByRole("log", { name: "Database output" })).toHaveFocus();
  });
});

describe("database output log", () => {
  it("shows only the console's lines and clears only them", async () => {
    useDatabase.setState({
      results: [],
      activeResult: 0,
      output: [
        { id: 1, time: 0, kind: "info", text: "from this console", path: "console.sql" },
        { id: 2, time: 0, kind: "info", text: "from another console", path: "other.sql" },
      ],
    });
    await act(async () => render(<ResultsContent path="console.sql" />));
    const log = screen.getByRole("log", { name: "Database output" });
    expect(log).toHaveTextContent("from this console");
    expect(log).not.toHaveTextContent("from another console");
    fireEvent.click(screen.getByRole("button", { name: "Clear All" }));
    expect(useDatabase.getState().output.map((line) => line.id)).toEqual([2]);
  });
});

it("omits a reset inserted cell from Submit instead of writing SQL NULL", async () => {
  show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
  useKeymap.setState({ preset: "intellij-macos", overrides: {} });
  const disposeActions = installCellActions();
  const disposeKeys = installKeyboardDispatcher();
  try {
    await act(async () => {
      render(<ResultsView />);
    });
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[2]!, { button: 0 });
    fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => "3\tCara" } });
    fireEvent.mouseDown(cells[3]!, { button: 0 });
    fireEvent.keyDown(screen.getByRole("grid"), { key: "Backspace", metaKey: true, shiftKey: true });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    expect(backend.applyEdits.mock.calls[0]?.[3]).toEqual([{ kind: "insert", values: [{ column: "id", value: "3" }] }]);
  } finally {
    disposeKeys();
    disposeActions();
  }
});

describe("result tab reuse (IDEA: new results replace the console's unpinned tabs)", () => {
  const runIn = (path: string, text: string) => executeConsole(path, text, 0, text.length);
  const strip = () => useDatabase.getState().results.map((r) => `${r.path}:${r.outcome.statement.text}`);
  const titles = () => useDatabase.getState().results.map((r) => r.title);
  const ids = () => useDatabase.getState().results.map((r) => r.id);
  const runNumber = (title: string) => Number(/^Result (\d+)/.exec(title)![1]);

  let nextProject = 0;
  beforeEach(() => {
    const project = useProject.getState().project;
    useProject.setState({
      project: { ...project, root: `/test/result-tabs-${++nextProject}` } as NonNullable<typeof project>,
    });
    useDatabase.setState({
      sources: [{ id: "pg", name: "Local", driver: "postgres", readOnly: false }],
      completion: { pg: { defaultSchema: "public", tables: [], foreignKeys: [] } },
      consoles: { "a.sql": "pg", "b.sql": "pg" },
      consoleSchemas: {},
      results: [],
      activeResult: null,
      output: [],
      details: {},
      running: {},
      manualCommit: new Set(),
      pendingTx: new Set(),
      consoleModes: new Map(),
      consolePendingTx: new Set(),
    });
    backend.statements.mockImplementation((_id: unknown, text: string) => {
      let from = 0;
      const statements = text.split(";").flatMap((part) => {
        const start = from + part.length - part.trimStart().length;
        from += part.length + 1;
        const st = part.trim();
        return st ? [{ from: start, to: start + st.length, text: st }] : [];
      });
      return Promise.resolve({ status: "ok", data: statements });
    });
    backend.setConsoleManualCommit.mockResolvedValue({ status: "ok", data: false });
    backend.finishConsoleTransaction.mockResolvedValue({ status: "ok", data: "committed" });
    backend.execute.mockImplementation((_r: unknown, _id: unknown, statements: Array<{ text: string }>) =>
      Promise.resolve({
        status: "ok",
        data: statements.map((st) =>
          /^bad/i.test(st.text)
            ? { statement: st, result: null, error: "syntax error" }
            : /^update/i.test(st.text)
              ? { statement: st, result: { ...result([], []), affected: 1, statement: st.text }, error: null }
              : { statement: st, result: { ...result([{ name: "v" }], [[st.text]]), statement: st.text }, error: null },
        ),
      }),
    );
  });

  it("checks the SQL after binding parameters and submits only the confirmed text", async () => {
    const text = "DELETE FROM t WHERE :condition";
    let accept!: (value: boolean) => void;
    const answer = vi.fn(() => new Promise<boolean>((resolve) => (accept = resolve)));
    const pending = executeConsole("a.sql", text, 0, text.length, undefined, undefined, answer);
    await vi.waitFor(() => expect(useDatabase.getState().dialog?.kind).toBe("params"));
    const dialog = useDatabase.getState().dialog;
    if (dialog?.kind !== "params") throw new Error("Expected parameter dialog");
    useDatabase.setState({ dialog: null });
    dialog.resolve({ ":condition": "1=1" });
    await vi.waitFor(() => expect(answer).toHaveBeenCalledOnce());
    expect(backend.execute).not.toHaveBeenCalled();
    expect(answer).toHaveBeenCalledWith(
      { text, from: 0, to: text.length },
      expect.objectContaining({ kind: "delete", reason: "always-true", from: 0, to: text.length }),
    );
    accept(true);
    await pending;
    expect(backend.execute.mock.calls[0]?.[2]).toEqual([{ text: "DELETE FROM t WHERE 1=1", from: 0, to: text.length }]);
  });

  it("replaces the console's result in place with a fresh tab, leaving other consoles' results", async () => {
    await runIn("a.sql", "SELECT 1");
    await runIn("b.sql", "SELECT b");
    const [first, other] = ids();
    await runIn("a.sql", "SELECT 2");
    expect(strip()).toEqual(["a.sql:SELECT 2", "b.sql:SELECT b"]);
    expect(ids()[0]).not.toBe(first);
    expect(ids()[1]).toBe(other);
    expect(useDatabase.getState().activeResult).toBe(ids()[0]);
    expect(runNumber(titles()[0]!)).toBe(runNumber(titles()[1]!) + 1);
  });

  it("opens one tab per result set of a batch, numbered per execution, and a single run replaces them all", async () => {
    await runIn("a.sql", "SELECT 1; SELECT 2; SELECT 3");
    const n = runNumber(titles()[0]!);
    expect(titles()).toEqual([`Result ${n}`, `Result ${n}-2`, `Result ${n}-3`]);
    expect(useDatabase.getState().activeResult).toBe(ids()[2]);
    await runIn("a.sql", "SELECT 4");
    expect(strip()).toEqual(["a.sql:SELECT 4"]);
    expect(titles()).toEqual([`Result ${n + 1}`]);
    await runIn("a.sql", "SELECT 5; SELECT 6");
    expect(titles()).toEqual([`Result ${n + 2}`, `Result ${n + 2}-2`]);
  });

  it("leaves a pinned result alone and replaces only the newer unpinned one", async () => {
    await runIn("a.sql", "SELECT 1");
    const pinned = ids()[0]!;
    pinResult(pinned, true);
    await runIn("a.sql", "SELECT 2");
    await runIn("a.sql", "SELECT 3");
    expect(strip()).toEqual(["a.sql:SELECT 1", "a.sql:SELECT 3"]);
    expect(ids()[0]).toBe(pinned);
    pinResult(pinned, false);
    await runIn("a.sql", "SELECT 4");
    expect(strip()).toEqual(["a.sql:SELECT 4"]);
  });

  it("keeps the previous results when a run returns no result set or fails", async () => {
    await runIn("a.sql", "SELECT 1");
    const before = useDatabase.getState().results;
    await runIn("a.sql", "UPDATE t SET v = 1");
    expect(useDatabase.getState().results).toBe(before);
    expect(useDatabase.getState().activeResult).toBe(0);
    await runIn("a.sql", "bad sql");
    expect(useDatabase.getState().results).toBe(before);
  });

  it("keeps a completed grid and a pinned result when a later statement fails", async () => {
    await runIn("a.sql", "SELECT old");
    const pinned = ids()[0]!;
    pinResult(pinned, true);
    await runIn("a.sql", "SELECT 1; bad sql");
    expect(ids()[0]).toBe(pinned);
    expect(strip()).toEqual(["a.sql:SELECT old", "a.sql:SELECT 1"]);
    expect(useDatabase.getState().activeResult).toBe(0);
    expect(useDatabase.getState().output.map((entry) => entry.text)).toContain("[Local] syntax error");
  });

  it.each(["stop", "timeout"])("releases an acknowledged stream with a missing terminal event on %s", async (exit) => {
    useDatabase.setState({
      sources: [{ id: "pg", name: "Local", driver: "sqlite" }],
      manualCommit: new Set(["pg"]),
    });
    await runIn("a.sql", "SELECT pinned");
    const pinned = ids()[0]!;
    pinResult(pinned, true);
    let sendDone!: () => void;
    let acknowledge!: () => void;
    backend.stream.mockImplementationOnce(
      async (_r, _id, statements: SqlStatement[], _max, _schema, _limit, channel) => {
        const completed = [
          { ...result([], []), affected: 3 },
          { ...result([], []), affected: 0 },
          result([{ name: "v" }], [["first"]]),
        ];
        completed.forEach((query, index) => {
          channel.onmessage({ type: "started", index });
          channel.onmessage({
            type: "completed",
            index,
            outcome: { statement: statements[index]!, result: query, error: null },
          });
        });
        sendDone = () => channel.onmessage({ type: "done", error: null });
        await new Promise<void>((resolve) => (acknowledge = resolve));
        return { status: "ok", data: null };
      },
    );
    vi.useFakeTimers();
    const pending = runIn("a.sql", "UPDATE t SET n = 3; CREATE TABLE saved (id INT); SELECT first; SELECT missing");
    const affected = () => useDatabase.getState().output.filter((line) => line.text === "3 rows affected in 1 ms");
    try {
      await vi.waitFor(() => expect(strip()).toEqual(["a.sql:SELECT pinned", "a.sql:SELECT first"]));
      const completed = ids()[1];
      expect(affected()).toHaveLength(1);
      expect(useDatabase.getState().pendingTx.has("pg")).toBe(true);
      expect(backend.schemas).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(useDatabase.getState().running["a.sql"]).toBeDefined();
      acknowledge();
      await vi.advanceTimersByTimeAsync(0);
      if (exit === "stop") cancelConsole("a.sql");
      await vi.advanceTimersByTimeAsync(exit === "stop" ? 0 : 60_000);
      expect(useDatabase.getState().running).toEqual({});
      expect(useDatabase.getState().executions).toEqual({});
      expect(await pending).toHaveLength(3);
      expect(ids()).toEqual([pinned, completed]);
      expect(affected()).toHaveLength(1);
      expect(useDatabase.getState().pendingTx.has("pg")).toBe(true);
      expect(backend.schemas).toHaveBeenCalledExactlyOnceWith("pg");
      const output = useDatabase.getState().output;
      expect(output.map((line) => line.text)).toContain(
        "SQL result delivery was incomplete. The final execution status is unknown.",
      );
      expect(output.map((line) => line.text)).not.toContain("Cancelled");
      expect(output.some((line) => line.kind === "error")).toBe(false);
    } finally {
      acknowledge?.();
      sendDone?.();
      await pending;
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    "waits for the real terminal event after Stop before the reply (cancelled: %s)",
    async (cancelled) => {
      useDatabase.setState({ consoleModes: new Map([[JSON.stringify(["pg", "a.sql"]), true]]) });
      let acknowledge!: () => void;
      let sendDone!: () => void;
      backend.stream.mockImplementationOnce(
        async (_r, _id, statements: SqlStatement[], _max, _schema, _limit, channel) => {
          channel.onmessage({ type: "started", index: 0 });
          channel.onmessage({
            type: "completed",
            index: 0,
            outcome: { statement: statements[0]!, result: { ...result([], []), affected: 3 }, error: null },
          });
          channel.onmessage({ type: "started", index: 1 });
          sendDone = () => {
            if (!cancelled)
              channel.onmessage({
                type: "completed",
                index: 1,
                outcome: { statement: statements[1]!, result: result([{ name: "v" }], [["actual"]]), error: null },
              });
            channel.onmessage({
              type: "done",
              error: cancelled ? { kind: "cancelled", message: "Cancelled", data: null } : null,
            });
          };
          await new Promise<void>((resolve) => (acknowledge = resolve));
          return { status: "ok", data: null };
        },
      );
      const pending = runIn("a.sql", "UPDATE t SET n = 3; SELECT n FROM t");
      try {
        await vi.waitFor(() => expect(acknowledge).toBeTypeOf("function"));
        cancelConsole("a.sql");
        acknowledge();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(useDatabase.getState().running["a.sql"]).toBeDefined();
        sendDone();
        await pending;
        const output = useDatabase.getState().output.map((line) => line.text);
        expect(output.includes("Cancelled")).toBe(cancelled);
        expect(output.includes("Transaction rolled back")).toBe(cancelled);
        expect(consoleHasPending(useDatabase.getState(), "pg", "a.sql")).toBe(!cancelled);
        expect(strip()).toEqual(cancelled ? [] : ["a.sql:SELECT n FROM t"]);
      } finally {
        acknowledge?.();
        sendDone?.();
        await pending;
      }
    },
  );

  it("keeps the grids from a fast DDL batch when refreshing schema metadata", async () => {
    useDatabase.setState({ sources: [{ id: "pg", name: "Local", driver: "sqlite" }] });
    const outcomes = await runIn("a.sql", "CREATE TABLE saved (id INT); SELECT saved");
    expect(outcomes).toHaveLength(2);
    expect(strip()).toContain("a.sql:SELECT saved");
    expect(backend.schemas).toHaveBeenCalledExactlyOnceWith("pg");
  });

  it.each([
    { label: "between statements", started: false, terminal: true, pending: true },
    { label: "during a statement", started: true, terminal: true, pending: false },
    { label: "without a terminal frame", started: true, terminal: false, pending: true },
  ])(
    "keeps the completed write and reports transaction state after cancellation $label",
    async ({ started, terminal, pending }) => {
      useDatabase.setState({ consoleModes: new Map([[JSON.stringify(["pg", "a.sql"]), true]]) });
      backend.stream.mockImplementationOnce(
        async (_r, _id, statements: SqlStatement[], _max, _schema, _limit, channel) => {
          channel.onmessage({ type: "started", index: 0 });
          channel.onmessage({
            type: "completed",
            index: 0,
            outcome: { statement: statements[0]!, result: { ...result([], []), affected: 3 }, error: null },
          });
          if (started) channel.onmessage({ type: "started", index: 1 });
          const error = { kind: "cancelled", message: "Cancelled", data: null };
          if (!terminal) return { status: "error", error };
          channel.onmessage({ type: "done", error });
          return { status: "ok", data: null };
        },
      );
      await runIn("a.sql", "UPDATE t SET n = 3; SELECT n FROM t");
      const output = useDatabase.getState().output.map((line) => line.text);
      expect(output.filter((line) => line === "3 rows affected in 1 ms")).toHaveLength(1);
      expect(output.includes("Transaction rolled back")).toBe(!pending);
      expect(consoleHasPending(useDatabase.getState(), "pg", "a.sql")).toBe(pending);
    },
  );

  it("publishes a frame of fast results together and retains every fresh grid beyond the tab limit", async () => {
    await runIn("b.sql", "SELECT pinned");
    pinResult(ids()[0]!, true);
    await runIn("b.sql", "SELECT old");
    const texts = Array.from({ length: 16 }, (_, i) => `SELECT ${i}`);
    const text = texts.join("; ");
    let finish!: () => void;
    backend.stream.mockImplementationOnce(
      async (_r, _id, statements: SqlStatement[], _max, _schema, _limit, channel) => {
        statements.forEach((statement, index) => {
          channel.onmessage({ type: "started", index });
          channel.onmessage({
            type: "completed",
            index,
            outcome: { statement, result: result([{ name: "v" }], [[String(index)]]), error: null },
          });
        });
        await new Promise<void>((resolve) => (finish = resolve));
        channel.onmessage({ type: "done", error: null });
        return { status: "ok", data: null };
      },
    );
    const publish = vi.fn();
    const pending = executeConsole("a.sql", text, 0, text.length, undefined, publish);
    try {
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
      const expected = ["b.sql:SELECT pinned", ...texts.map((query) => `a.sql:${query}`)];
      expect(strip()).toEqual(expected);
      finish();
      await pending;
      expect(strip()).toEqual(expected);
      expect(new Set(ids()).size).toBe(expected.length);
    } finally {
      finish?.();
      await pending;
    }
  });

  it("ignores results from a superseded request after an early invocation reply", async () => {
    let stale!: () => void;
    backend.stream.mockImplementationOnce(
      async (_r, _id, statements: SqlStatement[], _max, _schema, _limit, channel) => {
        const emit = (event: ExecutionEvent) => channel.onmessage(event);
        emit({ type: "started", index: 0 });
        stale = () => {
          emit({
            type: "completed",
            index: 0,
            outcome: { statement: statements[0]!, result: result([{ name: "v" }], [["stale"]]), error: null },
          });
          emit({ type: "done", error: null });
        };
        return { status: "ok", data: null };
      },
    );
    const superseded = runIn("a.sql", "SELECT stale; SELECT later");
    await vi.waitFor(() => expect(stale).toBeTypeOf("function"));
    const oldRequest = useDatabase.getState().running["a.sql"];
    expect(oldRequest).toBeDefined();
    expect(strip()).toEqual([]);
    try {
      await runIn("a.sql", "SELECT current");
      expect(backend.cancel).toHaveBeenCalledWith(oldRequest);
      stale();
      expect(await superseded).toEqual([]);
      expect(strip()).toEqual(["a.sql:SELECT current"]);
      expect(useDatabase.getState().executions).toEqual({});
      expect(useDatabase.getState().output.map((entry) => entry.text)).not.toContain("SELECT stale");
    } finally {
      stale();
      await superseded;
    }
  });

  it("syncs a lost connection reported by a superseded run", async () => {
    useDatabase.setState({ connected: new Set(["pg"]) });
    let finish!: () => void;
    backend.stream.mockImplementationOnce(
      async (_r, _id, statements: SqlStatement[], _max, _schema, _limit, channel) => {
        await new Promise<void>((resolve) => (finish = resolve));
        channel.onmessage({
          type: "completed",
          index: 0,
          outcome: { statement: statements[0], result: null, error: "Connection lost" },
        });
        channel.onmessage({ type: "done", error: null });
        return { status: "ok", data: null };
      },
    );
    const older = runIn("a.sql", "SELECT old; SELECT untouched");
    try {
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      await runIn("a.sql", "SELECT current");
      backend.connected.mockResolvedValueOnce({ status: "ok", data: [] });
      finish();
      await older;
      expect(backend.connected).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(useDatabase.getState().connected.has("pg")).toBe(false));
      expect(strip()).toEqual(["a.sql:SELECT current"]);
      expect(useDatabase.getState().output.map((entry) => entry.text)).not.toContain("SELECT old");
    } finally {
      finish?.();
      await older;
    }
  });

  it("sends the batch once without opening a stream on an older paired desktop", async () => {
    usePairedHost.setState({ host: false, commands: ["db_execute"] }, true);
    try {
      await runIn("a.sql", "SELECT 1; SELECT 2");
      expect(backend.stream).not.toHaveBeenCalled();
      expect(backend.execute).toHaveBeenCalledOnce();
      expect(strip()).toEqual(["a.sql:SELECT 1", "a.sql:SELECT 2"]);
    } finally {
      usePairedHost.setState(null, true);
    }
  });

  it.each([
    { started: false, stopped: false },
    { started: true, stopped: false },
    { started: false, stopped: true },
  ])(
    "uses the legacy remote command only before progress or Stop (started: $started, stopped: $stopped)",
    async ({ started, stopped }) => {
      const { commands } = await vi.importActual<typeof import("@/platform/ipc")>("@/platform/ipc");
      let failStream!: () => void;
      const invoke = vi.fn(
        async (
          name: string,
          args: { cmd: string; args: string; onChannel: { onmessage: (frame: ChannelFrame) => void } },
        ) => {
          expect(name).toBe("remote_invoke");
          const { statements, onProgress } = JSON.parse(args.args) as {
            statements: SqlStatement[];
            onProgress?: { $channel: number };
          };
          if (args.cmd === "db_execute_stream") {
            if (started)
              args.onChannel.onmessage({
                id: onProgress!.$channel,
                data: JSON.stringify({ type: "started", index: 0 }),
              });
            if (stopped) await new Promise<void>((resolve) => (failStream = resolve));
            throw { kind: "protocol", message: "command db_execute_stream is not available remotely", data: null };
          }
          expect(args.cmd).toBe("db_execute");
          return JSON.stringify(
            statements.map((statement) => ({
              statement,
              result: result([{ name: "v" }], [[statement.text]]),
              error: null,
            })),
          );
        },
      );
      vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
      enableRemote({
        target: { kind: "wsl", distro: "Ubuntu" },
        root: "/remote",
        host: "Ubuntu",
        os: "linux",
        commands: ["db_execute_stream", "db_execute"],
      });
      backend.stream.mockImplementationOnce(commands.dbExecuteStream);
      backend.execute.mockImplementation(commands.dbExecute);
      const pending = runIn("a.sql", "SELECT 1; SELECT 2");
      try {
        if (stopped) {
          await vi.waitFor(() => expect(failStream).toBeTypeOf("function"));
          cancelConsole("a.sql");
          failStream();
        }
        await pending;
        const legacy = !started && !stopped;
        expect(invoke.mock.calls.map(([_name, args]) => args.cmd)).toEqual(
          legacy ? ["db_execute_stream", "db_execute"] : ["db_execute_stream"],
        );
        expect(strip()).toEqual(legacy ? ["a.sql:SELECT 1", "a.sql:SELECT 2"] : []);
        if (stopped) expect(useDatabase.getState().output.map((line) => line.text)).toContain("Cancelled");
      } finally {
        failStream?.();
        await pending;
        disableRemote();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    ["postgres", "manual", '[42P01] relation "t" does not exist', true],
    ["postgres", "manual", "All manual transaction slots are in use", false],
    ["postgres", "auto", '[42P01] relation "t" does not exist', false],
    ["mysql", "manual", "[42S02] Table 't' doesn't exist", false],
  ] as const)(
    "a failed first statement on %s in Tx: %s (%s) enables Roll Back: %s",
    async (driver, mode, error, open) => {
      backend.driver = driver;
      useDatabase.setState({
        sources: [{ id: "pg", name: "Local", driver, options: { transaction: mode } }],
        manualCommit: new Set(driver === "mysql" ? ["pg"] : []),
      });
      backend.execute.mockImplementationOnce((_r: unknown, _id: unknown, [statement]: SqlStatement[]) =>
        Promise.resolve({ status: "ok", data: [{ statement, result: null, error }] }),
      );
      await runIn("a.sql", "SELECT * FROM t");
      expect(consoleHasPending(useDatabase.getState(), "pg", "a.sql")).toBe(open);
      expect(consoleHasPending(useDatabase.getState(), "pg", "b.sql")).toBe(false);
      if (!open) return;
      await finishTransaction("pg", false, "a.sql");
      expect(backend.finishConsoleTransaction).toHaveBeenLastCalledWith("pg", "a.sql", false);
      expect(consoleHasPending(useDatabase.getState(), "pg", "a.sql")).toBe(false);
    },
  );

  it("enables Roll Back after an Explain Plan that failed in a manual PostgreSQL console", async () => {
    useDatabase.setState({
      sources: [{ id: "pg", name: "Local", driver: "postgres", options: { transaction: "manual" } }],
    });
    backend.explain.mockResolvedValue({
      status: "error",
      error: { kind: "invalidInput", message: '[42P01] relation "t" does not exist', data: null },
    });
    await explainConsole("a.sql", "SELECT * FROM t", 0, 0);
    expect(consoleHasPending(useDatabase.getState(), "pg", "a.sql")).toBe(true);
  });

  it("keeps PostgreSQL transaction modes and pending writes separate across consoles", async () => {
    useDatabase.setState({
      sources: [{ id: "pg", name: "Local", driver: "postgres", options: { transaction: "manual" } }],
    });
    await setManualCommit("pg", false, "b.sql");
    expect(backend.setConsoleManualCommit).toHaveBeenLastCalledWith("pg", "b.sql", false);

    await runIn("a.sql", "INSERT INTO t VALUES (1)");
    expect(backend.setConsoleManualCommit).toHaveBeenLastCalledWith("pg", "a.sql", true);
    expect(backend.execute.mock.lastCall?.slice(7)).toEqual(["a.sql", true]);
    await runIn("b.sql", "INSERT INTO t VALUES (2)");
    expect(backend.execute.mock.lastCall?.slice(7)).toEqual(["b.sql", false]);
    expect(consoleHasPending(useDatabase.getState(), "pg", "a.sql")).toBe(true);
    expect(consoleHasPending(useDatabase.getState(), "pg", "b.sql")).toBe(false);

    await runIn("a.sql", "SELECT 17");
    const resultA = useDatabase.getState().results.find((tab) => tab.path === "a.sql")!;
    backend.resultRow.mockResolvedValue({ status: "ok", data: result([{ name: "v" }], [["17"]]) });
    await readResultRow(resultA, 0);
    expect(backend.resultRow.mock.lastCall?.slice(5)).toEqual(["a.sql", true]);

    await finishTransaction("pg", true, "a.sql");
    expect(backend.finishConsoleTransaction).toHaveBeenCalledExactlyOnceWith("pg", "a.sql", true);
    expect(consoleHasPending(useDatabase.getState(), "pg", "a.sql")).toBe(false);
  });

  describe("manual transaction outcomes", () => {
    const notify = vi.fn();
    const pending = () => consoleHasPending(useDatabase.getState(), "pg", "a.sql");
    const manual = () => consoleUsesManualCommit(useDatabase.getState(), "pg", "a.sql");
    const noTransaction = "There is no open transaction. Check whether your changes were saved.";

    beforeEach(async () => {
      useDatabase.setState({
        sources: [
          { id: "pg", name: "Local", driver: "postgres", options: { transaction: "manual" } },
          { id: "other", name: "Other", driver: "postgres" },
        ],
      });
      await runIn("a.sql", "INSERT INTO t VALUES (1)");
      expect(pending()).toBe(true);
      useDatabase.setState({ output: [] });
      const notifications = vi.spyOn(contributions, "notifications").mockReturnValue({ notify });
      const ask = vi.spyOn(messages, "ask").mockResolvedValue({ button: "commit", checked: false });
      return () => {
        ask.mockRestore();
        notifications.mockRestore();
      };
    });

    function expectCommitError(body: string) {
      const { output } = useDatabase.getState();
      expect(output).toContainEqual(expect.objectContaining({ kind: "error", text: `[Local] ${body}`, path: "a.sql" }));
      expect(output.map((line) => line.text)).not.toContain("Transaction committed");
      expect(output.map((line) => line.text)).not.toContain("commit");
      expect(notify).toHaveBeenLastCalledWith(
        expect.objectContaining({ level: "error", title: "Cannot commit", body }),
      );
    }

    describe.each([
      {
        outcome: "rolledBack",
        body: "The transaction was aborted by an earlier error and has been rolled back. Changes made in it were not saved.",
      },
      { outcome: "noTransaction", body: noTransaction },
    ])("commit returns $outcome", ({ outcome, body }) => {
      beforeEach(() => {
        backend.finishConsoleTransaction.mockResolvedValueOnce({ status: "ok", data: outcome });
      });

      it("reports the error and clears pending changes", async () => {
        expect(await finishTransaction("pg", true, "a.sql")).toBe(false);
        expect(pending()).toBe(false);
        expectCommitError(body);
      });

      it("stops the switch to auto-commit and retries without asking", async () => {
        await setManualCommit("pg", false, "a.sql");
        expect(backend.finishConsoleTransaction).toHaveBeenCalledExactlyOnceWith("pg", "a.sql", true);
        expect(manual()).toBe(true);
        expect(pending()).toBe(false);
        expectCommitError(body);
        await setManualCommit("pg", false, "a.sql");
        expect(manual()).toBe(false);
        expect(messages.ask).toHaveBeenCalledOnce();
      });

      it("stops the data source switch and retries without asking", async () => {
        expect(await rebindConsole("a.sql", "other")).toBe(false);
        expect(backend.finishConsoleTransaction).toHaveBeenCalledExactlyOnceWith("pg", "a.sql", true);
        expect(useDatabase.getState().consoles["a.sql"]).toBe("pg");
        expect(pending()).toBe(false);
        expectCommitError(body);
        expect(await rebindConsole("a.sql", "other")).toBe(true);
        expect(useDatabase.getState().consoles["a.sql"]).toBe("other");
        expect(messages.ask).toHaveBeenCalledOnce();
      });
    });

    it("keeps changes pending on a server error until the next commit returns noTransaction", async () => {
      const message = "[23505] duplicate key value violates unique constraint";
      backend.finishConsoleTransaction
        .mockResolvedValueOnce({ status: "error", error: { kind: "invalidInput", message } })
        .mockResolvedValueOnce({ status: "ok", data: "noTransaction" });
      expect(await finishTransaction("pg", true, "a.sql")).toBe(false);
      expect(pending()).toBe(true);
      expectCommitError(message);
      expect(await finishTransaction("pg", true, "a.sql")).toBe(false);
      expect(pending()).toBe(false);
      expectCommitError(noTransaction);
    });

    it.each(["committed", null])("accepts commit with %s", async (data) => {
      backend.finishConsoleTransaction.mockResolvedValueOnce({ status: "ok", data });
      expect(await finishTransaction("pg", true, "a.sql")).toBe(true);
      expect(pending()).toBe(false);
      expect(useDatabase.getState().output).toContainEqual(
        expect.objectContaining({ kind: "result", text: "Transaction committed" }),
      );
      expect(notify).not.toHaveBeenCalled();
    });

    it("accepts rollback with noTransaction", async () => {
      backend.finishConsoleTransaction.mockResolvedValueOnce({ status: "ok", data: "noTransaction" });
      expect(await finishTransaction("pg", false, "a.sql")).toBe(true);
      expect(pending()).toBe(false);
      expect(useDatabase.getState().output).toContainEqual(
        expect.objectContaining({ kind: "result", text: "Transaction rolled back" }),
      );
      expect(notify).not.toHaveBeenCalled();
    });
  });

  it("refuses a manual query on an older host and when the previous transaction is lost", async () => {
    useDatabase.setState({
      sources: [{ id: "pg", name: "Local", driver: "postgres", options: { transaction: "manual" } }],
    });
    backend.setConsoleManualCommit.mockResolvedValueOnce({
      status: "error",
      error: { kind: "protocol", message: "command db_set_console_manual_commit is not available remotely" },
    });
    await runIn("a.sql", "INSERT INTO t VALUES (1)");
    expect(backend.execute).not.toHaveBeenCalled();

    await runIn("a.sql", "INSERT INTO t VALUES (2)");
    expect(consoleHasPending(useDatabase.getState(), "pg", "a.sql")).toBe(true);
    backend.setConsoleManualCommit.mockResolvedValueOnce({ status: "ok", data: true });
    await runIn("a.sql", "INSERT INTO t VALUES (3)");
    expect(backend.execute).toHaveBeenCalledTimes(1);
    expect(consoleHasPending(useDatabase.getState(), "pg", "a.sql")).toBe(false);
    expect(
      useDatabase
        .getState()
        .output.map((line) => line.text)
        .join("\n"),
    ).toContain("The previous transaction is no longer available");

    await runIn("a.sql", "INSERT INTO t VALUES (4)");
    backend.setConsoleManualCommit.mockResolvedValueOnce({ status: "ok", data: true });
    expect(await finishTransaction("pg", true, "a.sql")).toBe(false);
    expect(backend.finishConsoleTransaction).not.toHaveBeenCalled();
  });

  it("retires a closed console after delayed manual registration without sending its SQL", async () => {
    useDatabase.setState({
      sources: [{ id: "pg", name: "Local", driver: "postgres", options: { transaction: "manual" } }],
    });
    const path = "a.sql";
    let paths = [path];
    let tabsChanged!: () => void;
    let registered!: () => void;
    backend.setConsoleManualCommit.mockImplementationOnce(
      () => new Promise((resolve) => (registered = () => resolve({ status: "ok", data: true }))),
    );
    backend.releaseConsole.mockResolvedValue({ status: "ok", data: null });
    const editor = vi.spyOn(contributions, "maybeEditorService").mockReturnValue({
      openPaths: () => paths,
      onOpenTabsChange: (listener) => {
        tabsChanged = listener;
        return () => {};
      },
    } as contributions.EditorService);
    const stopWatching = watchConsoleSessions();
    const running = runIn(path, "INSERT INTO t VALUES (1)");
    try {
      await vi.waitFor(() => expect(registered).toBeTypeOf("function"));
      paths = [];
      tabsChanged();
      expect(backend.releaseConsole).not.toHaveBeenCalled();
      registered();
      await running;
      await vi.waitFor(() => expect(backend.releaseConsole).toHaveBeenCalledExactlyOnceWith(path, "pg"));
      expect(backend.execute).not.toHaveBeenCalled();
    } finally {
      registered?.();
      await running;
      stopWatching();
      editor.mockRestore();
    }
  });

  const sessionDrivers = ["clickhouse", "jdbc", "mysql", "sqlite", "sqlServer", "oracle"] as const;
  it.each(sessionDrivers)("keeps %s results in their editor session", async (driver) => {
    const first = "/project/console.sql";
    const second = "/project/console_1.sql";
    useDatabase.setState({
      sources: [{ id: "pg", name: "Local", driver, readOnly: false }],
    });
    backend.resultRow.mockResolvedValue({ status: "ok", data: result([{ name: "v" }], [["1"]]) });
    backend.explain.mockResolvedValue({ status: "ok", data: [] });

    await runIn(first, "SELECT 1");
    expect(backend.execute.mock.lastCall?.[7]).toBe(first);
    await runIn(second, "SELECT 2");
    expect(backend.execute.mock.lastCall?.[7]).toBe(second);
    const firstResult = useDatabase.getState().results.find((tab) => tab.path === first)!;

    await loadResultPage(firstResult.id, 1, 1);
    expect(backend.execute.mock.lastCall?.[7]).toBe(first);
    await countResult(firstResult.id);
    expect(backend.execute.mock.lastCall?.[7]).toBe(first);
    await readResultPage(firstResult);
    expect(backend.execute.mock.lastCall?.[7]).toBe(first);
    await readResultRow(firstResult, 1);
    expect(backend.resultRow.mock.lastCall?.[5]).toBe(first);

    if (driver === "clickhouse") {
      await explainConsole(second, "SELECT 2", 0, 0);
      expect(backend.explain.mock.lastCall?.[4]).toBe(second);
      const plan = useDatabase.getState().results.find((tab) => !!tab.plan)!;
      await rerunResult(plan.id);
      expect(backend.explain.mock.lastCall?.[4]).toBe(second);
    }

    await runSql("pg", ["SELECT 3"]);
    expect(backend.execute.mock.lastCall?.[7]).toBeNull();

    let paths = [first, second];
    let tabsChanged!: () => void;
    let released!: () => void;
    backend.releaseConsole.mockImplementationOnce(
      () => new Promise((resolve) => (released = () => resolve({ status: "ok", data: null }))),
    );
    const editor = vi.spyOn(contributions, "maybeEditorService").mockReturnValue({
      openPaths: () => paths,
      onOpenTabsChange: (listener) => {
        tabsChanged = listener;
        return () => {};
      },
    } as contributions.EditorService);
    const stopWatching = watchConsoleSessions();
    try {
      paths = [second];
      tabsChanged();
      expect(backend.releaseConsole).not.toHaveBeenCalled();
      closeResult(firstResult.id);
      await vi.waitFor(() => expect(backend.releaseConsole).toHaveBeenCalledExactlyOnceWith(first, "pg"));

      paths = [first, second];
      tabsChanged();
      const before = backend.execute.mock.calls.length;
      const reopened = runIn(first, "SELECT 4");
      await vi.waitFor(() => expect(useDatabase.getState().running[first]).toBeDefined());
      expect(backend.execute).toHaveBeenCalledTimes(before);
      released();
      await reopened;
      expect(backend.execute.mock.lastCall?.[7]).toBe(first);
    } finally {
      released?.();
      stopWatching();
      editor.mockRestore();
    }
  });

  it.each([
    ["duckdb", 1],
    ["mysql", 0],
    ["", 0],
  ] as const)("requests a plan for JDBC vendor %s only when supported", async (vendor, calls) => {
    useDatabase.setState({ sources: [{ id: "pg", name: "Local", driver: "jdbc", vendor }] });
    backend.explain.mockResolvedValue({ status: "ok", data: [] });
    await explainConsole("a.sql", "SELECT 1", 0, 0);
    expect(backend.explain.mock.calls.map((call) => call[4])).toEqual(calls ? ["a.sql"] : []);
    expect(useDatabase.getState().results).toHaveLength(calls);
  });

  it("never replaces the Query Plan from a run, and appends a new plan beside a pinned one", async () => {
    backend.explain.mockResolvedValue({ status: "ok", data: [] });
    await explainConsole("a.sql", "SELECT 1", 0, 0);
    await runIn("a.sql", "SELECT 2");
    const plan = ids()[0]!;
    expect(useDatabase.getState().results.map((r) => !!r.plan)).toEqual([true, false]);
    await runIn("a.sql", "SELECT 3");
    expect(ids()[0]).toBe(plan);
    pinResult(plan, true);
    await explainConsole("a.sql", "SELECT 4", 0, 0);
    expect(
      useDatabase
        .getState()
        .results.filter((r) => r.plan)
        .map((r) => r.outcome.statement.text),
    ).toEqual(["SELECT 1", "SELECT 4"]);
  });

  it("drops the oldest unpinned results beyond 12 but never pinned or new ones", async () => {
    const paths = Array.from({ length: 12 }, (_, i) => `c${i}.sql`);
    useDatabase.setState((s) => ({ consoles: { ...s.consoles, ...Object.fromEntries(paths.map((p) => [p, "pg"])) } }));
    // oxlint-disable-next-line no-await-in-loop -- runs establish result recency order; parallel runs would race which tabs count as oldest and get dropped
    for (const path of paths) await runIn(path, "SELECT 0");
    pinResult(ids()[0]!, true);
    await runIn("a.sql", "SELECT 1; SELECT 2");
    // c1 and c2 go (oldest unpinned); pinned c0 and both new results stay.
    expect(strip()).toEqual([
      "c0.sql:SELECT 0",
      ...paths.slice(3).map((p) => `${p}:SELECT 0`),
      "a.sql:SELECT 1",
      "a.sql:SELECT 2",
    ]);
    for (const r of useDatabase.getState().results) pinResult(r.id, true);
    await runIn("b.sql", "SELECT b");
    expect(strip()).toHaveLength(13);
    expect(strip().at(-1)).toBe("b.sql:SELECT b");
  });

  it("stays on the new result when a replaced tab's rerun fails afterwards", async () => {
    await runIn("a.sql", "SELECT 1");
    const old = ids()[0]!;
    let fail!: () => void;
    backend.execute.mockImplementationOnce(
      (_r: unknown, _id: unknown, statements: Array<{ text: string }>) =>
        new Promise((resolve) => {
          fail = () => resolve({ status: "ok", data: [{ statement: statements[0], result: null, error: "gone" }] });
        }),
    );
    const rerun = rerunResult(old);
    await runIn("a.sql", "SELECT 2");
    const fresh = ids()[0]!;
    fail();
    await rerun;
    expect(useDatabase.getState().activeResult).toBe(fresh);
  });
});

describe("a console request in flight", () => {
  const hold = () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const execute = backend.execute.getMockImplementation()!;
    backend.execute.mockImplementationOnce(async (...args: unknown[]) => {
      await gate;
      return execute(...(args as Parameters<typeof execute>));
    });
    return () => finish();
  };

  it("shows that it is executing instead of No results on a first run", async () => {
    show("SELECT 1", [{ name: "id" }], [["1"]]);
    useDatabase.setState({ results: [], activeResult: null, consoles: { "console.sql": "pg" } });
    const finish = hold();
    await act(async () => render(<ResultsView />));
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = executeConsole("console.sql", "SELECT pg_sleep(5)", 0, 0);
      await vi.waitFor(() => expect(backend.execute).toHaveBeenCalled());
    });
    expect(screen.queryByText("No results")).toBeNull();
    expect(screen.getByText("Executing in console.sql…").parentElement).toHaveTextContent(/\d+ ms$/);
    await act(async () => {
      finish();
      await pending;
    });
    expect(screen.queryByText(/Executing in/)).toBeNull();
    expect(useDatabase.getState().executions).toEqual({});
  });

  it("does not put the ticking elapsed time in the executing status live region", async () => {
    show("SELECT 1", [{ name: "id" }], [["1"]]);
    useDatabase.setState({ results: [], activeResult: null, consoles: { "console.sql": "pg" } });
    const finish = hold();
    await act(async () => render(<ResultsView />));
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = executeConsole("console.sql", "SELECT pg_sleep(5)", 0, 0);
      await vi.waitFor(() => expect(backend.execute).toHaveBeenCalled());
    });
    const statuses = screen.getAllByRole("status");
    const announced = statuses.map((el) => el.textContent);
    expect(announced.some((text) => text?.includes("Executing in console.sql…"))).toBe(true);
    for (const status of statuses) {
      expect(status.textContent).not.toMatch(/\d+ ms|\d+\.\d+ s/);
      expect(status.querySelector('[role="status"]')).toBeNull();
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(screen.getAllByRole("status").map((el) => el.textContent)).toEqual(announced);
    expect(screen.getByText("Executing in console.sql…").parentElement).toHaveTextContent(/\d+ ms$/);
    await act(async () => {
      finish();
      await pending;
    });
  });

  it("keeps the previous result visible while the next run executes", async () => {
    show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    useDatabase.setState({ consoles: { "console.sql": "pg" } });
    backend.statements.mockResolvedValueOnce({
      status: "ok",
      data: [
        { from: 0, to: 8, text: "SELECT 1" },
        { from: 10, to: 18, text: "SELECT 2" },
      ],
    });
    const finish = hold();
    await act(async () => render(<ResultsView />));
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = executeConsole("console.sql", "SELECT 1; SELECT 2", 0, 18);
      await vi.waitFor(() => expect(backend.execute).toHaveBeenCalled());
    });
    expect(await screen.findByText("Executing statement 1 of 2 in console.sql…")).toBeTruthy();
    expect(screen.getByText("Ann")).toBeTruthy();
    await act(async () => {
      finish();
      await pending;
    });
    expect(screen.queryByText(/Executing/)).toBeNull();
  });

  it("does not block console execution on cold completion metadata", async () => {
    show("SELECT 1", [{ name: "id" }], [["1"]]);
    backend.completion.mockImplementation(() => new Promise(() => {}));
    useDatabase.setState({
      sources: [{ id: "ch", name: "ClickHouse", driver: "clickhouse", readOnly: true }],
      completion: {},
      results: [],
      activeResult: null,
      consoles: { "console.sql": "ch" },
      consoleSchemas: {},
    });
    await act(async () => render(<ResultsView />));
    await act(async () => {
      await executeConsole("console.sql", "SHOW CREATE TABLE default.events", 0, 32);
    });
    expect(backend.completion).not.toHaveBeenCalled();
    expect(backend.execute).toHaveBeenCalledWith(
      expect.any(Number),
      "ch",
      [{ from: 0, to: 32, text: "SHOW CREATE TABLE default.events" }],
      0,
      500,
      null,
      expect.any(Number),
      "console.sql",
      null,
    );
  });

  it("stops immediately when cancelled while loading default completion metadata", async () => {
    show("SELECT 1", [{ name: "id" }], [["1"]]);
    backend.completion.mockImplementation(() => new Promise(() => {}));
    useDatabase.setState({
      completion: {},
      results: [],
      activeResult: null,
      consoles: { "console.sql": "pg" },
      consoleSchemas: {},
    });
    await act(async () => render(<ResultsView />));
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = executeConsole("console.sql", "SELECT 1", 0, 8);
      await vi.waitFor(() => expect(backend.completion).toHaveBeenCalledOnce());
    });
    const stopButton = screen.getByRole("button", { name: "Stop" });
    await act(async () => {
      fireEvent.click(stopButton);
      await pending;
    });
    expect(backend.cancel).toHaveBeenCalledTimes(1);
    expect(backend.execute).not.toHaveBeenCalled();
    expect(useDatabase.getState().running["console.sql"]).toBeUndefined();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("stops immediately when cancelled while waiting on console session setup", async () => {
    show("SELECT 1", [{ name: "id" }], [["1"]]);
    useDatabase.setState({
      sources: [{ id: "pg", name: "Local", driver: "postgres", options: { transaction: "manual" } }],
      results: [],
      activeResult: null,
      consoles: { "console.sql": "pg" },
    });
    backend.setConsoleManualCommit.mockImplementation(() => new Promise(() => {}));
    await act(async () => render(<ResultsView />));
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = executeConsole("console.sql", "SELECT 1", 0, 8);
      await vi.waitFor(() => expect(backend.setConsoleManualCommit).toHaveBeenCalled());
    });
    expect(useDatabase.getState().running["console.sql"]).toBeTypeOf("number");
    const stopButton = screen.getByRole("button", { name: "Stop" });
    await act(async () => {
      fireEvent.click(stopButton);
      await pending;
    });
    expect(backend.cancel).toHaveBeenCalledTimes(1);
    expect(backend.execute).not.toHaveBeenCalled();
    expect(useDatabase.getState().running["console.sql"]).toBeUndefined();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });
});

describe("All rows", () => {
  const chunk = (rows: (string | null)[][], hasMore: boolean, truncated: DbQueryResult["truncated"] = []) => ({
    ...result([{ name: "id" }, { name: "name" }], rows),
    hasMore,
    truncated,
  });
  const execResult = (statement: SqlStatement, value: DbQueryResult) => ({
    status: "ok" as const,
    data: [{ statement, result: { ...value, statement: statement.text }, error: null }],
  });

  let projectId = 0;
  beforeEach(() => {
    const project = useProject.getState().project;
    useProject.setState({
      project: { ...project, root: `/test/all-rows-${++projectId}` } as NonNullable<typeof project>,
    });
    backend.setConsoleManualCommit.mockReset().mockResolvedValue({ status: "ok", data: false });
    backend.finishConsoleTransaction.mockReset().mockResolvedValue({ status: "ok", data: "committed" });
    backend.releaseConsole.mockReset().mockResolvedValue({ status: "ok", data: null });
    useDatabase.setState({
      maxRows: 500,
      sources: [],
      results: [],
      inline: [],
      activeResult: null,
      output: [],
      details: {},
      consoles: {},
      consoleSchemas: {},
      consoleModes: new Map(),
      manualCommit: new Set(),
      pendingTx: new Set(),
      consolePendingTx: new Set(),
      running: {},
      executions: {},
      connected: new Set(),
    });
  });

  afterEach(() => {
    useDatabase.setState({ maxRows: 500 });
  });

  it("loads read-only All rows in chunks, appends truncated offsets and never sends the sentinel", async () => {
    backend.driver = "postgres";
    const tab = show("SELECT * FROM users LIMIT 4", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    tab.outcome.result!.hasMore = true;
    tab.outcome.result!.truncated = [{ row: 0, column: 1, length: 9, hash: 1 }];
    const calls: Array<[number, number, string | null]> = [];
    backend.execute.mockImplementation(
      (
        _r: unknown,
        _id: unknown,
        statements: SqlStatement[],
        skip: number,
        maxRows: number,
        _schema: unknown,
        _cell: unknown,
        _console: unknown,
        _manual: unknown,
        cursorLoad: string | null,
      ) => {
        calls.push([skip, maxRows, cursorLoad]);
        const first = chunk(
          [
            ["1", "Ann"],
            ["2", "Bob"],
          ],
          true,
          [{ row: 1, column: 1, length: 9, hash: 2 }],
        );
        const second = chunk(
          [
            ["3", "Cat"],
            ["4", "Dan"],
          ],
          false,
          [{ row: 0, column: 1, length: 9, hash: 3 }],
        );
        return Promise.resolve(execResult(statements[0]!, skip === 0 ? first : second));
      },
    );
    await loadResultPage(tab.id, 0, ALL_ROWS);
    expect(calls.slice(0, 2).map(([skip, maxRows]) => [skip, maxRows])).toEqual([
      [0, ALL_ROWS_CHUNK],
      [2, ALL_ROWS_CHUNK],
    ]);
    expect(calls[0]?.[2]).toBeTruthy();
    expect(calls[1]?.[2]).toBe(calls[0]?.[2]);
    expect(calls.every(([, maxRows]) => maxRows !== ALL_ROWS)).toBe(true);
    const loaded = useDatabase.getState().results[0]!;
    expect(loaded).toMatchObject({ page: 0, pageSize: ALL_ROWS, total: 4, busy: false });
    expect(loaded.outcome.result!.rows).toEqual([
      ["1", "Ann"],
      ["2", "Bob"],
      ["3", "Cat"],
      ["4", "Dan"],
    ]);
    expect(loaded.outcome.result!.hasMore).toBe(false);
    expect(loaded.outcome.result!.truncated?.map((c) => [c.row, c.column])).toEqual([
      [1, 1],
      [2, 1],
    ]);
    expect(backend.execute.mock.calls[0]?.[2]).toEqual([tab.outcome.statement]);
    // A LIMIT in the query is preserved; one page with no hasMore finishes All at once.
    calls.length = 0;
    backend.execute.mockImplementation(
      (
        _r: unknown,
        _id: unknown,
        statements: SqlStatement[],
        skip: number,
        maxRows: number,
        _schema: unknown,
        _cell: unknown,
        _console: unknown,
        _manual: unknown,
        cursorLoad: string | null,
      ) => {
        calls.push([skip, maxRows, cursorLoad]);
        return Promise.resolve(
          execResult(
            statements[0]!,
            chunk(
              [
                ["1", "Ann"],
                ["2", "Bob"],
              ],
              false,
            ),
          ),
        );
      },
    );
    await loadResultPage(tab.id, 0, ALL_ROWS, true);
    expect(calls.slice(0, 1).map(([skip, maxRows]) => [skip, maxRows])).toEqual([[0, ALL_ROWS_CHUNK]]);
    expect(calls[0]?.[2]).toBeTruthy();
    expect(useDatabase.getState().results[0]?.total).toBe(2);
  });

  it("stops an All load when a page is empty even if it claims hasMore", async () => {
    backend.driver = "postgres";
    const tab = show("SELECT * FROM empty", [{ name: "id" }], []);
    tab.outcome.result!.hasMore = true;
    backend.execute.mockImplementation((_r: unknown, _id: unknown, statements: SqlStatement[]) =>
      Promise.resolve(execResult(statements[0]!, chunk([], true))),
    );
    await loadResultPage(tab.id, 0, ALL_ROWS);
    expect(backend.execute).toHaveBeenCalledTimes(1);
    const loaded = useDatabase.getState().results[0]!;
    expect(loaded).toMatchObject({ busy: false, total: 0 });
    expect(loaded.outcome.result).toMatchObject({ rows: [], hasMore: false });
  });

  it.each([
    "INSERT INTO users (id) VALUES (1) RETURNING id",
    "WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d",
  ])("does not replay a non-read-only statement when All is requested: %s", async (text) => {
    backend.driver = "postgres";
    const tab = show(text, [{ name: "id" }], [["1"]]);
    tab.pageSize = 500;
    await loadResultPage(tab.id, 0, ALL_ROWS);
    expect(backend.execute).not.toHaveBeenCalled();
    expect(useDatabase.getState().results[0]).toMatchObject({ page: 0, pageSize: 500 });
    expect(useDatabase.getState().results[0]?.busy).toBeFalsy();
  });

  it("drops a cancelled All response and lets a finite page replace it", async () => {
    backend.driver = "postgres";
    const tab = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    let releaseAll!: (value: unknown) => void;
    let calls = 0;
    backend.execute.mockImplementation((_r: unknown, _id: unknown, statements: SqlStatement[]) => {
      calls++;
      if (calls === 1)
        return new Promise((resolve) => {
          releaseAll = resolve;
        });
      return Promise.resolve(execResult(statements[0]!, chunk([["9", "New"]], false)));
    });
    const all = loadResultPage(tab.id, 0, ALL_ROWS);
    await vi.waitFor(() => expect(backend.execute).toHaveBeenCalledTimes(1));
    cancelResultLoad(tab.id);
    expect(useDatabase.getState().results[0]).toMatchObject({ page: 0, pageSize: 500, busy: false });
    await loadResultPage(tab.id, 0, 100);
    expect(useDatabase.getState().results[0]).toMatchObject({ page: 0, pageSize: 100, total: null, busy: false });
    releaseAll(execResult({ from: 0, to: 19, text: "SELECT * FROM users" }, chunk([["2", "Stale"]], false)));
    await Promise.resolve();
    await all.catch(() => {});
    expect(useDatabase.getState().results[0]?.outcome.result?.rows).toEqual([["9", "New"]]);
    expect(backend.cancel).toHaveBeenCalled();
  });

  it("ends an All load on a chunk error, keeps loaded rows and allows a retry", async () => {
    backend.driver = "postgres";
    const tab = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    let calls = 0;
    backend.execute.mockImplementation((_r: unknown, _id: unknown, statements: SqlStatement[]) => {
      calls++;
      if (calls === 1) return Promise.resolve(execResult(statements[0]!, chunk([["1", "Ann"]], true)));
      return Promise.resolve({
        status: "ok" as const,
        data: [{ statement: statements[0]!, result: null, error: "cursor lost" }],
      });
    });
    await loadResultPage(tab.id, 0, ALL_ROWS);
    let loaded = useDatabase.getState().results[0]!;
    expect(loaded).toMatchObject({ busy: false, page: 0, pageSize: ALL_ROWS, total: null });
    expect(loaded.outcome.result).toMatchObject({ rows: [["1", "Ann"]], hasMore: true });
    expect(useDatabase.getState().output.some((line) => line.kind === "error" && line.text === "cursor lost")).toBe(
      true,
    );
    backend.execute.mockImplementation((_r: unknown, _id: unknown, statements: SqlStatement[]) =>
      Promise.resolve(
        execResult(
          statements[0]!,
          chunk(
            [
              ["1", "Ann"],
              ["2", "Bob"],
            ],
            false,
          ),
        ),
      ),
    );
    await loadResultPage(tab.id, 0, ALL_ROWS);
    loaded = useDatabase.getState().results[0]!;
    expect(loaded).toMatchObject({ busy: false, page: 0, pageSize: ALL_ROWS, total: 2 });
    expect(loaded.outcome.result).toMatchObject({
      rows: [
        ["1", "Ann"],
        ["2", "Bob"],
      ],
      hasMore: false,
    });
  });

  it("keeps stopped All rows and ignores a stale rejection after switching to a finite page and retrying All", async () => {
    backend.driver = "postgres";
    const tab = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    let settleOld!: (value: unknown) => void;
    let settleNew!: (value: unknown) => void;
    let calls = 0;
    backend.execute.mockImplementation(
      (_r: unknown, _id: unknown, statements: SqlStatement[], _skip: number, maxRows: number) => {
        calls++;
        if (maxRows === 500) return Promise.resolve(execResult(statements[0]!, chunk([["9", "New"]], false)));
        if (calls === 1) return Promise.resolve(execResult(statements[0]!, chunk([["1", "Ann"]], true)));
        if (calls === 2)
          return new Promise((resolve) => {
            settleOld = resolve;
          });
        return new Promise((resolve) => {
          settleNew = resolve;
        });
      },
    );
    const pending = loadResultPage(tab.id, 0, ALL_ROWS);
    await vi.waitFor(() => expect(backend.execute).toHaveBeenCalledTimes(2));
    cancelResultLoad(tab.id);
    expect(useDatabase.getState().results[0]).toMatchObject({ busy: false, page: 0, pageSize: ALL_ROWS, total: null });
    expect(useDatabase.getState().results[0]?.outcome.result).toMatchObject({
      rows: [["1", "Ann"]],
      hasMore: true,
    });
    expect(backend.cancel).toHaveBeenCalled();

    // Switch to a finite page while the old request is still unanswered.
    await loadResultPage(tab.id, 0, 500);
    expect(useDatabase.getState().results[0]).toMatchObject({ busy: false, pageSize: 500 });
    expect(useDatabase.getState().results[0]?.outcome.result?.rows).toEqual([["9", "New"]]);

    // Retry All immediately; the old request must not clear this new load's busy or replace its rows.
    const retry = loadResultPage(tab.id, 0, ALL_ROWS);
    await vi.waitFor(() => expect(backend.execute).toHaveBeenCalledTimes(4));
    expect(useDatabase.getState().results[0]).toMatchObject({ busy: true, page: 0, pageSize: ALL_ROWS, total: null });
    settleOld({ status: "error", error: { kind: "invalid", message: "old failed", data: null } });
    await pending;
    expect(useDatabase.getState().results[0]).toMatchObject({ busy: true, page: 0, pageSize: ALL_ROWS, total: null });
    expect(useDatabase.getState().results[0]?.outcome.result?.rows).toEqual([["9", "New"]]);
    expect(useDatabase.getState().output.map((line) => line.text)).not.toContain("old failed");

    settleNew(execResult({ from: 0, to: 19, text: "SELECT * FROM users" }, chunk([["7", "Retry"]], false)));
    await retry;
    expect(useDatabase.getState().results[0]).toMatchObject({ busy: false, page: 0, pageSize: ALL_ROWS, total: 1 });
    expect(useDatabase.getState().results[0]?.outcome.result).toMatchObject({
      rows: [["7", "Retry"]],
      hasMore: false,
    });
  });

  it("shows a stopped All result as loaded rows rather than a known total", async () => {
    backend.driver = "postgres";
    const tab = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    let calls = 0;
    backend.execute.mockImplementation((_r: unknown, _id: unknown, statements: SqlStatement[]) => {
      calls++;
      if (calls === 1) return Promise.resolve(execResult(statements[0]!, chunk([["1", "Ann"]], true)));
      return new Promise(() => {});
    });
    void loadResultPage(tab.id, 0, ALL_ROWS);
    await vi.waitFor(() => expect(backend.execute).toHaveBeenCalledTimes(2));
    cancelResultLoad(tab.id);
    await act(async () => render(<ResultsView />));
    expect(screen.getByText("1-1 loaded")).toBeVisible();
    expect(screen.queryByText("1-1 of 1")).toBeNull();
  });

  it("groups the digits of the pager's range, total and page sizes", async () => {
    backend.driver = "postgres";
    const tab = show(
      "SELECT n FROM audit_numbers ORDER BY n",
      [{ name: "n" }],
      Array.from({ length: 10 }, (_, i) => [String(1231 + i)]),
    );
    tab.page = 123;
    tab.pageSize = 10;
    tab.total = 6210;
    tab.outcome.result!.hasMore = true;

    await act(async () => render(<ResultsView />));

    expect(screen.getByText("1,231-1,240 of 6,210")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "10",
      "100",
      "500",
      "1,000",
      "All",
    ]);
  });

  it("offers All in the result pager, shows 1-N of N and disables paging", async () => {
    backend.driver = "postgres";
    const tab = show(
      "SELECT * FROM users",
      [{ name: "id" }, { name: "name" }],
      [
        ["1", "Ann"],
        ["2", "Bob"],
      ],
    );
    await loadResultPage(tab.id, 0, 500);
    backend.execute.mockImplementation((_r: unknown, _id: unknown, statements: SqlStatement[]) =>
      Promise.resolve(
        execResult(
          statements[0]!,
          chunk(
            [
              ["1", "Ann"],
              ["2", "Bob"],
            ],
            false,
          ),
        ),
      ),
    );
    await act(async () =>
      render(
        <>
          <ResultsView />
          <MessagesHost />
        </>,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    const all = screen.getByRole("option", { name: "All" });
    await act(async () => fireEvent.click(all));
    expect(await screen.findByText("1-2 of 2")).toBeVisible();
    expect(screen.getByRole("button", { name: "Next Page" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Last Page" })).toBeDisabled();
    expect(backend.execute.mock.calls.at(-1)?.[4]).toBe(ALL_ROWS_CHUNK);
  });

  it("never requests All from a driver without cursors and uses finite pages", async () => {
    backend.driver = "oracle";
    const tab = show("SELECT * FROM employees", [{ name: "id" }], [["1"]]);
    await loadResultPage(tab.id, 0, ALL_ROWS);
    expect(backend.execute).not.toHaveBeenCalled();
    expect(useDatabase.getState().results[0]).toMatchObject({ page: 0, pageSize: 500 });
    await loadResultPage(tab.id, 0, 500);
    expect(backend.execute).toHaveBeenCalledTimes(1);
    expect(backend.execute.mock.calls[0]?.[4]).toBe(500);
    expect(backend.execute.mock.calls[0]).toHaveLength(9);
  });

  it("offers All disabled in the pager for a driver without cursors", async () => {
    backend.driver = "oracle";
    show("SELECT * FROM employees", [{ name: "id" }], [["1"]]);
    await act(async () => render(<ResultsView />));
    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
    expect(backend.execute).not.toHaveBeenCalled();
    expect(useDatabase.getState().results[0]?.pageSize).toBe(500);
  });

  it("falls back a console All request to a finite chunk for drivers without cursors", async () => {
    backend.driver = "oracle";
    useDatabase.setState({
      maxRows: ALL_ROWS,
      sources: [{ id: "pg", name: "Local", driver: "oracle", readOnly: false }],
      completion: { pg: { defaultSchema: "PUBLIC", tables: [], foreignKeys: [] } },
      consoles: { "oracle-all.sql": "pg" },
      consoleSchemas: {},
      results: [],
      activeResult: null,
      output: [],
      details: {},
      running: {},
      manualCommit: new Set(),
      pendingTx: new Set(),
      consoleModes: new Map(),
      consolePendingTx: new Set(),
      connected: new Set(["pg"]),
    });
    backend.statements.mockImplementation((_id: unknown, text: string) =>
      Promise.resolve({ status: "ok", data: [{ from: 0, to: text.length, text }] }),
    );
    backend.execute.mockImplementation(
      (
        _r: unknown,
        _id: unknown,
        statements: SqlStatement[],
        _skip: number,
        maxRows: number,
        _schema: unknown,
        _cell: unknown,
        console: unknown,
        _manual: unknown,
      ) => {
        expect(maxRows).toBe(ALL_ROWS_CHUNK);
        expect(console).toBe("oracle-all.sql");
        return Promise.resolve(execResult(statements[0]!, chunk([["1", "Ann"]], true)));
      },
    );
    await executeConsole("oracle-all.sql", "SELECT * FROM employees", 0, 28);
    expect(backend.execute).toHaveBeenCalledTimes(1);
    const tab = useDatabase.getState().results[0]!;
    expect(tab).toMatchObject({ page: 0, pageSize: ALL_ROWS_CHUNK });
    expect(tab.busy).toBeFalsy();
    expect(tab.outcome.result?.hasMore).toBe(true);
  });

  it("cancels only the active continuation chunk of a console All result", async () => {
    backend.driver = "postgres";
    const old = show("SELECT * FROM old", [{ name: "id" }, { name: "name" }], [["9", "Old"]]);
    old.path = "local-all.sql";
    useDatabase.setState({
      maxRows: ALL_ROWS,
      sources: [{ id: "pg", name: "Local", driver: "postgres", readOnly: false }],
      completion: { pg: { defaultSchema: "public", tables: [], foreignKeys: [] } },
      consoles: { "local-all.sql": "pg" },
      consoleSchemas: {},
      results: [old],
      activeResult: old.id,
      output: [],
      details: {},
      running: {},
      manualCommit: new Set(),
      pendingTx: new Set(),
      consoleModes: new Map(),
      consolePendingTx: new Set(),
      connected: new Set(["pg"]),
    });
    backend.setConsoleManualCommit.mockResolvedValue({ status: "ok", data: false });
    let calls = 0;
    const requests: number[] = [];
    backend.execute.mockImplementation((request: number, _id: unknown, statements: SqlStatement[], _skip: number) => {
      calls++;
      requests.push(request);
      if (calls === 1) return Promise.resolve(execResult(statements[0]!, chunk([["1", "Ann"]], true)));
      return new Promise((resolve) => {
        backend.cancel.mockImplementationOnce(() => {
          resolve({ status: "error", error: { kind: "cancelled", message: "Cancelled", data: null } });
        });
      });
    });
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = executeConsole("local-all.sql", "SELECT * FROM users", 0, 20);
      // Let the continuation start and wait on its own request id.
      await vi.waitFor(() => expect(requests).toHaveLength(2));
    });
    const runRequest = useDatabase.getState().running["local-all.sql"];
    const newTab = useDatabase.getState().results.find((tab) => tab.id !== old.id)!;
    const chunkRequest = requests[1]!;
    expect(chunkRequest).not.toBe(runRequest);
    expect(useDatabase.getState().results).toHaveLength(2);
    cancelResultLoad(newTab.id);
    expect(useDatabase.getState().results.find((tab) => tab.id === newTab.id)).toMatchObject({
      busy: false,
      page: 0,
      pageSize: ALL_ROWS,
      total: null,
    });
    expect(useDatabase.getState().results.find((tab) => tab.id === newTab.id)?.outcome.result).toMatchObject({
      rows: [["1", "Ann"]],
      hasMore: true,
    });
    expect(backend.cancel).toHaveBeenCalledWith(chunkRequest);
    expect(backend.cancel).not.toHaveBeenCalledWith(runRequest);
    expect(backend.releaseResult).toHaveBeenCalledWith(
      "pg",
      "SELECT * FROM users",
      "public",
      "local-all.sql",
      String(runRequest),
    );
    await act(async () => {
      await pending;
    });
    const tabs = useDatabase.getState().results;
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.outcome.result?.rows).toEqual([["1", "Ann"]]);
    expect(tabs[0]?.outcome.result?.hasMore).toBe(true);
    expect(tabs[0]).toMatchObject({ busy: false, total: null });
    expect(useDatabase.getState().output.map((line) => line.text)).not.toContain("Cancelled");
  });

  it("ignores a stopped console All continuation's late failure after finite paging and a retry", async () => {
    backend.driver = "postgres";
    useDatabase.setState({
      maxRows: ALL_ROWS,
      sources: [{ id: "pg", name: "Local", driver: "postgres", readOnly: false }],
      completion: { pg: { defaultSchema: "public", tables: [], foreignKeys: [] } },
      consoles: { "retry-all.sql": "pg" },
      consoleSchemas: {},
      results: [],
      activeResult: null,
      output: [],
      details: {},
      running: {},
      manualCommit: new Set(),
      pendingTx: new Set(),
      consoleModes: new Map(),
      consolePendingTx: new Set(),
      connected: new Set(["pg"]),
    });
    backend.setConsoleManualCommit.mockResolvedValue({ status: "ok", data: false });
    let calls = 0;
    let settleOld!: (value: unknown) => void;
    let settleNew!: (value: unknown) => void;
    const requests: number[] = [];
    backend.execute.mockImplementation(
      (request: number, _id: unknown, statements: SqlStatement[], _skip: number, maxRows: number) => {
        calls++;
        requests.push(request);
        if (maxRows === 500) return Promise.resolve(execResult(statements[0]!, chunk([["9", "New"]], false)));
        if (calls === 1) return Promise.resolve(execResult(statements[0]!, chunk([["1", "Ann"]], true)));
        if (calls === 2)
          return new Promise((resolve) => {
            settleOld = resolve;
          });
        return new Promise((resolve) => {
          settleNew = resolve;
        });
      },
    );
    let execution!: Promise<unknown>;
    await act(async () => {
      execution = executeConsole("retry-all.sql", "SELECT * FROM users", 0, 20);
      await vi.waitFor(() => expect(requests).toHaveLength(2));
    });
    const tab = useDatabase.getState().results[0]!;
    cancelResultLoad(tab.id);
    expect(useDatabase.getState().results[0]).toMatchObject({ busy: false, page: 0, pageSize: ALL_ROWS, total: null });
    expect(useDatabase.getState().results[0]?.outcome.result).toMatchObject({ rows: [["1", "Ann"]], hasMore: true });

    await loadResultPage(tab.id, 0, 500);
    expect(useDatabase.getState().results[0]).toMatchObject({ busy: false, pageSize: 500 });
    expect(useDatabase.getState().results[0]?.outcome.result?.rows).toEqual([["9", "New"]]);

    const retry = loadResultPage(tab.id, 0, ALL_ROWS);
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    expect(useDatabase.getState().results[0]).toMatchObject({ busy: true, page: 0, pageSize: ALL_ROWS, total: null });
    settleOld({ status: "error", error: { kind: "invalid", message: "old failed", data: null } });
    await execution;
    expect(useDatabase.getState().results[0]).toMatchObject({ busy: true, page: 0, pageSize: ALL_ROWS, total: null });
    expect(useDatabase.getState().results[0]?.outcome.result?.rows).toEqual([["9", "New"]]);
    expect(useDatabase.getState().output.map((line) => line.text)).not.toContain("old failed");

    settleNew(execResult({ from: 0, to: 19, text: "SELECT * FROM users" }, chunk([["7", "Retry"]], false)));
    await retry;
    expect(useDatabase.getState().results[0]).toMatchObject({ busy: false, page: 0, pageSize: ALL_ROWS, total: 1 });
    expect(useDatabase.getState().results[0]?.outcome.result).toMatchObject({ rows: [["7", "Retry"]], hasMore: false });
  });

  it("stops a console All continuation synchronously on Stop", async () => {
    backend.driver = "postgres";
    useDatabase.setState({
      maxRows: ALL_ROWS,
      sources: [{ id: "pg", name: "Local", driver: "postgres", readOnly: false }],
      completion: { pg: { defaultSchema: "public", tables: [], foreignKeys: [] } },
      consoles: { "stop-all.sql": "pg" },
      consoleSchemas: {},
      results: [],
      activeResult: null,
      output: [],
      details: {},
      running: {},
      manualCommit: new Set(),
      pendingTx: new Set(),
      consoleModes: new Map(),
      consolePendingTx: new Set(),
      connected: new Set(["pg"]),
    });
    backend.setConsoleManualCommit.mockResolvedValue({ status: "ok", data: false });
    let calls = 0;
    let settle!: (value: unknown) => void;
    const requests: number[] = [];
    backend.execute.mockImplementation((request: number, _id: unknown, statements: SqlStatement[]) => {
      calls++;
      requests.push(request);
      if (calls === 1) return Promise.resolve(execResult(statements[0]!, chunk([["1", "Ann"]], true)));
      return new Promise((resolve) => {
        settle = resolve;
      });
    });
    let execution!: Promise<unknown>;
    await act(async () => {
      execution = executeConsole("stop-all.sql", "SELECT * FROM users", 0, 20);
      await vi.waitFor(() => expect(requests).toHaveLength(2));
    });
    cancelConsole("stop-all.sql");
    expect(useDatabase.getState().results[0]).toMatchObject({ busy: false, pageSize: ALL_ROWS, total: null });
    expect(useDatabase.getState().results[0]?.outcome.result).toMatchObject({ rows: [["1", "Ann"]], hasMore: true });
    expect(backend.releaseResult).toHaveBeenCalledWith(
      "pg",
      "SELECT * FROM users",
      "public",
      "stop-all.sql",
      String(useDatabase.getState().running["stop-all.sql"]),
    );
    settle({ status: "error", error: { kind: "cancelled", message: "Cancelled", data: null } });
    await execution;
    expect(useDatabase.getState().results[0]).toMatchObject({ busy: false, pageSize: ALL_ROWS, total: null });
    expect(useDatabase.getState().results[0]?.outcome.result).toMatchObject({ rows: [["1", "Ann"]], hasMore: true });
  });

  it("loads console All results progressively and keeps mutating results out of All mode", async () => {
    const runIn = (path: string, text: string) => executeConsole(path, text, 0, text.length);
    useDatabase.setState({
      maxRows: ALL_ROWS,
      sources: [{ id: "pg", name: "Local", driver: "postgres", readOnly: false }],
      completion: { pg: { defaultSchema: "public", tables: [], foreignKeys: [] } },
      consoles: { "a.sql": "pg" },
      consoleSchemas: {},
      results: [],
      activeResult: null,
      output: [],
      details: {},
      running: {},
      manualCommit: new Set(),
      pendingTx: new Set(),
      consoleModes: new Map(),
      consolePendingTx: new Set(),
      connected: new Set(["pg"]),
    });
    backend.statements.mockImplementation((_id: unknown, text: string) =>
      Promise.resolve({ status: "ok", data: [{ from: 0, to: text.length, text }] }),
    );
    backend.setConsoleManualCommit.mockResolvedValue({ status: "ok", data: false });
    backend.execute.mockImplementation(
      (
        _r: unknown,
        _id: unknown,
        statements: SqlStatement[],
        skip: number,
        maxRows: number,
        _schema: unknown,
        _cell: unknown,
        _console: unknown,
        _manual: unknown,
        cursorLoad: string | null,
      ) => {
        expect(maxRows).toBe(ALL_ROWS_CHUNK);
        expect(typeof cursorLoad).toBe("string");
        if (skip === 0)
          return Promise.resolve(
            execResult(statements[0]!, chunk([["1", "Ann"]], true, [{ row: 0, column: 1, length: 8, hash: 1 }])),
          );
        return Promise.resolve(
          execResult(statements[0]!, chunk([["2", "Bob"]], false, [{ row: 0, column: 1, length: 8, hash: 2 }])),
        );
      },
    );
    await runIn("a.sql", "SELECT * FROM users");
    let tab = useDatabase.getState().results[0]!;
    expect(tab.pageSize).toBe(ALL_ROWS);
    expect(tab.outcome.result!.rows).toEqual([
      ["1", "Ann"],
      ["2", "Bob"],
    ]);
    expect(tab).toMatchObject({ busy: false, total: 2 });
    expect(tab.outcome.result!.truncated?.map((c) => c.row)).toEqual([0, 1]);

    backend.execute.mockClear();
    backend.execute.mockImplementation((_r: unknown, _id: unknown, statements: SqlStatement[]) =>
      Promise.resolve(execResult(statements[0]!, chunk([["1", "Ann"]], true))),
    );
    await runIn("a.sql", "INSERT INTO users VALUES (1) RETURNING id");
    expect(backend.execute).toHaveBeenCalledTimes(1);
    tab = useDatabase.getState().results[0]!;
    expect(tab.pageSize).toBe(ALL_ROWS_CHUNK);
    expect(tab.pageSize).not.toBe(ALL_ROWS);
    expect(tab.outcome.result!.hasMore).toBe(true);
    expect(tab.busy).toBeFalsy();
  });

  it("cancels and releases a result's All load when its tab is closed before the first chunk", async () => {
    backend.driver = "postgres";
    const tab = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    let settle!: (value: unknown) => void;
    let request!: number;
    let statement!: SqlStatement;
    let load = "";
    backend.execute.mockImplementation(
      (
        r: number,
        _id: unknown,
        statements: SqlStatement[],
        _skip: number,
        _max: number,
        _schema: unknown,
        _cell: unknown,
        _console: unknown,
        _manual: unknown,
        cursorLoad: string | null,
      ) => {
        request = r;
        statement = statements[0]!;
        load = cursorLoad!;
        return new Promise((resolve) => {
          settle = resolve;
        });
      },
    );
    const pending = loadResultPage(tab.id, 0, ALL_ROWS);
    await vi.waitFor(() => expect(load).toBeTruthy());
    expect(useDatabase.getState().results[0]).toMatchObject({ busy: true, page: 0, pageSize: ALL_ROWS, total: null });
    closeResult(tab.id);
    expect(useDatabase.getState().results).toEqual([]);
    expect(backend.cancel).toHaveBeenCalledWith(request);
    expect(backend.releaseResult).toHaveBeenCalledWith("pg", "SELECT * FROM users", "public", "console.sql", load);
    settle(execResult(statement, chunk([["9", "Stale"]], false)));
    await pending;
    expect(useDatabase.getState().results).toEqual([]);
    expect(useDatabase.getState().output.map((line) => line.text)).not.toContain("Stale");
  });

  it("cancels and releases a result's All load when its tab is closed between chunks", async () => {
    backend.driver = "postgres";
    const tab = show("SELECT * FROM users", [{ name: "id" }, { name: "name" }], [["1", "Ann"]]);
    const requests: number[] = [];
    let load = "";
    let secondStatement!: SqlStatement;
    let settleSecond!: (value: unknown) => void;
    backend.execute.mockImplementation(
      (
        r: number,
        _id: unknown,
        statements: SqlStatement[],
        skip: number,
        _max: number,
        _schema: unknown,
        _cell: unknown,
        _console: unknown,
        _manual: unknown,
        cursorLoad: string | null,
      ) => {
        requests.push(r);
        load = cursorLoad!;
        if (skip === 0) return Promise.resolve(execResult(statements[0]!, chunk([["1", "Ann"]], true)));
        secondStatement = statements[0]!;
        return new Promise((resolve) => {
          settleSecond = resolve;
        });
      },
    );
    const pending = loadResultPage(tab.id, 0, ALL_ROWS);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    closeResult(tab.id);
    expect(useDatabase.getState().results).toEqual([]);
    expect(backend.cancel).toHaveBeenCalledWith(requests[1]);
    expect(backend.cancel).not.toHaveBeenCalledWith(requests[0]);
    expect(backend.releaseResult).toHaveBeenCalledWith("pg", "SELECT * FROM users", "public", "console.sql", load);
    settleSecond(execResult(secondStatement, chunk([["2", "Stale"]], false)));
    await pending;
    expect(useDatabase.getState().results).toEqual([]);
    expect(useDatabase.getState().output.map((line) => line.text)).not.toContain("Stale");
  });

  it("cancels and releases a result's All load when a new console run replaces its tab", async () => {
    backend.driver = "postgres";
    const old = {
      ...show("SELECT * FROM old", [{ name: "id" }, { name: "name" }], [["1", "Old"]]),
      id: 1000000,
      path: "replace-all.sql",
    };
    useDatabase.setState({
      maxRows: 500,
      sources: [{ id: "pg", name: "Local", driver: "postgres", readOnly: false }],
      completion: { pg: { defaultSchema: "public", tables: [], foreignKeys: [] } },
      consoles: { "replace-all.sql": "pg" },
      consoleSchemas: {},
      results: [old],
      inline: [],
      activeResult: old.id,
      output: [],
      details: {},
      running: {},
      executions: {},
      manualCommit: new Set(),
      pendingTx: new Set(),
      consoleModes: new Map(),
      consolePendingTx: new Set(),
      connected: new Set(["pg"]),
    });
    backend.statements.mockImplementation((_id: unknown, text: string) =>
      Promise.resolve({ status: "ok", data: [{ from: 0, to: text.length, text }] }),
    );
    backend.setConsoleManualCommit.mockResolvedValue({ status: "ok", data: false });
    let settleOld!: (value: unknown) => void;
    let oldRequest!: number;
    let oldStatement!: SqlStatement;
    let oldLoad = "";
    backend.execute.mockImplementation(
      (
        request: number,
        _id: unknown,
        statements: SqlStatement[],
        _skip: number,
        _max: number,
        _schema: unknown,
        _cell: unknown,
        _console: unknown,
        _manual: unknown,
        cursorLoad: string | null,
      ) => {
        if (cursorLoad) {
          oldRequest = request;
          oldStatement = statements[0]!;
          oldLoad = cursorLoad;
          return new Promise((resolve) => {
            settleOld = resolve;
          });
        }
        return Promise.resolve(execResult(statements[0]!, chunk([["2", "New"]], false)));
      },
    );
    const pending = loadResultPage(old.id, 0, ALL_ROWS);
    await vi.waitFor(() => expect(oldLoad).toBeTruthy());
    await executeConsole("replace-all.sql", "SELECT * FROM new", 0, 17);
    const results = useDatabase.getState().results;
    expect(results).toHaveLength(1);
    expect(results[0]?.id).not.toBe(old.id);
    expect(results[0]?.outcome.result?.rows).toEqual([["2", "New"]]);
    expect(backend.cancel).toHaveBeenCalledWith(oldRequest);
    expect(backend.releaseResult).toHaveBeenCalledWith("pg", "SELECT * FROM old", "public", "replace-all.sql", oldLoad);
    settleOld(execResult(oldStatement, chunk([["9", "Stale"]], false)));
    await pending;
    const after = useDatabase.getState().results;
    expect(after).toHaveLength(1);
    expect(after[0]?.outcome.result?.rows).toEqual([["2", "New"]]);
    expect(useDatabase.getState().output.map((line) => line.text)).not.toContain("Stale");
  });
});
