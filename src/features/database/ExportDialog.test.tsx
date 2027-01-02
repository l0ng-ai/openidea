import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setMachineRoute } from "@/platform/tauriCore";
import { writeClipboardText } from "@/platform/clipboard";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { ExportDialog } from "./ExportDialog";
import { cellPreview } from "./cellPreview";
import type { ExportData } from "./export";
import { closeDialog } from "./store";

const notify = vi.hoisted(() => vi.fn());
vi.mock("@/platform/clipboard", () => ({ writeClipboardText: vi.fn(async () => {}) }));
vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  closeDialog: vi.fn(),
}));
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify }),
}));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/home/test" }));

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it("starts the next export in the folder of the last one (#11490)", async () => {
  const dbExportFile = vi.spyOn(commands, "dbExportFile").mockResolvedValue({ status: "ok", data: null });
  const data: ExportData = {
    columns: [{ name: "n", type: "text" }],
    rows: [["a"]],
    table: "items",
    driver: "postgres",
  };
  const first = render(<ExportDialog data={data} source="items" />);
  await waitFor(() => expect(screen.getByLabelText("Output file")).toHaveValue("/home/test/items.csv"));
  fireEvent.change(screen.getByLabelText("Output file"), { target: { value: "/data/exports/items.csv" } });
  fireEvent.click(screen.getByRole("button", { name: "Export to File" }));
  await waitFor(() => expect(dbExportFile).toHaveBeenCalledWith("/data/exports/items.csv", expect.any(String)));
  first.unmount();

  render(<ExportDialog data={{ ...data, table: "orders" }} source="orders" initialFormat="json" />);
  // The home folder lookup must not replace the remembered folder once it resolves.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(screen.getByLabelText("Output file")).toHaveValue("/data/exports/orders.json");
});

it("creates the export on the paired host without the desktop file writer", async () => {
  const create = vi.spyOn(commands, "fsCreateFileBytes").mockResolvedValue({ status: "ok", data: null });
  const desktop = vi.spyOn(commands, "dbExportFile");
  setMachineRoute(() => null);
  try {
    render(
      <ExportDialog
        data={{ columns: [{ name: "n", type: "text" }], rows: [["phone"]], table: "items", driver: "postgres" }}
        source="items"
      />,
    );
    fireEvent.change(screen.getByLabelText("Output file"), { target: { value: "/project/items.csv" } });
    fireEvent.click(screen.getByRole("button", { name: "Export to File" }));
    await waitFor(() => expect(create).toHaveBeenCalledWith("/project/items.csv", expect.any(String)));
    expect(atob(create.mock.calls[0]![1])).toContain("phone");
    expect(desktop).not.toHaveBeenCalled();
  } finally {
    setMachineRoute(null);
  }
});

