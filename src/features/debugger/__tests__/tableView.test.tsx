import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const ipc = vi.hoisted(() => ({ debugEvaluateIn: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, ...ipc } };
});

import type { DebugSessionId, Variable } from "@/platform/ipc";
import { adoptSession, useDebug } from "../state";
import { clampWindow, isTableType, parseTableResult, tableExpression } from "../tableView";
import { TableViewDialog } from "../ui/TableViewDialog";
import { VariablesView } from "../ui/VariablesView";
import { useOverlays } from "../ui/popoverStore";
import { hideContextMenu, useContextMenuStore } from "@/ui/Menu";

/** How debugpy shows the helper's JSON reply: Python's repr of a str. */
const pyRepr = (o: unknown) => `'${JSON.stringify(o).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
const reply = (o: unknown) =>
  Promise.resolve({
    status: "ok" as const,
    data: { name: "", value: pyRepr(o), typeName: "str", variablesReference: 0, evaluateName: null },
  });

const PAGE = {
  kind: "frame" as const,
  shape: [250, 2],
  rows: 250,
  columns: 2,
  dtypes: ["object", "float64"],
  headers: ["name", "score"],
  index: ["0", "1"],
  cells: [
    ['it\'s "x"', "1.5"],
    ["日本", "nan"],
  ],
};

function session(adapter = "debugpy") {
  useDebug.setState({ sessions: {}, active: null });
  adoptSession(7, { adapter });
  useDebug.setState((s) => ({
    sessions: { 7: { ...s.sessions[7]!, status: "paused", selectedFrame: 10 } },
    active: 7,
  }));
}

/** A `stopped` event as `state.ts` records it: the frame is unknown until the stack trace arrives. */
function stop(frame: number | null) {
  act(() =>
    useDebug.setState((s) => ({
      sessions: {
        7: { ...s.sessions[7]!, stops: s.sessions[7]!.stops + (frame == null ? 1 : 0), selectedFrame: frame },
      },
    })),
  );
}

beforeEach(() => session());
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  useDebug.setState({ sessions: {}, active: null });
  useOverlays.setState({ tableView: null });
});

describe("table view model", () => {
  it("knows the types debugpy reports for DataFrame, Series and ndarray", () => {
    expect(["DataFrame", "Series", "ndarray"].every(isTableType)).toBe(true);
    expect(isTableType("list")).toBe(false);
    expect(isTableType(null)).toBe(false);
  });

  it("reads the helper's reply through Python's string quoting", () => {
    expect(parseTableResult(pyRepr(PAGE))).toEqual({ page: PAGE });
    expect(parseTableResult(pyRepr({ error: "ndim", ndim: 3 }))).toEqual({ error: "ndim", ndim: 3 });
    expect(parseTableResult("NameError: name 'df' is not defined")).toEqual({
      error: "NameError: name 'df' is not defined",
    });
  });

  it("moves a window the object no longer reaches back to its last page", () => {
    const w = { row: 100, column: 30 };
    expect(clampWindow(w, { rows: 250, columns: 45 })).toBe(w);
    expect(clampWindow({ row: 200, column: 30 }, { rows: 50, columns: 45 })).toEqual({ row: 0, column: 30 });
    expect(clampWindow({ row: 200, column: 30 }, { rows: 150, columns: 12 })).toEqual({ row: 100, column: 0 });
    expect(clampWindow({ row: 100, column: 0 }, { rows: 0, columns: 0 })).toEqual({ row: 0, column: 0 });
  });

  it("passes the expression outside the helper's lambda, with the page window", () => {
    const e = tableExpression("frames['a']", { row: 100, column: 30 });
    expect(e).toMatch(
      /^\(lambda g, o: \(exec\(".*", g\), g\['f'\]\(o, 100, 100, 30, 30\)\)\[1\]\)\(\{\}, \(frames\['a'\]\)\)$/s,
    );
  });
});

const PYTHON = ["python3", "python"].find((p) => spawnSync(p, ["--version"]).status === 0);

// A stand-in for the part of polars the helper uses: no `iloc`, `ndim` or index, unlike pandas and numpy.
const POLARS = `
import sys, types
class Dtype:
    def __eq__(self, other): return type(self) is other
    def __str__(self): return type(self).__name__