it("exports an Excel workbook to a file, with the sheet as preview", async () => {
  const replace = vi.spyOn(commands, "fsReplaceFileBytes").mockResolvedValue({ status: "ok", data: null });
  const text = vi.spyOn(commands, "dbExportFile");
  const rows = Array.from({ length: 101 }, (_, i) => [String(i), i ? "x" : null]);
  render(
    <ExportDialog
      data={{
        columns: [
          { name: "id", type: "bigint" },
          { name: "note", type: "text" },
        ],
        rows,
        table: "items",
        driver: "postgres",
      }}
      source="items"
    />,
  );
  await waitFor(() => expect(screen.getByLabelText("Output file")).toHaveValue("/home/test/items.csv"));
  fireEvent.click(screen.getByRole("button", { name: "Extractor" }));
  fireEvent.click(screen.getByRole("option", { name: "Excel" }));

  expect(screen.getByLabelText("Output file")).toHaveValue("/home/test/items.xlsx");
  const preview = within(screen.getByRole("table", { name: "Export preview" }));
  expect(preview.getAllByRole("row")).toHaveLength(102);
  expect(preview.getByRole("columnheader", { name: "B" })).toBeInTheDocument();
  expect(preview.getByRole("cell", { name: "note" })).toBeInTheDocument();
  expect(screen.getByText("1 more rows")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Copy to Clipboard" })).toBeDisabled();

  fireEvent.click(screen.getByRole("button", { name: "Export to File" }));
  await waitFor(() => expect(replace).toHaveBeenCalledWith("/home/test/items.xlsx", expect.any(String)));
  expect(atob(replace.mock.calls[0]![1]).startsWith("PK")).toBe(true);
  expect(text).not.toHaveBeenCalled();
});

it("starts Pipe-separated without the header that CSV starts with", async () => {
  vi.mocked(writeClipboardText).mockClear();
  const data: ExportData = {
    columns: [{ name: "n", type: "text" }],
    rows: [["a"]],
    table: "items",
    driver: "postgres",
  };
  render(<ExportDialog data={data} source="items" />);
  await waitFor(() => expect(screen.getByLabelText("Output file")).toHaveValue("/home/test/items.csv"));
  const header = screen.getByRole("checkbox", { name: "Add column header" });
  expect(header).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "Extractor" }));
  fireEvent.click(screen.getByRole("option", { name: "Pipe-separated" }));
  expect(screen.getByLabelText("Output file")).toHaveValue("/home/test/items.txt");
  expect(header).not.toBeChecked();
  expect(screen.getByLabelText("Export preview").textContent).toBe("a\n");
  fireEvent.click(header);
  fireEvent.click(screen.getByRole("button", { name: "Copy to Clipboard" }));
  await waitFor(() => expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith("n\na\n"));
});

it("offers Pretty transposed, without the header options it does not have", async () => {
  vi.mocked(writeClipboardText).mockClear();
  const data: ExportData = {
    columns: [{ name: "n", type: "text" }],
    rows: [["a"], ["b"]],
    table: "items",
    driver: "postgres",
  };
  render(<ExportDialog data={data} source="items" initialFormat="pretty" />);
  await waitFor(() => expect(screen.getByLabelText("Output file")).toHaveValue("/home/test/items.txt"));
  expect(screen.getByRole("checkbox", { name: "Add column header" })).toBeDisabled();
  expect(screen.getByRole("checkbox", { name: "Add row header" })).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox", { name: "Transpose" }));
  expect(screen.getByLabelText("Export preview").textContent).toBe("+-+---+\n|n|a|b|\n+-+---+\n");
  fireEvent.click(screen.getByRole("button", { name: "Copy to Clipboard" }));
  await waitFor(() => expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith("+-+---+\n|n|a|b|\n+-+---+\n"));
});

it.each(["SQL Inserts", "SQL-Insert-Multirow"])(
  "%s of two columns with one name shows why, and copies and writes nothing",
  async (label) => {
    const reason =
      "More than one column is named 'name', and an INSERT sets a column only once. Rename them in the query with AS.";
    const dbExportFile = vi.spyOn(commands, "dbExportFile").mockResolvedValue({ status: "ok", data: null });
    vi.mocked(writeClipboardText).mockClear();
    vi.mocked(closeDialog).mockClear();
    notify.mockClear();
    const data: ExportData = {
      columns: [
        { name: "name", type: "text" },
        { name: "name", type: "text" },
      ],
      rows: [["one", "two"]],
      table: "t",
      driver: "sqlite",
    };
    render(<ExportDialog data={data} source="t" />);
    await waitFor(() => expect(screen.getByLabelText("Output file")).toHaveValue("/home/test/t.csv"));
    fireEvent.click(screen.getByRole("button", { name: "Extractor" }));
    fireEvent.click(screen.getByRole("option", { name: label }));
    expect(screen.getByLabelText("Export preview").textContent).toBe(reason);

    fireEvent.click(screen.getByRole("button", { name: "Copy to Clipboard" }));
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Export to File" }));
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
    expect(notify.mock.calls).toEqual([
      [{ level: "error", title: "Cannot export data", body: reason }],
      [{ level: "error", title: "Cannot export data", body: reason }],
    ]);
    expect(writeClipboardText).not.toHaveBeenCalled();
    expect(dbExportFile).not.toHaveBeenCalled();
    expect(closeDialog).not.toHaveBeenCalled();
  },
);