class Date(Dtype): pass
class Datetime(Dtype): pass
class Duration(Dtype): pass
class Time(Dtype): pass
class Int64(Dtype): pass
class Enum(Dtype):
    def __str__(self): return 'Enum(' + 'x' * 5000 + ')'
class Panic(BaseException): pass
class Formatter:
    def __init__(self, values): self.values = values
    def get_fmt(self, i, limit):
        if self.values[i] == 'unprintable': raise Panic('out-of-range datetime')
        return 'null' if self.values[i] is None else 'polars ' + self.values[i]
class Series:
    def __init__(self, name, values, dtype): self.name, self.values, self.dtype = name, values, dtype
    shape = property(lambda self: (len(self.values),))
    def __len__(self): return len(self.values)
    def __getitem__(self, rows): return Series(self.name, self.values[rows], self.dtype)
    def to_list(self):
        if 'year 12921' in self.values: raise ValueError('year must be in 1..9999, not 12921')
        return self.values
    _s = property(lambda self: Formatter(self.values))
class DataFrame:
    def __init__(self, columns): self.columns = columns
    width = property(lambda self: len(self.columns))
    shape = property(lambda self: (len(self), self.width))
    def __len__(self): return len(self.columns[0]) if self.columns else 0
    def __getitem__(self, at): return DataFrame([c[at[0]] for c in self.columns[at[1]]])
    def get_columns(self): return self.columns
class LazyFrame: pass
pl = types.ModuleType('polars')
pl.Date, pl.Datetime, pl.Duration, pl.Time = Date, Datetime, Duration, Time
pl.DataFrame, pl.Series = DataFrame, Series
sys.modules['polars'] = pl
n = Series('n', [None, *range(1, 250)], Int64())
at = Series('at', ['noon'] * 249 + [None], Datetime())
df = DataFrame([n, at] + [Series('c%d' % i, [i] * 250, Int64()) for i in range(2, 45)])
`;

describe.skipIf(!PYTHON)("the helper on polars values", () => {
  const run = (expression: string, row = 0, column = 0, setup = POLARS) => {
    const code = `${setup}\nprint(repr(eval(sys.argv[1])))`;
    const args = ["-I", "-S", "-c", code, tableExpression(expression, { row, column })];
    const result = spawnSync(PYTHON!, args, { encoding: "utf8" });
    expect(result.stderr).toBe("");
    return parseTableResult(result.stdout.trim());
  };
  const pageOf = (r: ReturnType<typeof run>) => {
    if (!("page" in r)) throw new Error(r.error);
    return r.page;
  };

  it("reads a DataFrame by position, with row numbers for the index", () => {
    const first = pageOf(run("df"));
    expect(first).toMatchObject({ kind: "frame", shape: [250, 45], rows: 250, columns: 45 });
    expect(first.headers.slice(0, 3)).toEqual(["n", "at", "c2"]);
    expect(first.dtypes.slice(0, 3)).toEqual(["Int64", "Datetime", "Int64"]);
    expect(first.cells).toHaveLength(100);
    // polars formats its own datetimes; a missing value reads as polars prints it.
    expect(first.cells[0]!.slice(0, 3)).toEqual(["null", "polars noon", "2"]);

    const last = pageOf(run("df", 200, 30));
    expect([last.index[0], last.index.at(-1), last.index.length]).toEqual(["200", "249", 50]);
    expect(last.headers).toEqual(Array.from({ length: 15 }, (_, i) => `c${30 + i}`));
    expect(last.cells[0]).toHaveLength(15);
  });

  it("reads a Series", () => {
    const page = pageOf(run("at", 200));
    expect(page).toMatchObject({ kind: "series", shape: [250], columns: 1, dtypes: ["Datetime"], headers: ["at"] });
    expect(page.index[0]).toBe("200");
    expect([page.cells[0], page.cells.at(-1)]).toEqual([["polars noon"], ["null"]]);
  });

  it.each(["Date", "Datetime", "Duration", "Time"])("leaves the text of a %s to polars", (dtype) => {
    expect(pageOf(run(`Series('t', ['1ns', None], ${dtype}())`)).cells).toEqual([["polars 1ns"], ["null"]]);
  });

  it("keeps the page when Python can't hold a column's nested dates", () => {
    const nested = "Series('l', ['year 12921', None], Int64())";
    expect(pageOf(run(`DataFrame([Series('n', [1, 2], Int64()), ${nested}])`)).cells).toEqual([
      ["1", "polars year 12921"],
      ["2", "null"],
    ]);
  });

  it("reports a value polars itself can't format", () => {
    expect(run("Series('t', ['unprintable'], Datetime())")).toEqual({ error: "Panic: out-of-range datetime" });
  });

  it("cuts a dtype that spells out its categories", () => {
    expect(pageOf(run("DataFrame([Series('e', ['a'], Enum())])")).dtypes[0]).toHaveLength(200);
  });

  it("answers an empty page for a window past the end, so the viewer can move back", () => {
    expect(pageOf(run("df", 300, 60))).toMatchObject({ rows: 250, columns: 45, index: [], cells: [] });
    expect(pageOf(run("DataFrame([])"))).toMatchObject({ shape: [0, 0], headers: [], index: [], cells: [] });
  });

  it("refuses other values, with polars loaded, absent or shadowed by a project module", () => {
    expect(run("LazyFrame()")).toEqual({ error: "type" });
    expect(run("[1]")).toEqual({ error: "type" });
    expect(run("[1]", 0, 0, "import sys")).toEqual({ error: "type" });
    expect(run("[1]", 0, 0, "import sys, types; sys.modules['polars'] = types.ModuleType('polars')")).toEqual({
      error: "type",
    });
  });
});

describe("View as Table", () => {
  it("shows a page with headers, dtypes and index, and fetches the next rows on demand", async () => {
    ipc.debugEvaluateIn.mockImplementation(() => reply(PAGE));
    render(<TableViewDialog expression="df" session={7 as DebugSessionId} onClose={() => {}} />);
    const table = await screen.findByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).toEqual(["", "nameobject", "scorefloat64"]);
    expect(within(table).getAllByRole("row")[1]!.textContent).toBe('0it\'s "x"1.5');
    expect(screen.getByText("Shape (250, 2)")).toBeInTheDocument();
    expect(screen.getByText("Rows 1–100 of 250")).toBeInTheDocument();
    expect(ipc.debugEvaluateIn).toHaveBeenCalledWith(7, 10, tableExpression("df", { row: 0, column: 0 }), "clipboard");

    fireEvent.click(screen.getByRole("button", { name: "Next Rows" }));
    await waitFor(() =>
      expect(ipc.debugEvaluateIn).toHaveBeenLastCalledWith(
        7,
        10,
        tableExpression("df", { row: 100, column: 0 }),
        "clipboard",
      ),
    );
    expect(await screen.findByText("Rows 101–200 of 250")).toBeInTheDocument();
  });

  it("asks for a 2-D slice of an array with more dimensions", async () => {
    ipc.debugEvaluateIn.mockImplementation(() => reply({ error: "ndim", ndim: 3 }));
    render(<TableViewDialog expression="a" session={7 as DebugSessionId} onClose={() => {}} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("A 3-dimensional array can't be shown as a table");
  });

  it("shows the exception of an expression that fails in the frame", async () => {
    // With the `clipboard` context debugpy answers with the exception's repr as the value.
    ipc.debugEvaluateIn.mockImplementation(() =>
      Promise.resolve({
        status: "ok" as const,
        data: {
          name: "",
          value: `NameError("name 'df' is not defined")`,
          typeName: "NameError",
          variablesReference: 3,
          evaluateName: null,
        },
      }),
    );
    render(<TableViewDialog expression="df" session={7 as DebugSessionId} onClose={() => {}} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(`NameError("name 'df' is not defined")`);
  });

  it("goes back to the last page when a step leaves the object shorter than the page shown", async () => {
    let rows = 250;
    ipc.debugEvaluateIn.mockImplementation(() => reply({ ...PAGE, rows, shape: [rows, 2] }));
    render(<TableViewDialog expression="df" session={7 as DebugSessionId} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Next Rows" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next Rows" }));
    expect(await screen.findByText("Rows 201–250 of 250")).toBeInTheDocument();

    rows = 50;
    stop(null);
    stop(10);
    await waitFor(() =>
      expect(ipc.debugEvaluateIn).toHaveBeenLastCalledWith(
        7,
        10,
        tableExpression("df", { row: 0, column: 0 }),
        "clipboard",
      ),
    );
    expect(await screen.findByText("Shape (50, 2)")).toBeInTheDocument();
    expect(screen.getAllByRole("row")).toHaveLength(3);
  });

  it("waits for the stopped frame, and doesn't show the previous stop's page meanwhile", async () => {
    ipc.debugEvaluateIn.mockImplementation(() => reply(PAGE));
    render(<TableViewDialog expression="df" session={7 as DebugSessionId} onClose={() => {}} />);
    await screen.findByRole("table");
    ipc.debugEvaluateIn.mockClear();
    let answer: (v: unknown) => void = () => {};
    ipc.debugEvaluateIn.mockImplementation(() => new Promise((r) => (answer = r)));

    stop(null);
    expect(ipc.debugEvaluateIn).not.toHaveBeenCalled();
    expect(screen.queryByRole("table")).toBeNull();
    stop(12);
    expect(ipc.debugEvaluateIn).toHaveBeenCalledExactlyOnceWith(
      7,
      12,
      tableExpression("df", { row: 0, column: 0 }),
      "clipboard",
    );
    expect(screen.queryByRole("table")).toBeNull();
    await act(async () => answer(await reply(PAGE)));
    expect(screen.getByRole("table")).toBeInTheDocument();
  });

  it("puts a DataFrame's dtypes on its columns even when the page has one column", async () => {
    ipc.debugEvaluateIn.mockImplementation(() =>
      reply({ ...PAGE, shape: [250, 31], columns: 31, dtypes: ["float64"], headers: ["z"], cells: [["1.0"], ["2.0"]] }),
    );
    render(<TableViewDialog expression="df" session={7 as DebugSessionId} onClose={() => {}} />);
    const table = await screen.findByRole("table");
    expect(within(table).getAllByRole("columnheader")[1]).toHaveTextContent("zfloat64");
    expect(screen.getByText("Shape (250, 31)")).toBeInTheDocument();
  });

  const frame: Variable = {
    name: "df",
    value: "   a\n0  1",
    typeName: "DataFrame",
    variablesReference: 5,
    evaluateName: "df",
  };
  const menuFor = (v: Variable) => {
    render(
      <VariablesView roots={[{ key: "df", kind: "var", variable: v, container: 1 }]} session={7 as DebugSessionId} />,
    );
    fireEvent.contextMenu(screen.getByRole("treeitem"));
    const labels = (useContextMenuStore.getState().menu?.items ?? []).map((i) => ("label" in i ? i.label : "|"));
    hideContextMenu();
    cleanup();
    return labels;
  };

  it("is offered for a DataFrame in a Python session, and opens outside the Variables view", () => {
    render(
      <VariablesView
        roots={[{ key: "df", kind: "var", variable: frame, container: 1 }]}
        session={7 as DebugSessionId}
      />,
    );
    fireEvent.contextMenu(screen.getByRole("treeitem"));
    const item = useContextMenuStore.getState().menu?.items.find((i) => "label" in i && i.label === "View as Table");
    act(() => hideContextMenu());
    expect(item && "run" in item).toBe(true);
    if (item && "run" in item) item.run?.();
    // The Variables view unmounts while the program runs; the viewer stays open across steps.
    expect(useOverlays.getState().tableView).toEqual({ expression: "df", session: 7 });
  });

  it("is not offered for other values or other debuggers", () => {
    expect(menuFor({ ...frame, typeName: "list" })).not.toContain("View as Table");
    session("lldb");
    expect(menuFor(frame)).not.toContain("View as Table");
  });
});