it("offers the two column switches for an INSERT and writes what they leave", async () => {
  const settingsSet = vi
    .spyOn(commands, "settingsSet")
    .mockResolvedValue({ status: "ok", data: { database: { skipComputedColumns: false } } as never });
  const data: ExportData = {
    columns: [
      { name: "id", type: "integer", primaryKey: true, generation: "generated" },
      { name: "total", type: "integer", generation: "computed" },
    ],
    rows: [["1", "5"]],
    table: "orders",
    driver: "postgres",
  };
  render(<ExportDialog data={data} source="public.orders" initialFormat="sql" />);
  const computed = screen.getByRole("checkbox", { name: "Skip Computed Columns" });
  const generated = screen.getByRole("checkbox", { name: "Skip Generated Columns" });
  const preview = () => screen.getByLabelText("Export preview").textContent;
  expect(computed).toBeChecked();
  expect(generated).not.toBeChecked();
  expect(preview()).toBe("INSERT INTO orders (id) VALUES (1);");

  fireEvent.click(computed);
  await waitFor(() => expect(preview()).toBe("INSERT INTO orders (id, total) VALUES (1, 5);"));
  expect(computed).not.toBeChecked();
  expect(settingsSet).toHaveBeenCalledWith("global", "database.skipComputedColumns", "false");

  // A WHERE names every column it needs, so the switches do not apply.
  fireEvent.click(screen.getByRole("button", { name: "Extractor" }));
  fireEvent.click(screen.getByRole("option", { name: "Where Clause" }));
  expect(computed).toBeDisabled();
  expect(generated).toBeDisabled();
  useProject.setState({ settings: null });
});

describe("large value export", () => {
  it("bounds preview values while exporting every row in full", async () => {
    const full = JSON.stringify({ text: "\u4e2d text ".repeat(200_000), tail: "complete" });
    const dbExportFile = vi.spyOn(commands, "dbExportFile").mockResolvedValue({ status: "ok", data: null });
    const rows = [[full], ["short"], [null]];
    render(
      <ExportDialog
        data={{ columns: [{ name: "payload", type: "jsonb" }], rows, table: "big", driver: "postgres" }}
        source="public.big"
        initialFormat="json"
      />,
    );
    const preview = screen.getByLabelText("Export preview");
    expect(JSON.parse(preview.textContent!)).toEqual([
      { payload: cellPreview(full) },
      { payload: "short" },
      { payload: null },
    ]);
    await waitFor(() => expect(screen.getByLabelText("Output file")).toHaveValue("/home/test/big.json"));
    fireEvent.click(screen.getByRole("button", { name: "Export to File" }));
    await waitFor(() => expect(dbExportFile).toHaveBeenCalled());
    const [path, contents] = dbExportFile.mock.calls[0]!;
    expect(path).toBe("/home/test/big.json");
    expect(JSON.parse(contents)).toEqual(rows.map(([payload]) => ({ payload })));
    dbExportFile.mockRestore();
  });
});

describe("exact numeric export", () => {
  it.each(["Copy to Clipboard", "Export to File"])("keeps preview and %s values exact", async (action) => {
    const dbExportFile = vi.spyOn(commands, "dbExportFile").mockResolvedValue({ status: "ok", data: null });
    vi.mocked(writeClipboardText).mockClear();
    const expected =
      '[\n  {\n    "id": 9223372036854775807,\n    "amount": 1.0000000000000000002,\n    "note": "9007199254740993",\n    "empty": null\n  }\n]';
    render(
      <ExportDialog
        data={{
          columns: [
            { name: "id", type: "BIGINT" },
            { name: "amount", type: "NUMERIC(38,19)" },
            { name: "note", type: "TEXT" },
            { name: "empty", type: "TEXT" },
          ],
          rows: [["9223372036854775807", "1.0000000000000000002", "9007199254740993", null]],
          table: "numbers",
          driver: "postgres",
        }}
        source="public.numbers"
        initialFormat="json"
      />,
    );
    expect(screen.getByLabelText("Export preview").textContent).toBe(expected);
    await waitFor(() => expect(screen.getByLabelText("Output file")).toHaveValue("/home/test/numbers.json"));
    fireEvent.click(screen.getByRole("button", { name: action }));
    if (action === "Copy to Clipboard") {
      await waitFor(() => expect(writeClipboardText).toHaveBeenCalledWith(expected));
    } else {
      await waitFor(() => expect(dbExportFile).toHaveBeenCalledWith("/home/test/numbers.json", expected));
    }
  });
});

it.each(["Copy to Clipboard", "Export to File"])(
  "%s includes numeric rows beyond the preview limit",
  async (action) => {
    const dbExportFile = vi.spyOn(commands, "dbExportFile").mockResolvedValue({ status: "ok", data: null });
    vi.mocked(writeClipboardText).mockClear();
    const rows = Array.from({ length: 101 }, (_, i) => [(9223372036854775807n - BigInt(i)).toString()]);
    render(
      <ExportDialog
        data={{ columns: [{ name: "id", type: "BIGINT" }], rows, table: "numbers", driver: "postgres" }}
        source="public.numbers"
        initialFormat="json"
      />,
    );
    const preview = screen.getByLabelText("Export preview").textContent!;
    expect(preview).toContain('"id": 9223372036854775807');
    expect(preview).not.toContain(rows[100]![0]!);
    expect(preview).toContain("… 1 more rows");
    await waitFor(() => expect(screen.getByLabelText("Output file")).toHaveValue("/home/test/numbers.json"));
    fireEvent.click(screen.getByRole("button", { name: action }));
    let text: string;
    if (action === "Copy to Clipboard") {
      await waitFor(() => expect(writeClipboardText).toHaveBeenCalled());
      text = vi.mocked(writeClipboardText).mock.calls[0]![0];
    } else {
      await waitFor(() => expect(dbExportFile).toHaveBeenCalled());
      text = dbExportFile.mock.calls[0]![1];
    }
    expect(JSON.parse(text)).toHaveLength(101);
    expect(text).toContain(`"id": ${rows[100]![0]}`);
  },
);

/** The dialog with a format of the user's own chosen. */
function renderOwnFormat() {
  const csvFormats = [
    {
      id: "f1",
      name: "Orders",
      valueSeparator: ";",
      rowSeparator: "\n",
      nullText: "NULL",
      rowPrefix: "",
      rowSuffix: "",
      quote: '"' as const,
      quoteEscape: "doubled" as const,
      quoting: "always" as const,
      columnHeader: true,
      rowHeader: false,
    },
  ];
  useProject.setState({ settings: { database: { csvFormats } } });
  render(
    <ExportDialog
      data={{ columns: [{ name: "id", type: "integer" }], rows: [["1"], [null]], table: "orders", driver: "postgres" }}
      source="public.orders"
      initialFormat="own:f1"
    />,
  );
}

it("starts a format of the user's own with its two header switches, which can be changed for one export", () => {
  renderOwnFormat();
  const header = screen.getByRole("checkbox", { name: "Add column header" });
  const preview = () => screen.getByLabelText("Export preview").textContent;
  expect(screen.getByRole("button", { name: "Extractor" })).toHaveTextContent("Orders");
  expect(header).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "Add row header" })).not.toBeChecked();
  expect(preview()).toBe('"id"\n"1"\nNULL\n');

  fireEvent.click(header);
  expect(preview()).toBe('"1"\nNULL\n');
  fireEvent.click(screen.getByRole("checkbox", { name: "Transpose" }));
  expect(preview()).toBe('"1";NULL\n');
});

it("is back at CSV when the chosen format of the user's own is deleted", () => {
  renderOwnFormat();
  act(() => useProject.setState({ settings: { database: { csvFormats: [] } } }));
  expect(screen.getByRole("button", { name: "Extractor" })).toHaveTextContent("CSV");
  expect(screen.getByLabelText("Export preview").textContent).toBe('id\r\n1\r\n""');
});
