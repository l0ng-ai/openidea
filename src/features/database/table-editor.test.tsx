import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { DbDriver, DbTablePage } from "@/platform/ipc";
import { MessagesHost } from "@/workbench/messages";
import { executeAction, getAction, isActionEnabled, registerAction } from "@/platform/actions";
import { activate } from "./index";
import { useTabs } from "@/editor/core/controller";
import { initialTabsState, openTab, setActivePane, splitPane } from "@/editor/core/model/tabs";
import { installKeyboardDispatcher, shortcutLabel, useKeymap } from "@/platform/keymap";
import { activeCellGrid, installCellActions } from "./cellActions";
import { clearContext, getContext, setContext, type ContextKeys } from "@/platform/context";
import { ContextMenuHost, useContextMenuStore } from "@/ui";
import { TableEditor, _resetTableViewStates } from "./TableEditor";
import { activeTableEditor, installTableEditorFocus, type TableCommand } from "./tableEditorFocus";
import { tableInput } from "./tableInput";
import { recordHistory } from "./filterHistory";
import {
  EditorShownProvider,
  EditorTabIdProvider,
  notifications,
  provideEditorService,
  provideNotificationService,
  type EditorService,
} from "@/workbench/contributions";
import { clearNotifications, notificationServiceImpl, useNotifications } from "@/workbench/notificationStore";
import { exportData } from "./export";
import { ALL_ROWS_CHUNK } from "./resultView";
import { useDatabase } from "./store";

const backend = vi.hoisted(() => ({
  driver: "clickhouse" as DbDriver,
  page: vi.fn(),
  catalogPage: vi.fn(),
  releaseCursor: vi.fn(),
  cancel: vi.fn(),
  applyEdits: vi.fn(),
  editStatements: vi.fn(),
  openDdl: vi.fn(),
  completion: {} as Record<string, unknown>,
  loadSources: vi.fn(async () => {}),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      cancelRequest: backend.cancel,
      dbReleaseCursor: backend.releaseCursor,
      dbConsolesDir: async () => ({ status: "ok", data: "/data/consoles/db" }),
      dbTablePage: backend.page,
      dbCatalogTablePage: backend.catalogPage,
      dbApplyEdits: backend.applyEdits,
      dbEditStatements: backend.editStatements,
    },
  };
});

vi.mock("./store", async (original) => {
  const actual = await original<typeof import("./store")>();
  return {
    ...actual,
    sourceById: () => ({ driver: backend.driver, readOnly: false }),
    withConnection: (_id: string, run: () => unknown) => run(),
    openDialog: vi.fn(),
    openDdl: backend.openDdl,
    prefetchDdl: vi.fn(),
    loadCompletion: vi.fn(),
    loadSources: backend.loadSources,
    useDatabase: Object.assign((select: never) => actual.useDatabase(select), actual.useDatabase, {
      getState: () => ({ ...actual.useDatabase.getState(), completion: backend.completion }),
    }),
  };
});

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 24,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 24, key: index })),
    scrollToIndex: () => {},
    measure: () => {},
  }),
}));

const page: DbTablePage = {
  result: {
    statement: "select * from users",
    columns: [
      { name: "id", typeName: "UInt64" },
      { name: "name", typeName: "String" },
    ],
    rows: [["1", "Ann"]],
    affected: null,
    hasMore: false,
    elapsedMs: 1,
    executionMs: 1,
    truncated: [],
  },
  details: {
    columns: [
      { name: "id", dataType: "UInt64", primaryKey: true, nullable: false, default: null },
      { name: "name", dataType: "String", primaryKey: false, nullable: false, default: null },
    ],
    indexes: [],
    foreignKeys: [],
    triggers: [],
  },
  offset: 0,
};

beforeEach(() => {
  _resetTableViewStates();
  backend.driver = "clickhouse";
  backend.page.mockResolvedValue({ status: "ok", data: page });
  backend.releaseCursor.mockResolvedValue({ status: "ok", data: null });
  backend.cancel.mockResolvedValue({ status: "ok", data: null });
  backend.applyEdits.mockClear();
});

describe("table editor capabilities", () => {
  it("shows the introspected comment alongside the type in a table column header", async () => {
    backend.driver = "mysql";
    backend.page.mockResolvedValue({
      status: "ok",
      data: {
        ...page,
        details: {
          ...page.details,
          columns: [page.details.columns[0], { ...page.details.columns[1], comment: "用户姓名" }],
        },
      },
    });
    await act(async () => {
      render(<TableEditor input={tableInput("source", "app", "users")} />);
    });
    const name = await screen.findByRole("columnheader", { name: "name" });
    const id = screen.getByRole("columnheader", { name: "id" });
    expect(name.getAttribute("title")?.split("\n").slice(0, 2)).toEqual(["name: String", "用户姓名"]);
    expect(id.getAttribute("title")).toBe("id: UInt64\nClick to sort, ⇧-click to add to the sort");
  });

  it("routes a catalog preview to its explicit catalog on the base connection", async () => {
    backend.driver = "jdbc";
    backend.page.mockClear();
    backend.catalogPage.mockResolvedValue({ status: "ok", data: page });
    const catalog = 'other.db:"part';
    await act(async () => {
      render(<TableEditor input={tableInput("source", "main", "users", catalog)} />);
    });
    expect(await screen.findByRole("gridcell", { name: "Ann" })).toBeVisible();
    expect(backend.catalogPage).toHaveBeenCalledWith(
      expect.any(Number),
      "source",
      catalog,
      "main",
      "users",
      null,
      [],
      0,
      500,
    );
    expect(backend.page).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Add Row" })).toBeDisabled();
  });

  it("keeps the edit buttons in the toolbar, disabled, when the table cannot be read", async () => {
    backend.driver = "postgres";
    backend.page.mockResolvedValue({ status: "error", error: { kind: "other", message: "connection refused" } });
    await act(async () => {
      render(<TableEditor input={tableInput("source", "shop", "orders")} />);
    });
    const toolbar = within(await screen.findByRole("toolbar", { name: "Table actions" }));
    const names = ["Add Row", "Delete Rows", "Revert", "Submit", "Search"];
    const buttons = toolbar.getAllByRole("button").filter((b) => names.includes(b.getAttribute("aria-label") ?? ""));
    expect(buttons.map((b) => [b.getAttribute("aria-label"), b.hasAttribute("disabled")])).toEqual([
      ["Add Row", true],
      ["Delete Rows", true],
      ["Revert", true],
      ["Submit", true],
      ["Search", false],
    ]);
  });

  it("adds no row while the error of a failed reload is in place of the rows", async () => {
    backend.driver = "postgres";
    await act(async () => {
      render(<TableEditor input={tableInput("source", "shop", "orders")} />);
    });
    await screen.findByRole("gridcell", { name: "Ann" });
    const add = screen.getByRole("button", { name: "Add Row" });
    expect(add).toBeEnabled();
    backend.page.mockResolvedValue({ status: "error", error: { kind: "other", message: "connection refused" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Reload Page" })));
    expect(screen.queryByRole("grid")).toBeNull();
    expect(add).toBeDisabled();
  });

  it.each(["clickhouse", "jdbc"] as const)(
    "keeps %s rows read-only even when metadata marks a primary key",
    async (driver) => {
      backend.driver = driver;
      await act(async () => {
        render(<TableEditor input={tableInput("source", "default", "users")} />);
      });
      const cell = await screen.findByRole("gridcell", { name: "Ann" });
      fireEvent.doubleClick(cell);
      expect(screen.queryByRole("textbox", { name: "Edit name" })).toBeNull();
      expect(screen.getByRole("button", { name: "Add Row" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
      expect(
        screen.getByText(
          driver === "jdbc"
            ? "Use the query console to change JDBC data."
            : "Use the query console to change ClickHouse data.",
        ),
      ).toBeTruthy();
      fireEvent.mouseDown(cell, { button: 0 });
      fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => "Changed" } });
      fireEvent.paste(screen.getByRole("grid"), {
        clipboardData: { getData: () => "INSERT INTO default.users (id, name) VALUES (9, 'X');" },
      });
      expect(screen.getByRole("gridcell", { name: "Ann" })).toBeTruthy();
      expect(screen.queryByRole("gridcell", { name: "X" })).toBeNull();
      expect(backend.applyEdits).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["postgres", "app", undefined, "app.users"],
    ["mysql", "my db", undefined, "`my db`.users"],
    ["sqlite", "main", undefined, "users"],
    ["sqlite", "attached", undefined, "attached.users"],
    ["jdbc", "main", "other", "other.main.users"],
  ] as const)("copies %s statements for the table in %s of %s", async (driver, schema, catalog, target) => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    backend.driver = driver;
    backend.catalogPage.mockResolvedValue({ status: "ok", data: page });
    await act(async () => {
      render(
        <>
          <TableEditor input={tableInput("source", schema, "users", catalog)} />
          <ContextMenuHost />
        </>,
      );
    });
    await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.click(screen.getByRole("button", { name: "Export Data" }));
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Copy as SQL Deletes" })));
    expect(writeText.mock.lastCall?.[0]).toBe(`DELETE FROM ${target} WHERE id = 1;`);
  });

  it("opens the table's DDL from the data view's toolbar", async () => {
    backend.driver = "postgres";
    await act(async () => {
      render(<TableEditor input={tableInput("source", "public", "users")} />);
    });
    const button = await screen.findByRole("button", { name: "DDL" });
    // SQL, the statement behind the rows, is only for query results.
    expect(screen.queryByRole("button", { name: "SQL" })).toBeNull();
    fireEvent.click(button);
    expect(backend.openDdl).toHaveBeenCalledWith("source", "public", "users", undefined);
  });

  it("does not offer DDL where the source cannot report it", async () => {
    // A custom JDBC source answers no vendor DDL, and a catalog-qualified table is not the
    // connection's own database, so neither can ask `db_ddl` for a definition.
    backend.driver = "jdbc";
    await act(async () => {
      render(<TableEditor input={tableInput("source", "public", "users")} />);
    });
    await screen.findByRole("gridcell", { name: "Ann" });
    expect(screen.getByRole("button", { name: "DDL" })).toHaveProperty("disabled", true);
  });

  it("keeps keyed PostgreSQL rows editable", async () => {
    backend.driver = "postgres";
    await act(async () => {
      render(<TableEditor input={tableInput("source", "public", "users")} />);
    });
    fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
    expect(screen.getByRole("textbox", { name: "Edit name" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add Row" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Submit" })).toBeTruthy();
  });

  it("prefers Go to Column over a later File Structure override only in the table (#10270)", async () => {
    const previous = useKeymap.getState().overrides;
    const deactivate = activate();
    const fileStructure = vi.fn();
    const unregister = registerAction({ id: "navigate.fileStructure", title: "File Structure", run: fileStructure });
    const uninstall = installKeyboardDispatcher();
    try {
      useKeymap.setState({ overrides: { "db.goToColumn": ["Meta+F12"], "navigate.fileStructure": ["Meta+F12"] } });
      render(
        <>
          <TableEditor input={tableInput("source", "app", "users")} />
          <button>Outside</button>
        </>,
      );
      const shortcut = { key: "F12", code: "F12", metaKey: true };
      const outside = screen.getByRole("button", { name: "Outside" });
      act(() => outside.focus());
      fireEvent.keyDown(outside, shortcut);
      expect(fileStructure).toHaveBeenCalledTimes(1);

      const grid = await screen.findByRole("grid");
      act(() => grid.focus());
      fireEvent.keyDown(grid, shortcut);
      expect(fileStructure).toHaveBeenCalledTimes(1);
      expect(screen.getByLabelText("Search columns")).toBeTruthy();
    } finally {
      uninstall();
      unregister();
      deactivate();
      useKeymap.setState({ overrides: previous });
    }
  });

  it("enables its actions for the context it had focus in, while Find Action's field has the focus", async () => {
    const uninstallFocus = installTableEditorFocus();
    const deactivate = activate();
    try {
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(
          <>
            <TableEditor input={tableInput("source", "app", "users")} />
            <div role="dialog">
              <input aria-label="Search actions" />
            </div>
          </>,
        );
      });
      const enabled = (ctx: ContextKeys) =>
        ["db.reloadPage", "db.autoRefresh", "db.exportData", "db.editFilterCriteria"].map((id) =>
          isActionEnabled(getAction(id)!, ctx),
        );
      const grid = await screen.findByRole("grid");
      act(() => grid.focus());
      fireEvent.keyDown(grid, { key: "a", metaKey: true });
      const opened = { ...getContext(), projectOpen: true };
      act(() => screen.getByRole("textbox", { name: "Search actions" }).focus());

      expect(enabled(opened)).toEqual([true, true, true, true]);
      expect(enabled({ ...getContext() })).toEqual([false, false, false, false]);
      // Whole rows have no column reference to copy.
      expect(isActionEnabled(getAction("db.copyReference")!, opened)).toBe(false);
      view.unmount();
      expect(enabled(opened)).toEqual([false, false, false, false]);
    } finally {
      deactivate();
      uninstallFocus();
    }
  });

  it("focuses the WHERE and ORDER BY fields from actions and Escape returns to the grid (#10268)", async () => {
    const uninstallFocus = installTableEditorFocus();
    const deactivate = activate();
    try {
      await act(async () => {
        render(<TableEditor input={tableInput("source", "app", "users")} />);
      });
      const grid = await screen.findByRole("grid");
      const where = screen.getByRole("textbox", { name: "WHERE filter" }) as HTMLInputElement;
      const order = screen.getByRole("textbox", { name: "ORDER BY" }) as HTMLInputElement;
      fireEvent.change(where, { target: { value: "name = 'Ann'", selectionStart: 0 } });
      act(() => grid.focus());
      expect(isActionEnabled(getAction("db.editFilterCriteria")!)).toBe(true);
      expect(isActionEnabled(getAction("db.editOrdering")!)).toBe(true);

      await act(() => executeAction("db.editFilterCriteria"));
      expect(document.activeElement).toBe(where);
      expect([where.selectionStart, where.selectionEnd]).toEqual([0, where.value.length]);
      // An empty field opens its column list on focus: the first Escape closes it.
      fireEvent.keyDown(where, { key: "Escape" });
      if (document.activeElement === where) fireEvent.keyDown(where, { key: "Escape" });
      expect(document.activeElement).toBe(grid);

      act(() => grid.focus());
      await act(() => executeAction("db.editOrdering"));
      expect(document.activeElement).toBe(order);
      fireEvent.keyDown(order, { key: "Escape" });
      if (document.activeElement === order) fireEvent.keyDown(order, { key: "Escape" });
      expect(document.activeElement).toBe(grid);
    } finally {
      deactivate();
      uninstallFocus();
    }
  });

  it("remembers a table's applied WHERE filters and ORDER BY expressions (#10269)", async () => {
    localStorage.removeItem("openidea.database.filterHistory");
    try {
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(<TableEditor input={tableInput("source", "app", "users")} />);
      });
      await screen.findByRole("grid");
      const where = screen.getByRole("textbox", { name: "WHERE filter" }) as HTMLInputElement;
      const order = screen.getByRole("textbox", { name: "ORDER BY" }) as HTMLInputElement;

      const apply = (input: HTMLElement, value: string, caret: number) => {
        fireEvent.change(input, { target: { value, selectionStart: caret } });
        // A SQL completion popup takes the first Enter; close it like a user does before applying.
        if (screen.queryByRole("listbox", { name: "SQL completion" })) fireEvent.keyDown(input, { key: "Escape" });
        fireEvent.keyDown(input, { key: "Enter" });
      };
      apply(where, "status = 'active'", 18);
      apply(where, "id > 100", 8);

      const whereHistory = screen.getByRole("button", { name: "Filter History" });
      fireEvent.click(whereHistory);
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["id > 100", "status = 'active'"]);
      fireEvent.click(screen.getByRole("option", { name: "id > 100" }));
      expect(where.value).toBe("id > 100");
      expect(screen.queryByRole("listbox", { name: "Filter History" })).toBeNull();

      fireEvent.keyDown(where, { key: "ArrowDown" });
      expect(screen.getByRole("listbox", { name: "Filter History" })).toBeTruthy();
      fireEvent.keyDown(where, { key: "Escape" });
      expect(screen.queryByRole("listbox", { name: "Filter History" })).toBeNull();

      fireEvent.click(whereHistory);
      fireEvent.click(screen.getAllByRole("button", { name: "Remove from History" })[0]!);
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["status = 'active'"]);
      fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      expect(document.activeElement!.textContent).toBe("status = 'active'");
      fireEvent.click(screen.getByRole("button", { name: "Clear History" }));
      expect(screen.queryByRole("listbox", { name: "Filter History" })).toBeNull();

      apply(order, "id desc", 7);
      const orderHistory = screen.getByRole("button", { name: "Order by History" });
      fireEvent.click(orderHistory);
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["id desc"]);
      fireEvent.click(screen.getByRole("option", { name: "id desc" }));
      expect(order.value).toBe("id desc");

      // The history is read from storage when the table mounts again.
      view.unmount();
      _resetTableViewStates();
      await act(async () => {
        view = render(<TableEditor input={tableInput("source", "app", "users")} />);
      });
      await screen.findByRole("grid");
      fireEvent.click(screen.getByRole("button", { name: "Order by History" }));
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["id desc"]);
      fireEvent.click(screen.getByRole("button", { name: "Filter History" }));
      expect(screen.getByRole("listbox", { name: "Filter History" }).textContent).toBe("No history");
      view.unmount();
      _resetTableViewStates();
    } finally {
      localStorage.removeItem("openidea.database.filterHistory");
    }
  });

  it.each([
    ["WHERE", "WHERE filter", "Filter History"],
    ["ORDER BY", "ORDER BY", "Order by History"],
  ])("opens the empty history of %s from the icon at the start of the field (#14192)", async (text, field, history) => {
    await act(async () => {
      render(<TableEditor input={tableInput("source", "app", "users")} />);
    });
    await screen.findByRole("grid");
    const input = screen.getByRole("textbox", { name: field });
    // The only history button of the field: getByRole throws on a second one.
    const opener = screen.getByRole("button", { name: history });
    expect(opener.compareDocumentPosition(input)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.queryByRole("listbox", { name: history })).toBeNull();

    fireEvent.click(opener);
    expect(screen.getByRole("listbox", { name: history }).textContent).toBe("No history");
    fireEvent.click(opener);
    expect(screen.queryByRole("listbox", { name: history })).toBeNull();

    // Going on to type in the field closes it.
    fireEvent.click(opener);
    act(() => input.focus());
    expect(screen.queryByRole("listbox", { name: history })).toBeNull();

    // The button comes first in the label, whose text still belongs to the input.
    expect(screen.getByText(text).closest("label")!.control).toBe(input);
  });

  describe("with a filter history", () => {
    const table = { id: "source", schema: "app", table: "users" };
    beforeEach(async () => {
      for (const entry of ["status = 'active'", "id > 100"]) recordHistory(table, "where", entry);
      for (const entry of ["id desc", "name desc"]) recordHistory(table, "order", entry);
      await act(async () => {
        render(<TableEditor input={tableInput("source", "app", "users")} />);
      });
      await screen.findByRole("grid");
    });
    afterEach(() => localStorage.removeItem("openidea.database.filterHistory"));

    it.each([
      ["WHERE filter", "Filter History", "id > 100", "id > 100", ["id > 100", []]],
      ["ORDER BY", "Order by History", "name desc", "name DESC", [null, [{ column: "name", descending: true }]]],
    ])("runs the entry picked from the icon of an empty %s on Enter", async (field, history, entry, shown, query) => {
      const input = screen.getByRole<HTMLInputElement>("textbox", { name: field });
      fireEvent.click(screen.getByRole("button", { name: history }));
      fireEvent.click(screen.getByRole("option", { name: entry }));
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      expect(document.activeElement).toBe(input);

      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(input.value).toBe(shown);
      expect(backend.page.mock.calls.at(-1)!.slice(4, 6)).toEqual(query);
    });

    it("keeps the ORDER BY text being typed while its history has the focus", () => {
      const order = screen.getByRole<HTMLInputElement>("textbox", { name: "ORDER BY" });
      act(() => order.focus());
      fireEvent.change(order, { target: { value: "name, id", selectionStart: 8 } });
      fireEvent.keyDown(order, { key: "Escape" });
      fireEvent.keyDown(order, { key: "ArrowDown" });
      expect(document.activeElement!.textContent).toBe("name desc");
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(document.activeElement).toBe(order);
      expect(order.value).toBe("name, id");
    });
  });

  it("offers Submit and Revert to the keyboard while the grid has focus and edits are pending (#1549)", async () => {
    backend.driver = "postgres";
    backend.applyEdits.mockResolvedValue({ status: "ok", data: 1 });
    const uninstall = installTableEditorFocus();
    try {
      await act(async () => {
        render(<TableEditor input={tableInput("source", "public", "users")} />);
      });
      const grid = screen.getByRole("grid");
      act(() => grid.focus());
      expect(getContext()).toMatchObject({ dbTableEditorFocus: true, dbTableEditorChanges: false });

      fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
      const input = screen.getByRole("textbox", { name: "Edit name" });
      // The inline cell editor still counts as the grid: ⌘↩ confirms the cell, then submits (#2332).
      expect(getContext().dbTableEditorFocus).toBe(true);
      fireEvent.change(input, { target: { value: "Bob" } });
      fireEvent.keyDown(input, { key: "Enter" });
      act(() => grid.focus());
      expect(getContext()).toMatchObject({ dbTableEditorFocus: true, dbTableEditorChanges: true });

      act(() => activeTableEditor()!.revert());
      expect(screen.getByRole("gridcell", { name: "Ann" })).toBeTruthy();
      expect(getContext().dbTableEditorChanges).toBe(false);

      fireEvent.doubleClick(screen.getByRole("gridcell", { name: "Ann" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Edit name" }), { target: { value: "Bob" } });
      fireEvent.keyDown(screen.getByRole("textbox", { name: "Edit name" }), { key: "Enter" });
      act(() => grid.focus());
      await act(async () => activeTableEditor()!.submit());
      expect(backend.applyEdits).toHaveBeenCalledTimes(1);
    } finally {
      uninstall();
    }
  });

  it("runs the row and toolbar commands of the db.* actions on the focused grid's selection (#3506)", async () => {
    backend.driver = "postgres";
    const uninstallFocus = installTableEditorFocus();
    const uninstallCells = installCellActions();
    try {
      await act(async () => {
        render(<TableEditor input={tableInput("source", "public", "users")} />);
      });
      const cell = await screen.findByRole("gridcell", { name: "Ann" });
      fireEvent.mouseDown(cell, { button: 0 });
      act(() => screen.getByRole("grid").focus());
      const rows = activeCellGrid()!.selectedRows();
      expect(rows).toEqual([0]);
      const commands = activeTableEditor()!.commands!;
      expect(commands.nextPage!.enabled(rows)).toBe(false);
      expect(commands.previousPage!.enabled(rows)).toBe(false);
      expect(commands.exportData!.enabled(rows)).toBe(true);
      expect(commands.restoreRows!.enabled(rows)).toBe(false);
      act(() => commands.deleteRows!.run(rows));
      expect(getContext().dbTableEditorChanges).toBe(true);
      expect(activeTableEditor()!.commands!.restoreRows!.enabled(rows)).toBe(true);
      act(() => activeTableEditor()!.commands!.restoreRows!.run(rows));
      expect(getContext().dbTableEditorChanges).toBe(false);
      act(() => activeTableEditor()!.commands!.addRow!.run([]));
      expect(screen.getAllByRole("row").length).toBeGreaterThan(2);
      expect(getContext().dbTableEditorChanges).toBe(true);
    } finally {
      uninstallCells();
      uninstallFocus();
    }
  });

  it("counts the editor-area host focusing the tab as table-editor focus (#2307)", async () => {
    backend.driver = "postgres";
    const uninstall = installTableEditorFocus();
    try {
      let root!: HTMLElement;
      await act(async () => {
        const r = render(<TableEditor input={tableInput("source", "public", "users")} />);
        root = r.container;
      });
      // Mimic EditorArea wrapping the tab in its focusable host, then focusing the host on open.
      const host = root.closest("div")!;
      host.setAttribute("data-editor-focus", "");
      host.tabIndex = -1;
      act(() => host.focus());
      expect(getContext()).toMatchObject({ dbTableEditorFocus: true, dbTableEditorChanges: false });
      // A later focus inside a text field still turns it off.
      const input = document.createElement("input");
      root.querySelector("[data-db-table-editor]")!.appendChild(input);
      act(() => input.focus());
      expect(getContext().dbTableEditorFocus).toBe(false);
    } finally {
      uninstall();
    }
  });
});

it("leaves the computed column of its table out of a duplicated row and of a pasted block", async () => {
  onTestFinished(installTableEditorFocus());
  const column = { dataType: "INT", nullable: true, default: null, primaryKey: false };
  const columns: DbTablePage["details"]["columns"] = [
    { ...column, name: "id", primaryKey: true },
    { ...column, name: "price" },
    { ...column, name: "doubled", generation: "computed" },
    { ...column, name: "note", dataType: "TEXT" },
  ];
  backend.driver = "sqlite";
  backend.applyEdits.mockResolvedValue({ status: "ok", data: 1 });
  backend.page.mockResolvedValue({
    status: "ok",
    data: {
      ...page,
      result: {
        ...page.result,
        columns: columns.map((c) => ({ name: c.name, typeName: c.dataType })),
        rows: [
          ["1", "5", "10", "new"],
          ["2", "6", "12", "paid"],
        ],
      },
      details: { ...page.details, columns },
    },
  });
  await act(async () => {
    render(<TableEditor input={tableInput("shop", "main", "orders")} />);
  });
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

describe("pasting Copy as INSERT into a new row", () => {
  const columns = [
    { name: "id", type: "BIGINT", primaryKey: true, nullable: false },
    { name: "name", type: "TEXT", primaryKey: false, nullable: true },
    { name: "note", type: "TEXT", primaryKey: false, nullable: true },
  ];
  const tablePage: DbTablePage = {
    ...page,
    result: {
      ...page.result,
      columns: columns.map(({ name, type }) => ({ name, typeName: type })),
      rows: [["1", "Ann", null]],
    },
    details: {
      ...page.details,
      columns: columns.map(({ name, type, primaryKey, nullable }) => ({
        name,
        dataType: type,
        primaryKey,
        nullable,
        default: null,
      })),
    },
  };
  const open = async () => {
    backend.driver = "postgres";
    backend.page.mockResolvedValue({ status: "ok", data: tablePage });
    backend.applyEdits.mockResolvedValue({ status: "ok", data: 1 });
    await act(async () => {
      render(<TableEditor input={tableInput("source", "public", "users")} />);
    });
    await screen.findByRole("gridcell", { name: "Ann" });
  };
  const paste = (text: string) => fireEvent.paste(screen.getByRole("grid"), { clipboardData: { getData: () => text } });
  const submit = async () => {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
  };

  it("fills the selected cells of a new row before submission", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells.at(-2)!, { button: 0 });
    fireEvent.mouseEnter(cells.at(-1)!);
    fireEvent.mouseUp(window);
    paste("same");
    expect(backend.applyEdits).not.toHaveBeenCalled();
    await submit();
    expect(backend.applyEdits.mock.calls[0]?.[3]).toEqual([
      {
        kind: "insert",
        values: [
          { column: "name", value: "same" },
          { column: "note", value: "same" },
        ],
      },
    ]);
  });

  it("stages overflow from a multi-row paste in the table editor", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[cells.length - 3]!, { button: 0 });
    fireEvent.mouseEnter(cells[cells.length - 2]!);
    fireEvent.mouseUp(window);
    paste("2,Bea\r\n3,Cam");
    expect(backend.applyEdits).not.toHaveBeenCalled();
    await submit();
    expect(backend.applyEdits.mock.calls[0]?.[3]).toEqual([
      {
        kind: "insert",
        values: [
          { column: "id", value: "2" },
          { column: "name", value: "Bea" },
        ],
      },
      {
        kind: "insert",
        values: [
          { column: "id", value: "3" },
          { column: "name", value: "Cam" },
        ],
      },
    ]);
  });

  it("maps columns by name without executing SQL or submitting the row", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    const text = exportData("sql", {
      columns: [
        { name: "note", type: "TEXT" },
        { name: "id", type: "BIGINT" },
        { name: "name", type: "TEXT" },
      ],
      rows: [[null, "9223372036854775807", 'O\'Hara, "Jr.", x\\y']],
      table: "users",
      target: "public.users",
      driver: "postgres",
    });
    paste(text);
    expect(backend.applyEdits).not.toHaveBeenCalled();
    await submit();
    expect(backend.applyEdits.mock.calls[0]?.[3]).toEqual([
      {
        kind: "insert",
        values: [
          { column: "id", value: "9223372036854775807" },
          { column: "name", value: 'O\'Hara, "Jr.", x\\y' },
          { column: "note", value: null },
        ],
      },
    ]);
  });

  it("previews the statements the backend writes for the changes, or says why it has none", async () => {
    const previousNotifications = notifications();
    const notify = vi.fn();
    provideNotificationService({ notify });
    await open();
    const preview = screen.getByRole("button", { name: "Preview Pending Changes" });
    expect(preview).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    const message = "Oracle needs at least one column value to insert";
    backend.editStatements.mockResolvedValue({ status: "error", error: { kind: "invalid", message } });
    await act(async () => fireEvent.click(preview));
    expect(backend.editStatements).toHaveBeenLastCalledWith("source", "public", "users", [
      { kind: "insert", values: [] },
    ]);
    expect(useDatabase.getState().dialog).toBeNull();
    expect(notify.mock.calls.map(([n]) => [n.title, n.body])).toEqual([["Cannot preview the changes", message]]);
    provideNotificationService(previousNotifications);

    const statements = [`INSERT INTO "public"."users" DEFAULT VALUES`];
    backend.editStatements.mockResolvedValue({ status: "ok", data: statements });
    await act(async () => fireEvent.click(preview));
    expect(useDatabase.getState().dialog).toEqual({ kind: "pendingChanges", statements });
    expect(backend.applyEdits).not.toHaveBeenCalled();
  });

  it("keeps omitted columns out of Submit and preserves empty strings apart from NULL", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    paste("INSERT INTO public.users (id, name, note) VALUES (5, '', NULL);");
    await submit();
    expect(backend.applyEdits.mock.calls[0]?.[3]).toEqual([
      {
        kind: "insert",
        values: [
          { column: "id", value: "5" },
          { column: "name", value: "" },
          { column: "note", value: null },
        ],
      },
    ]);
  });

  it("writes only the columns named by an INSERT from Copy as INSERT", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    paste(
      exportData("sql", {
        columns: [{ name: "name", type: "TEXT" }],
        rows: [["Cara"]],
        table: "users",
        target: "public.users",
        driver: "postgres",
      }),
    );
    await submit();
    expect(backend.applyEdits.mock.calls[0]?.[3]).toEqual([
      { kind: "insert", values: [{ column: "name", value: "Cara" }] },
    ]);
  });

  it.each([
    ["a different table", "INSERT INTO public.other (id, name) VALUES (9, 'Bad');"],
    ["an unknown column", "INSERT INTO public.users (id, bogus) VALUES (9, 'Bad');"],
    ["a value count mismatch", "INSERT INTO public.users (id, name) VALUES (9);"],
    [
      "multiple statements",
      "INSERT INTO public.users (id, name) VALUES (9, 'Bad');\nINSERT INTO public.users (id, name) VALUES (10, 'Bad');",
    ],
    ["an unterminated string", "INSERT INTO public.users (id, name) VALUES (9, 'unterminated);"],
    ["a missing semicolon", "INSERT INTO public.users (id, name) VALUES (9, 'Bad')"],
    ["an empty list", "INSERT INTO public.users () VALUES ();"],
  ])("falls back to the normal grid paste for %s without mapping columns", async (_label, text) => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    paste(text);
    const firstLine = text.split("\n")[0]!;
    expect(screen.getByRole("gridcell", { name: firstLine })).toBeTruthy();
    expect(screen.queryByRole("gridcell", { name: "9" })).toBeNull();
    expect(screen.queryByRole("gridcell", { name: "Bad" })).toBeNull();
    expect(backend.applyEdits).not.toHaveBeenCalled();
  });

  it("keeps plain text and CSV/TSV pastes that begin with INSERT INTO working", async () => {
    await open();
    const existing = screen.getAllByRole("gridcell")[1]!;
    fireEvent.mouseDown(existing, { button: 0 });
    fireEvent.mouseUp(window);
    paste("Insert into the text field");
    expect(screen.getByRole("gridcell", { name: "Insert into the text field" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    paste("INSERT INTO\tNorth");
    fireEvent.click(screen.getByRole("button", { name: "Add Row" }));
    const insertedRows = screen.getAllByRole("row");
    fireEvent.mouseDown(insertedRows.at(-1)!.firstElementChild!, { button: 0 });
    fireEvent.mouseUp(window);
    paste("INSERT INTO,North");
    await submit();
    expect(backend.applyEdits.mock.calls[0]?.[3]).toEqual([
      {
        kind: "update",
        key: [{ column: "id", value: "1" }],
        values: [{ column: "name", value: "Insert into the text field" }],
      },
      {
        kind: "insert",
        values: [
          { column: "id", value: "INSERT INTO" },
          { column: "name", value: "North" },
        ],
      },
      {
        kind: "insert",
        values: [
          { column: "id", value: "INSERT INTO" },
          { column: "name", value: "North" },
        ],
      },
    ]);
  });

  it("falls back to the normal grid paste in an existing row", async () => {
    await open();
    const cells = screen.getAllByRole("gridcell");
    fireEvent.mouseDown(cells[1]!, { button: 0 });
    fireEvent.mouseUp(window);
    const text = "INSERT INTO public.users (id, name, note) VALUES (9, 'Bad', NULL);";
    paste(text);
    expect(backend.applyEdits).not.toHaveBeenCalled();
    expect(screen.getByRole("gridcell", { name: text })).toBeTruthy();
    expect(screen.queryByRole("gridcell", { name: "9" })).toBeNull();
    expect(screen.queryByRole("gridcell", { name: "Bad" })).toBeNull();
    await submit();
    expect(backend.applyEdits.mock.calls[0]?.[3]).toEqual([
      { kind: "update", key: [{ column: "id", value: "1" }], values: [{ column: "name", value: text }] },
    ]);
  });
});

it("omits a reset inserted cell from Submit instead of writing SQL NULL", async () => {
  backend.driver = "postgres";
  backend.applyEdits.mockResolvedValue({ status: "ok", data: 1 });
  useKeymap.setState({ preset: "intellij-macos", overrides: {} });
  const disposeActions = installCellActions();
  const disposeKeys = installKeyboardDispatcher();
  try {
    await act(async () => {
      render(<TableEditor input={tableInput("source", "public", "users")} />);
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

describe("unsubmitted edits", () => {
  const request = () => backend.page.mock.calls.at(-1)!.slice(4, 8);
  const requests = () => backend.page.mock.calls.length;
  const button = (name: string) => screen.getByRole("button", { name });
  const enter = (field: string, text: string) => {
    const input = screen.getByRole("textbox", { name: field });
    fireEvent.change(input, { target: { value: text } });
    // Closes the completion, which takes Enter first.
    if (screen.queryByRole("listbox", { name: "SQL completion" })) fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.keyDown(input, { key: "Enter" });
  };
  const command = (name: TableCommand) => activeTableEditor()!.commands![name]!.run([]);

  /** A table on its second page, sorted and filtered, with Ann changed to Bob. */
  async function edited() {
    backend.driver = "postgres";
    const more = { ...page, result: { ...page.result, hasMore: true } };
    backend.page.mockReset().mockResolvedValue({ status: "ok", data: more });
    await act(async () => {
      render(
        <>
          <TableEditor input={tableInput("source", "public", "users")} />
          <MessagesHost />
        </>,
      );
    });
    fireEvent.click(button("Next Page"));
    fireEvent.click(screen.getByRole("columnheader", { name: /name/ }));
    await act(async () => {});
    expect(request()).toEqual([null, [{ column: "name", descending: false }], 500, 500]);
    fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
    const input = screen.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(input, { target: { value: "Bob" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("gridcell", { name: "Bob" })).toBeVisible();
    act(() => screen.getByRole("grid").focus());
  }

  const sorted = [{ column: "name", descending: false }];
  const ACTIONS: Array<[string, () => void, unknown[]]> = [
    ["Next Page", () => fireEvent.click(button("Next Page")), [null, sorted, 1000, 500]],
    ["Previous Page", () => fireEvent.click(button("Previous Page")), [null, sorted, 0, 500]],
    ["Reload Page", () => fireEvent.click(button("Reload Page")), [null, sorted, 500, 500]],
    [
      "a header sort",
      () => fireEvent.click(screen.getByRole("columnheader", { name: /name/ })),
      [null, [{ column: "name", descending: true }], 500, 500],
    ],
    ["a WHERE filter", () => enter("WHERE filter", "id > 1"), ["id > 1", sorted, 0, 500]],
    ["an ORDER BY", () => enter("ORDER BY", "id"), [null, [{ column: "id", descending: false }], 0, 500]],
    [
      "a page size",
      () => {
        fireEvent.click(button("Page size"));
        fireEvent.click(screen.getByRole("option", { name: "100" }));
      },
      [null, sorted, 0, 100],
    ],
    ["the Reload shortcut", () => command("reload"), [null, sorted, 500, 500]],
    ["the First Page shortcut", () => command("firstPage"), [null, sorted, 0, 500]],
    ["the Previous Page shortcut", () => command("previousPage"), [null, sorted, 0, 500]],
    ["the Next Page shortcut", () => command("nextPage"), [null, sorted, 1000, 500]],
  ];

  let uninstall = () => {};
  beforeEach(() => {
    uninstall = installTableEditorFocus();
  });
  afterEach(() => uninstall());

  it.each(ACTIONS)("%s asks before dropping them", async (_label, run, expected) => {
    await edited();
    const before = requests();
    run();
    await act(async () => {});
    const dialog = screen.getByRole("dialog", { name: "Ignore Unsubmitted Changes" });
    expect(dialog).toHaveTextContent("Changes are not submitted. Data will be lost. Continue?");
    await act(async () => fireEvent.click(button("Cancel")));
    expect(requests()).toBe(before);
    expect(request()).toEqual([null, sorted, 500, 500]);
    expect(screen.getByRole("gridcell", { name: "Bob" })).toBeVisible();
    expect(button("Submit")).toBeEnabled();
    expect(button("Page size")).toHaveTextContent("500");

    act(() => screen.getByRole("grid").focus());
    run();
    await act(async () => {});
    await act(async () => fireEvent.click(button("Continue")));
    expect(requests()).toBe(before + 1);
    expect(request()).toEqual(expected);
    expect(screen.getByRole("gridcell", { name: "Ann" })).toBeVisible();
    expect(button("Submit")).toBeDisabled();
  });

  it("does not ask without any, nor when no rows are read again", async () => {
    await edited();
    const before = requests();
    const dialog = () => screen.queryByRole("dialog");
    await act(async () => {
      fireEvent.click(button("Previous Page"));
    });
    await act(async () => fireEvent.click(button("Continue")));
    expect(requests()).toBe(before + 1);
    fireEvent.doubleClick(await screen.findByRole("gridcell", { name: "Ann" }));
    const input = screen.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(input, { target: { value: "Bob" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => enter("WHERE filter", " "));
    await act(async () => enter("ORDER BY", "name"));
    expect(dialog()).toBeNull();
    expect(screen.getByRole("gridcell", { name: "Bob" })).toBeVisible();

    await act(async () => fireEvent.click(button("Revert")));
    await act(async () => fireEvent.click(button("Reload Page")));
    expect(dialog()).toBeNull();
    expect(requests()).toBe(before + 2);
  });

  it("takes none while other rows are loading", async () => {
    await edited();
    let finish!: (result: unknown) => void;
    backend.page.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    fireEvent.click(button("Revert"));
    fireEvent.click(button("Next Page"));
    await act(async () => {});
    expect(button("Add Row")).toBeDisabled();
    fireEvent.doubleClick(screen.getByRole("gridcell", { name: "Ann" }));
    expect(screen.queryByRole("textbox", { name: "Edit name" })).toBeNull();

    await act(async () => finish({ status: "ok", data: page }));
    expect(button("Add Row")).toBeEnabled();
    fireEvent.doubleClick(screen.getByRole("gridcell", { name: "Ann" }));
    expect(screen.getByRole("textbox", { name: "Edit name" })).toBeVisible();
  });

  it("submits them without asking", async () => {
    await edited();
    const before = requests();
    backend.applyEdits.mockResolvedValue({ status: "ok", data: 1 });
    await act(async () => fireEvent.click(button("Submit")));
    expect(backend.applyEdits).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(requests()).toBe(before + 1);
  });
});

describe("Auto-Refresh", () => {
  const requests = () => backend.page.mock.calls.length;
  const wait = (seconds: number) => act(async () => void (await vi.advanceTimersByTimeAsync(seconds * 1000)));
  const button = (name: string) => screen.getByRole("button", { name });

  const withRows = (rows: string[][]) => ({ status: "ok", data: { ...page, result: { ...page.result, rows } } });
  /** Shows a table in an editor tab and picks an interval of 5 seconds. */
  async function refreshing(tabId: string, rows = page.result.rows as string[][]) {
    backend.driver = "postgres";
    backend.page.mockReset().mockResolvedValue(withRows(rows));
    const tab = (shown: boolean) => (
      <EditorTabIdProvider value={tabId}>
        <EditorShownProvider value={shown}>
          <TableEditor input={tableInput("source", "public", "users")} />
          <MessagesHost />
          <ContextMenuHost />
        </EditorShownProvider>
      </EditorTabIdProvider>
    );
    vi.useFakeTimers();
    const view = render(tab(true));
    await wait(0);
    fireEvent.click(button("Auto-Refresh"));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "5 seconds" }));
    expect(button("Auto-Refresh: 5 seconds")).toBeVisible();
    expect(requests()).toBe(1);
    return {
      show: (shown: boolean) => view.rerender(tab(shown)),
      unmount: view.unmount,
      remount: () => render(tab(true)),
    };
  }
  const choose = (current: string, entry: string) => {
    fireEvent.click(button(current));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: entry }));
  };
  const typeName = (value: string) => {
    fireEvent.doubleClick(screen.getByRole("gridcell", { name: "Ann" }));
    const input = screen.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(input, { target: { value } });
    return input;
  };
  afterEach(() => vi.useRealTimers());

  it("reloads the page in view, counting from the end of the load before, until it is disabled", async () => {
    await refreshing("reloads");
    fireEvent.click(screen.getByRole("columnheader", { name: /name/ }));
    await wait(0);
    expect(requests()).toBe(2);

    let finish!: (result: unknown) => void;
    backend.page.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await wait(5);
    expect(requests()).toBe(3);
    expect(backend.page.mock.calls[2]!.slice(4, 8)).toEqual([null, [{ column: "name", descending: false }], 0, 500]);
    // A load that takes longer than the interval has no second one beside it.
    await wait(12);
    expect(requests()).toBe(3);
    const changed = { ...page, result: { ...page.result, rows: [["1", "Zoe"]] } };
    backend.page.mockResolvedValue({ status: "ok", data: changed });
    await act(async () => finish({ status: "ok", data: changed }));
    expect(screen.getByRole("gridcell", { name: "Zoe" })).toBeVisible();
    await wait(4);
    expect(requests()).toBe(3);
    await wait(1);
    expect(requests()).toBe(4);

    choose("Auto-Refresh: 5 seconds", "Disabled");
    await wait(60);
    expect(requests()).toBe(4);
    expect(button("Auto-Refresh")).toBeVisible();
  });

  it("waits while a value is typed, then asks once before it drops the change", async () => {
    await refreshing("refresh");
    const input = typeName("Bob");
    await wait(6);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    await wait(5);
    const dialog = screen.getByRole("dialog", { name: "Auto-Refresh" });
    expect(dialog).toHaveTextContent("Changes are not submitted. Data will be lost. Continue?");
    await wait(20);
    expect(screen.getAllByRole("dialog")).toEqual([dialog]);
    expect(requests()).toBe(1);

    await act(async () => fireEvent.click(button("Refresh")));
    expect(requests()).toBe(2);
    expect(screen.getByRole("gridcell", { name: "Ann" })).toBeVisible();
    await wait(5);
    expect(requests()).toBe(3);
  });

  it("keeps the change and stops asking once paused, until an interval is chosen again", async () => {
    await refreshing("pause");
    fireEvent.keyDown(typeName("Bob"), { key: "Enter" });
    await wait(5);
    await act(async () => fireEvent.click(button("Pause Auto-Refresh")));
    await wait(20);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("gridcell", { name: "Bob" })).toBeVisible();
    expect(requests()).toBe(1);

    fireEvent.click(button("Revert"));
    choose("Auto-Refresh: 5 seconds (paused)", "5 seconds");
    await wait(5);
    expect(requests()).toBe(2);
    expect(button("Auto-Refresh: 5 seconds")).toBeVisible();
  });

  it("is paused and resumed by Paused, which only an active one offers", async () => {
    await refreshing("paused");
    choose("Auto-Refresh: 5 seconds", "Paused");
    await wait(20);
    expect(requests()).toBe(1);
    fireEvent.click(button("Auto-Refresh: 5 seconds (paused)"));
    expect(screen.getByRole("menuitemcheckbox", { name: "Paused" })).toBeChecked();
    expect(screen.getByRole("menuitemcheckbox", { name: "5 seconds" })).toBeChecked();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Paused" }));
    await wait(5);
    expect(requests()).toBe(2);

    choose("Auto-Refresh: 5 seconds", "Disabled");
    fireEvent.click(button("Auto-Refresh"));
    expect(screen.queryByRole("menuitemcheckbox", { name: "Paused" })).toBeNull();
  });

  it("waits while the Record panel holds a changed value", async () => {
    await refreshing("record");
    fireEvent.mouseDown(screen.getByRole("gridcell", { name: "Ann" }), { button: 0 });
    fireEvent.click(button("Show Record / Value / Aggregates"));
    const field = screen.getByRole("textbox", { name: /^name/ });
    fireEvent.change(field, { target: { value: "Bob" } });
    await wait(10);
    expect(requests()).toBe(1);
    expect(field).toHaveValue("Bob");
    fireEvent.change(field, { target: { value: "Ann" } });
    await wait(5);
    expect(requests()).toBe(2);
  });

  it("waits while a row's menu is open, so the menu acts on the row it was opened on", async () => {
    const deactivate = activate();
    try {
      await refreshing("menu", [
        ["1", "Ann"],
        ["2", "Ben"],
      ]);
      const ben = screen.getByRole("gridcell", { name: "Ben" });
      fireEvent.mouseDown(ben, { button: 2 });
      fireEvent.contextMenu(ben);
      backend.page.mockResolvedValue(
        withRows([
          ["3", "Cat"],
          ["1", "Ann"],
          ["2", "Ben"],
        ]),
      );
      await wait(10);
      expect(requests()).toBe(1);
      await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: /^Delete Rows/ })));
      backend.applyEdits.mockResolvedValue({ status: "ok", data: 1 });
      await act(async () => fireEvent.click(button("Submit")));
      expect(backend.applyEdits.mock.calls[0]?.[3]).toEqual([{ kind: "delete", key: [{ column: "id", value: "2" }] }]);
    } finally {
      deactivate();
    }
  });

  it("has no timer in a hidden tab, and goes on in one that is shown or mounts again", async () => {
    const tab = await refreshing("hidden");
    const running = vi.getTimerCount();
    tab.show(false);
    expect(vi.getTimerCount() - running).toBe(-1);
    await wait(20);
    expect(requests()).toBe(1);
    tab.show(true);
    await wait(4);
    expect(requests()).toBe(1);
    await wait(1);
    expect(requests()).toBe(2);

    tab.unmount();
    await wait(20);
    expect(requests()).toBe(2);
    tab.remount();
    await wait(0);
    await wait(5);
    expect(requests()).toBe(4);
  });

  it("is paused by Cancel Running Statements, which does not reload what it cancelled", async () => {
    await refreshing("stopped");
    backend.page.mockReturnValueOnce(new Promise(() => {}));
    await wait(5);
    expect(requests()).toBe(2);
    await act(async () => fireEvent.click(button("Cancel Running Statements")));
    expect(screen.getByRole("gridcell", { name: "Ann" })).toBeVisible();
    await wait(20);
    expect(requests()).toBe(2);
    expect(button("Auto-Refresh: 5 seconds (paused)")).toBeVisible();
  });

  it("is paused when its data source is disconnected", async () => {
    act(() => useDatabase.setState({ connected: new Set(["source"]) }));
    await refreshing("disconnected");
    act(() => useDatabase.setState({ connected: new Set() }));
    await wait(20);
    expect(requests()).toBe(1);
    expect(button("Auto-Refresh: 5 seconds (paused)")).toBeVisible();
  });

  it.each([
    ["failed", "other", "lost"],
    // The rows from before the load come back.
    ["was ended by a disconnect", "cancelled", "Ann"],
  ])("is paused by a load that %s", async (_name, kind, shown) => {
    await refreshing(kind);
    backend.page.mockResolvedValueOnce({ status: "error", error: { kind, message: "lost", data: null } });
    await wait(5);
    expect(screen.getByText(shown)).toBeVisible();
    expect(button("Reload Page")).toBeEnabled();
    await wait(20);
    expect(requests()).toBe(2);
    choose("Auto-Refresh: 5 seconds (paused)", "Paused");
    await wait(5);
    expect(requests()).toBe(3);
    expect(button("Auto-Refresh: 5 seconds")).toBeVisible();
  });
});

describe("table editor view state", () => {
  it("restores the grid's horizontal scroll position when its tab mounts again (#4775)", async () => {
    const input = tableInput("source", "default", "users");
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<TableEditor input={input} />);
    });
    const grid = await screen.findByRole("grid");
    grid.scrollLeft = 180;
    fireEvent.scroll(grid);
    view.unmount();
    await act(async () => {
      render(<TableEditor input={input} />);
    });
    expect((await screen.findByRole("grid")).scrollLeft).toBe(180);
  });

  it("queries with the sort it had when its tab mounts again", async () => {
    const input = tableInput("source", "default", "users");
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<TableEditor input={input} />);
    });
    await screen.findByRole("gridcell", { name: "Ann" });
    await act(async () => {
      fireEvent.click(screen.getByRole("columnheader", { name: /name/ }));
    });
    const sorted = backend.page.mock.calls.at(-1)!;
    expect(sorted[5]).toEqual([{ column: "name", descending: false }]);
    view.unmount();
    backend.page.mockClear();
    await act(async () => {
      render(<TableEditor input={input} />);
    });
    expect(backend.page.mock.calls[0]![5]).toEqual(sorted[5]);
  });
});

describe("go to related rows (#9089)", () => {
  const orders: DbTablePage = {
    ...page,
    result: {
      ...page.result,
      columns: [
        { name: "id", typeName: "int4" },
        { name: "customer_id", typeName: "int4" },
      ],
      rows: [["7", "42"]],
    },
    details: {
      ...page.details,
      columns: [
        { name: "id", dataType: "int4", primaryKey: true, nullable: false, default: null },
        { name: "customer_id", dataType: "int4", primaryKey: false, nullable: true, default: null },
      ],
      foreignKeys: [
        {
          schema: "public",
          table: "orders",
          columns: ["customer_id"],
          refSchema: "public",
          refTable: "customers",
          refColumns: ["id"],
        },
      ],
    },
  };
  afterEach(() => {
    provideEditorService(undefined);
    backend.completion = {};
  });

  it("opens the referenced and the referencing tables filtered on the row", async () => {
    backend.driver = "postgres";
    backend.completion = {
      source: {
        defaultSchema: "public",
        tables: [],
        foreignKeys: [
          ...orders.details.foreignKeys,
          {
            schema: "public",
            table: "invoices",
            columns: ["order_id"],
            refSchema: "public",
            refTable: "orders",
            refColumns: ["id"],
          },
        ],
      },
    };
    backend.page.mockResolvedValue({ status: "ok", data: orders });
    const openInput = vi.fn(() => Promise.resolve());
    provideEditorService({ openInput } as unknown as EditorService);
    await act(async () => {
      render(
        <>
          <TableEditor input={tableInput("source", "public", "orders")} />
          <ContextMenuHost />
        </>,
      );
    });
    const cell = await screen.findByRole("gridcell", { name: "42" });
    fireEvent.mouseDown(cell, { button: 0 });
    fireEvent.contextMenu(cell);
    fireEvent.click(screen.getByRole("menuitem", { name: "Go to Related Rows" }));
    expect(screen.getByText("Referencing Rows")).toBeTruthy();
    await act(async () => fireEvent.click(await screen.findByRole("menuitem", { name: "customers (id)" })));
    expect(openInput).toHaveBeenCalledWith(tableInput("source", "public", "customers"), { focus: true });

    backend.page.mockClear();
    await act(async () => {
      render(<TableEditor input={tableInput("source", "public", "customers")} />);
    });
    expect(backend.page.mock.calls[0]![4]).toBe("id = 42");
  });

  it("lists a table that references itself once in each direction", async () => {
    backend.driver = "postgres";
    const parent = () => ({
      schema: "public",
      table: "orders",
      columns: ["customer_id"],
      refSchema: "public",
      refTable: "orders",
      refColumns: ["id"],
    });
    backend.completion = { source: { defaultSchema: "public", tables: [], foreignKeys: [parent()] } };
    backend.page.mockResolvedValue({
      status: "ok",
      data: { ...orders, details: { ...orders.details, foreignKeys: [parent()] } },
    });
    render(
      <>
        <TableEditor input={tableInput("source", "public", "orders")} />
        <ContextMenuHost />
      </>,
    );
    const cell = await screen.findByRole("gridcell", { name: "42" });
    fireEvent.mouseDown(cell, { button: 0 });
    fireEvent.contextMenu(cell);
    fireEvent.click(screen.getByRole("menuitem", { name: "Go to Related Rows" }));
    expect(await screen.findAllByRole("menuitem", { name: "orders (id)" })).toHaveLength(1);
    expect(screen.getAllByRole("menuitem", { name: "orders (customer_id)" })).toHaveLength(1);
  });

  it("reads the data sources, and with them the virtual foreign keys, for a tab restored before them", async () => {
    backend.page.mockResolvedValue({ status: "ok", data: orders });
    backend.loadSources.mockClear();
    render(<TableEditor input={tableInput("source", "public", "orders")} />);
    await screen.findByRole("gridcell", { name: "42" });
    expect(backend.loadSources).toHaveBeenCalledOnce();
  });

  it("follows virtual foreign keys in both directions", async () => {
    backend.driver = "postgres";
    const key = (table: string, column: string, refTable: string) => ({
      schema: "public",
      table,
      columns: [column],
      refSchema: "public",
      refTable,
      refColumns: ["id"],
    });
    const column = (name: string) => ({
      name,
      dataType: "int4",
      nullable: true,
      primaryKey: false,
      hasDefault: false,
      comment: null,
    });
    const model = (name: string, ...columns: string[]) => ({
      schema: "public",
      name,
      kind: "table",
      columns: columns.map(column),
    });
    backend.completion = {
      source: {
        defaultSchema: "public",
        tables: [model("orders", "id", "customer_id"), model("customers", "id"), model("invoices", "id", "order_id")],
        foreignKeys: [],
      },
    };
    backend.page.mockResolvedValue({
      status: "ok",
      data: { ...orders, details: { ...orders.details, foreignKeys: [] } },
    });
    useDatabase.setState({
      sources: [
        {
          id: "source",
          virtualForeignKeys: [
            key("orders", "customer_id", "customers"),
            key("orders", "customer_id", "dropped"),
            key("invoices", "order_id", "orders"),
          ],
        },
      ],
    });
    try {
      render(
        <>
          <TableEditor input={tableInput("source", "public", "orders")} />
          <ContextMenuHost />
        </>,
      );
      const cell = await screen.findByRole("gridcell", { name: "42" });
      fireEvent.mouseDown(cell, { button: 0 });
      fireEvent.contextMenu(cell);
      fireEvent.click(screen.getByRole("menuitem", { name: "Go to Related Rows" }));
      expect(await screen.findByRole("menuitem", { name: "customers (id)" })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: "invoices (order_id)" })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "dropped (id)" })).toBeNull();
    } finally {
      useDatabase.setState({ sources: [] });
    }
  });

  it("opens related rows at the selected cell with the assigned shortcut and navigates by keyboard", async () => {
    backend.driver = "postgres";
    backend.page.mockResolvedValue({ status: "ok", data: orders });
    const openInput = vi.fn(() => Promise.resolve());
    provideEditorService({ openInput } as unknown as EditorService);
    const previous = useKeymap.getState().overrides;
    const deactivate = activate();
    const uninstall = installKeyboardDispatcher();
    const id = "db.goToRelatedRows";
    try {
      useKeymap.setState({ overrides: { ...previous, [id]: ["Alt+Shift+G"] } });
      render(
        <>
          <TableEditor input={tableInput("source", "public", "orders")} />
          <ContextMenuHost />
        </>,
      );
      const cell = await screen.findByRole("gridcell", { name: "42" });
      const grid = screen.getByRole("grid");
      const action = getAction(id);
      expect(action?.title).toBe("Go to Related Rows");
      expect(isActionEnabled(action!)).toBe(false);
      vi.spyOn(cell, "getBoundingClientRect").mockReturnValue(new DOMRect(123, 25, 55, 20));
      fireEvent.mouseDown(cell, { button: 0 });
      expect(isActionEnabled(action!)).toBe(true);
      // A virtualized selection can scroll out of the rendered rows.
      cell.removeAttribute("aria-selected");
      expect(isActionEnabled(action!)).toBe(false);
      cell.setAttribute("aria-selected", "true");
      fireEvent.keyDown(grid, { key: "G", code: "KeyG", altKey: true, shiftKey: true });
      expect(useContextMenuStore.getState().menu).toMatchObject({ x: 123, y: 45 });
      const item = await screen.findByRole("menuitem", { name: "customers (id)" });
      expect(item).toHaveFocus();
      await act(async () => fireEvent.keyDown(item, { key: "Enter" }));
      expect(openInput).toHaveBeenCalledWith(tableInput("source", "public", "customers"), { focus: true });
      fireEvent.contextMenu(cell);
      const submenu = screen.getByRole("menuitem", { name: /Go to Related Rows/ });
      expect(submenu).toHaveTextContent(shortcutLabel(id)!);
      fireEvent.keyDown(submenu, { key: "Escape" });
    } finally {
      uninstall();
      deactivate();
      useKeymap.setState({ overrides: previous });
    }
  });

  it("does not offer a keyboard popup when every foreign key is null", async () => {
    backend.driver = "postgres";
    backend.page.mockResolvedValue({
      status: "ok",
      data: { ...orders, result: { ...orders.result, rows: [["7", null]] } },
    });
    const uninstall = installTableEditorFocus();
    try {
      render(<TableEditor input={tableInput("source", "public", "orders")} />);
      fireEvent.mouseDown(await screen.findByRole("gridcell", { name: "7" }), { button: 0 });
      const command = activeTableEditor()!.commands!.relatedRows!;
      expect(command.enabled([])).toBe(false);
      expect(command.enabled([0])).toBe(false);
    } finally {
      uninstall();
    }
  });
});

describe("copy column reference in the table grid", () => {
  let deactivate: () => void;
  let uninstall: () => void;
  let previousOverrides: ReturnType<typeof useKeymap.getState>["overrides"];

  beforeEach(() => {
    previousOverrides = useKeymap.getState().overrides;
    useKeymap.setState({ preset: "intellij-macos", overrides: {} });
    setContext("projectOpen", true);
    deactivate = activate();
    uninstall = installKeyboardDispatcher();
  });

  afterEach(() => {
    uninstall();
    deactivate();
    clearContext("projectOpen");
    useKeymap.setState({ overrides: previousOverrides });
  });

  const clipboard = () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    return writeText;
  };

  it.each([
    ["postgres", "public", undefined, "public.users.name"],
    ["postgres", "", undefined, "users.name"],
    ["sqlite", "main", undefined, "users.name"],
    ["mysql", "app", undefined, "app.users.name"],
    ["jdbc", "main", "other", '"other"."main"."users"."name"'],
  ] as const)(
    "copies the full reference with %s schema %s catalog %s instead of the row",
    async (driver, schema, catalog, expected) => {
      backend.driver = driver;
      backend.catalogPage.mockResolvedValue({ status: "ok", data: page });
      const writeText = clipboard();
      await act(async () => {
        render(<TableEditor input={tableInput("source", schema, "users", catalog)} />);
      });
      const cell = await screen.findByRole("gridcell", { name: "Ann" });
      fireEvent.mouseDown(cell, { button: 0 });
      const grid = screen.getByRole("grid");
      act(() => grid.focus());
      await act(async () => {
        fireEvent.keyDown(grid, { key: "C", code: "KeyC", metaKey: true, altKey: true, shiftKey: true });
      });
      expect(writeText).toHaveBeenCalledExactlyOnceWith(expected);
    },
  );

  it("quotes special identifiers using the dialect's conventions", async () => {
    backend.driver = "mysql";
    backend.page.mockResolvedValue({
      status: "ok",
      data: {
        ...page,
        result: {
          ...page.result,
          columns: [{ name: "user id", typeName: "VARCHAR" }],
          rows: [["Ann"]],
        },
        details: {
          ...page.details,
          columns: [{ name: "user id", dataType: "VARCHAR", primaryKey: true, nullable: false, default: null }],
        },
      },
    });
    const writeText = clipboard();
    await act(async () => {
      render(<TableEditor input={tableInput("source", "my db", "order")} />);
    });
    const cell = await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.mouseDown(cell, { button: 0 });
    const grid = screen.getByRole("grid");
    act(() => grid.focus());
    await act(async () => {
      fireEvent.keyDown(grid, { key: "C", code: "KeyC", metaKey: true, altKey: true, shiftKey: true });
    });
    expect(writeText).toHaveBeenCalledExactlyOnceWith("`my db`.`order`.`user id`");
  });

  it("offers Copy Reference in the grid context menu", async () => {
    backend.driver = "postgres";
    const writeText = clipboard();
    await act(async () => {
      render(
        <>
          <TableEditor input={tableInput("source", "public", "users")} />
          <ContextMenuHost />
        </>,
      );
    });
    const cell = await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.mouseDown(cell, { button: 0 });
    fireEvent.contextMenu(cell, { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Copy Reference/ }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("public.users.name");
  });

  const threeColumns: DbTablePage = {
    result: {
      statement: "select * from users",
      columns: [
        { name: "id", typeName: "int4" },
        { name: "name", typeName: "text" },
        { name: "email", typeName: "text" },
      ],
      rows: [
        ["1", "Ann", "ann@example.com"],
        ["2", "Bob", "bob@example.com"],
      ],
      affected: null,
      hasMore: false,
      elapsedMs: 1,
      executionMs: 1,
      truncated: [],
    },
    details: {
      columns: [
        { name: "id", dataType: "int4", primaryKey: true, nullable: false, default: null },
        { name: "name", dataType: "text", primaryKey: false, nullable: true, default: null },
        { name: "email", dataType: "text", primaryKey: false, nullable: true, default: null },
      ],
      indexes: [],
      foreignKeys: [],
      triggers: [],
    },
    offset: 0,
  };

  it("copies the right-clicked column's reference from a multi-column selection", async () => {
    backend.driver = "postgres";
    backend.page.mockResolvedValue({ status: "ok", data: threeColumns });
    const writeText = clipboard();
    await act(async () => {
      render(
        <>
          <TableEditor input={tableInput("source", "public", "users")} />
          <ContextMenuHost />
        </>,
      );
    });
    const name = await screen.findByRole("gridcell", { name: /^Ann$/ });
    const email = screen.getByRole("gridcell", { name: /^ann@example\.com$/ });
    fireEvent.mouseDown(name, { button: 0 });
    fireEvent.mouseEnter(email);
    fireEvent.mouseUp(window);
    fireEvent.mouseDown(name, { button: 2 });
    fireEvent.contextMenu(name, { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Copy Reference/ }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("public.users.name");
  });

  it("does not guess a column for whole-row selection, but right-clicking a cell copies that column", async () => {
    backend.driver = "postgres";
    backend.page.mockResolvedValue({ status: "ok", data: threeColumns });
    const writeText = clipboard();
    await act(async () => {
      render(
        <>
          <TableEditor input={tableInput("source", "public", "users")} />
          <ContextMenuHost />
        </>,
      );
    });
    await screen.findByRole("gridcell", { name: /^Ann$/ });
    const firstRow = screen.getAllByRole("row")[1]!;
    fireEvent.mouseDown(firstRow.firstElementChild!, { button: 0 });
    fireEvent.mouseUp(window);
    const grid = screen.getByRole("grid");
    act(() => grid.focus());
    await act(async () => {
      fireEvent.keyDown(grid, { key: "C", code: "KeyC", metaKey: true, altKey: true, shiftKey: true });
    });
    expect(writeText).not.toHaveBeenCalled();

    const name = screen.getByRole("gridcell", { name: /^Ann$/ });
    fireEvent.mouseDown(name, { button: 2 });
    fireEvent.contextMenu(name, { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Copy Reference/ }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("public.users.name");
  });

  it("keeps plain copy of the selected cell", async () => {
    backend.driver = "postgres";
    const writeText = clipboard();
    await act(async () => {
      render(<TableEditor input={tableInput("source", "public", "users")} />);
    });
    const cell = await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.mouseDown(cell, { button: 0 });
    const grid = screen.getByRole("grid");
    act(() => grid.focus());
    await act(async () => {
      fireEvent.keyDown(grid, { key: "c", code: "KeyC", metaKey: true });
    });
    expect(writeText).toHaveBeenCalledExactlyOnceWith("Ann");
  });
});

describe("All rows", () => {
  beforeEach(() => {
    backend.driver = "postgres";
  });

  const tablePage = (rows: (string | null)[][], hasMore: boolean, offset = 0) => ({
    ...page,
    offset,
    result: { ...page.result, rows, hasMore, truncated: [] },
  });

  it("loads every table row in progressive chunks with an All pager", async () => {
    backend.page.mockImplementation(
      (
        _request: unknown,
        _id: unknown,
        _schema: unknown,
        _table: unknown,
        _filter: unknown,
        _sort: unknown,
        offset: number,
        _limit: number,
      ) =>
        Promise.resolve({
          status: "ok" as const,
          data:
            offset === 0
              ? tablePage(
                  [
                    ["1", "Ann"],
                    ["2", "Bob"],
                  ],
                  true,
                )
              : tablePage([["3", "Cat"]], false, offset),
        }),
    );
    await act(async () => {
      render(<TableEditor input={tableInput("source", "default", "users")} />);
    });
    await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "100",
      "500",
      "1,000",
      "5,000",
      "All",
    ]);
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
    expect(await screen.findByRole("gridcell", { name: "Cat" })).toBeVisible();
    const allCalls = backend.page.mock.calls.map((call) => [call[6], call[7], call[8]]);
    const chunkCalls = allCalls.filter(([, limit]) => limit === ALL_ROWS_CHUNK);
    expect(chunkCalls.map(([offset, limit]) => [offset, limit])).toEqual([
      [0, ALL_ROWS_CHUNK],
      [2, ALL_ROWS_CHUNK],
    ]);
    expect(allCalls.some(([, limit]) => limit === 0)).toBe(false);
    expect(allCalls[0]).toEqual([0, 500, null]);
    const allLoads = chunkCalls.map((call) => call[2]);
    expect(typeof allLoads[0]).toBe("string");
    expect(allLoads[1]).toBe(allLoads[0]);
    expect(screen.getByText("1-3 of 3")).toBeVisible();
    expect(screen.getByRole("button", { name: "Next Page" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Page size" })).toHaveTextContent("All");
  });

  it("keeps MySQL executable comments out of All while allowing them inside string filters", async () => {
    backend.driver = "mysql";
    const calls: Array<{ filter: string | null; limit: number }> = [];
    backend.page.mockImplementation(
      (
        _r: unknown,
        _id: unknown,
        _s: unknown,
        _t: unknown,
        filter: string | null,
        _sort: unknown,
        offset: number,
        limit: number,
      ) => {
        calls.push({ filter, limit });
        if (limit === ALL_ROWS_CHUNK)
          return Promise.resolve({ status: "ok", data: tablePage([["2", "All"]], false, offset) });
        return Promise.resolve({ status: "ok", data: tablePage([["1", "Ann"]], false, offset) });
      },
    );
    await act(async () => {
      render(<TableEditor input={tableInput("source", "default", "users")} />);
    });
    await screen.findByRole("gridcell", { name: "Ann" });
    const where = screen.getByRole("textbox", { name: "WHERE filter" });
    fireEvent.change(where, { target: { value: "name = '/*! x */'" } });
    if (screen.queryByRole("listbox", { name: "SQL completion" })) fireEvent.keyDown(where, { key: "Escape" });
    await act(async () => fireEvent.keyDown(where, { key: "Enter" }));
    await vi.waitFor(() => expect(calls.some((c) => c.filter === "name = '/*! x */'" && c.limit === 500)).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
    expect(await screen.findByRole("gridcell", { name: "All" })).toBeVisible();
    expect(calls.some((c) => c.filter === "name = '/*! x */'" && c.limit === ALL_ROWS_CHUNK)).toBe(true);

    fireEvent.change(where, { target: { value: "id = 1 /*! ; DELETE FROM users */" } });
    if (screen.queryByRole("listbox", { name: "SQL completion" })) fireEvent.keyDown(where, { key: "Escape" });
    await act(async () => fireEvent.keyDown(where, { key: "Enter" }));
    await vi.waitFor(() =>
      expect(calls.some((c) => c.filter === "id = 1 /*! ; DELETE FROM users */" && c.limit === 500)).toBe(true),
    );
    expect(calls.some((c) => c.filter === "id = 1 /*! ; DELETE FROM users */" && c.limit === ALL_ROWS_CHUNK)).toBe(
      false,
    );
    expect(await screen.findByRole("gridcell", { name: "Ann" })).toBeVisible();
  });

  it("restores the finite page when All is cancelled before its first chunk and can be chosen again", async () => {
    let releaseFirstAll!: (value: unknown) => void;
    let allCalls = 0;
    let allLoad: string | null = null;
    backend.page.mockImplementation(
      (
        _r: unknown,
        _id: unknown,
        _s: unknown,
        _t: unknown,
        _f: unknown,
        _so: unknown,
        offset: number,
        limit: number,
        load: string | null,
      ) => {
        if (limit === ALL_ROWS_CHUNK) {
          allCalls++;
          allLoad ??= load;
          if (allCalls === 1) return new Promise((resolve) => (releaseFirstAll = resolve));
          return Promise.resolve({ status: "ok", data: tablePage([["3", "Cat"]], false, offset) });
        }
        return Promise.resolve({ status: "ok", data: tablePage([["1", "Ann"]], false) });
      },
    );
    await act(async () => {
      render(<TableEditor input={tableInput("source", "default", "users")} />);
    });
    await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
    await vi.waitFor(() => expect(allCalls).toBe(1));
    expect(screen.getByRole("button", { name: "Cancel Running Statements" })).toBeEnabled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel Running Statements" })));
    expect(screen.getByRole("button", { name: "Cancel Running Statements" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reload Page" })).toBeEnabled();
    expect(backend.releaseCursor).toHaveBeenCalledWith(allLoad);
    expect(await screen.findByRole("gridcell", { name: "Ann" })).toBeVisible();
    releaseFirstAll({
      status: "ok",
      data: tablePage([["9", "Stale"]], false),
    });
    await act(async () => {});
    expect(screen.queryByRole("gridcell", { name: "Stale" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
    expect(await screen.findByRole("gridcell", { name: "Cat" })).toBeVisible();
    expect(allCalls).toBe(2);
  });

  it("exits a persisted cold-open All when cancelled before its first chunk", async () => {
    const pendingAll: Array<(value: unknown) => void> = [];
    backend.page.mockImplementation(
      (
        _r: unknown,
        _id: unknown,
        _s: unknown,
        _t: unknown,
        _f: unknown,
        _so: unknown,
        offset: number,
        limit: number,
      ) => {
        if (limit === ALL_ROWS_CHUNK) return new Promise((resolve) => pendingAll.push(resolve));
        return Promise.resolve({ status: "ok", data: tablePage([["1", "Ann"]], false, offset) });
      },
    );
    const input = tableInput("source", "default", "users");
    let first!: ReturnType<typeof render>;
    await act(async () => {
      first = render(<TableEditor input={input} />);
    });
    await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
    await vi.waitFor(() => expect(pendingAll).toHaveLength(1));
    // The table view state remembers limit=All; mounting again is a cold open with no loaded page.
    await act(async () => first.unmount());
    await act(async () => {
      render(<TableEditor input={input} />);
    });
    await vi.waitFor(() => expect(pendingAll).toHaveLength(2));
    expect(screen.getByRole("button", { name: "Cancel Running Statements" })).toBeEnabled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel Running Statements" })));
    expect(screen.getByRole("button", { name: "Cancel Running Statements" })).toBeDisabled();
    expect(await screen.findByRole("gridcell", { name: "Ann" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Reload Page" })).toBeEnabled();
    expect(backend.page.mock.calls.at(-1)?.[7]).toBe(500);
    expect(backend.page.mock.calls.at(-1)?.[8]).toBeNull();
    await act(async () => {
      for (const release of pendingAll) release({ status: "ok", data: tablePage([["9", "Stale"]], false) });
    });
    expect(screen.queryByRole("gridcell", { name: "Stale" })).toBeNull();
  });

  it("restores the old All filter and order when changing WHERE or ORDER then cancelling", async () => {
    let pendingFilter: (() => void) | null = null;
    backend.page.mockImplementation(
      (
        _r: unknown,
        _id: unknown,
        _s: unknown,
        _t: unknown,
        filter: unknown,
        sort: unknown,
        offset: number,
        limit: number,
      ) => {
        if (limit === ALL_ROWS_CHUNK) {
          if ((filter && filter !== "") || (Array.isArray(sort) && sort.length > 0))
            return new Promise((resolve) => {
              pendingFilter = () => resolve({ status: "ok", data: tablePage([["8", "Filtered"]], false, offset) });
            });
          return Promise.resolve({
            status: "ok",
            data: tablePage(
              [
                ["1", "Ann"],
                ["2", "Bob"],
              ],
              false,
              offset,
            ),
          });
        }
        return Promise.resolve({ status: "ok", data: tablePage([["1", "Ann"]], false, offset) });
      },
    );
    await act(async () => {
      render(<TableEditor input={tableInput("source", "default", "users")} />);
    });
    await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
    expect(await screen.findByRole("gridcell", { name: "Bob" })).toBeVisible();

    const where = screen.getByRole("textbox", { name: "WHERE filter" });
    fireEvent.change(where, { target: { value: "id > 1" } });
    if (screen.queryByRole("listbox", { name: "SQL completion" })) fireEvent.keyDown(where, { key: "Escape" });
    await act(async () => fireEvent.keyDown(where, { key: "Enter" }));
    await vi.waitFor(() => expect(pendingFilter).not.toBeNull());
    expect(screen.getByRole("button", { name: "Cancel Running Statements" })).toBeEnabled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel Running Statements" })));
    expect(screen.getByRole("textbox", { name: "WHERE filter" })).toHaveValue("");
    expect(screen.getByRole("gridcell", { name: "Ann" })).toBeVisible();
    expect(screen.queryByRole("gridcell", { name: "Filtered" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reload Page" })).toBeEnabled();

    const order = screen.getByRole("textbox", { name: "ORDER BY" });
    fireEvent.change(order, { target: { value: "name" } });
    if (screen.queryByRole("listbox", { name: "SQL completion" })) fireEvent.keyDown(order, { key: "Escape" });
    await act(async () => fireEvent.keyDown(order, { key: "Enter" }));
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Cancel Running Statements" })).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel Running Statements" })));
    expect(screen.getByRole("textbox", { name: "ORDER BY" })).toHaveValue("");
    expect(screen.getByRole("gridcell", { name: "Bob" })).toBeVisible();
    expect(screen.queryByRole("gridcell", { name: "Filtered" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reload Page" })).toBeEnabled();
  });

  it("restores the old All filter and order when a new filter fails on its first chunk", async () => {
    backend.page.mockImplementation(
      (
        _r: unknown,
        _id: unknown,
        _s: unknown,
        _t: unknown,
        filter: unknown,
        sort: unknown,
        offset: number,
        limit: number,
      ) => {
        if (limit === ALL_ROWS_CHUNK) {
          if ((filter && filter !== "") || (Array.isArray(sort) && sort.length > 0))
            return Promise.resolve({ status: "error", error: { kind: "invalid", message: "boom", data: null } });
          return Promise.resolve({
            status: "ok",
            data: tablePage(
              [
                ["1", "Ann"],
                ["2", "Bob"],
              ],
              false,
              offset,
            ),
          });
        }
        return Promise.resolve({ status: "ok", data: tablePage([["1", "Ann"]], false, offset) });
      },
    );
    await act(async () => {
      render(<TableEditor input={tableInput("source", "default", "users")} />);
    });
    await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
    expect(await screen.findByRole("gridcell", { name: "Bob" })).toBeVisible();

    const where = screen.getByRole("textbox", { name: "WHERE filter" });
    fireEvent.change(where, { target: { value: "id > 1" } });
    if (screen.queryByRole("listbox", { name: "SQL completion" })) fireEvent.keyDown(where, { key: "Escape" });
    await act(async () => fireEvent.keyDown(where, { key: "Enter" }));
    await vi.waitFor(() => expect(screen.getByRole("textbox", { name: "WHERE filter" })).toHaveValue(""));
    expect(screen.getByRole("gridcell", { name: "Ann" })).toBeVisible();
    expect(screen.getByRole("gridcell", { name: "Bob" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Reload Page" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Cancel Running Statements" })).toBeDisabled();
  });

  describe("failing before the first chunk", () => {
    const previousNotifications = notifications();
    const notify = vi.fn();
    const failure = (kind: string, message: string) => ({ status: "error", error: { kind, message, data: null } });
    let allAnswer: unknown;
    const cells = () => screen.getAllByRole("gridcell").map((cell) => cell.textContent);
    const reports = () => notify.mock.calls.map(([n]) => [n.level, n.title, n.body]);
    const open = () => act(async () => void render(<TableEditor input={tableInput("source", "default", "users")} />));
    const chooseAll = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Page size" }));
      await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
    };
    const press = (name: string) => act(async () => fireEvent.click(screen.getByRole("button", { name })));
    const reload = () => press("Reload Page");
    const balloons = () =>
      useNotifications
        .getState()
        .items.filter((item) => item.balloon)
        .map((item) => item.title);

    beforeEach(() => {
      notify.mockClear();
      provideNotificationService({ notify });
      const rows = [
        ["1", "Ann"],
        ["2", "Bob"],
      ];
      allAnswer = { status: "ok", data: tablePage(rows, false) };
      backend.page.mockImplementation((...args: unknown[]) =>
        Promise.resolve(
          args[7] === ALL_ROWS_CHUNK ? allAnswer : { status: "ok", data: tablePage(rows.slice(0, 1), false) },
        ),
      );
    });
    afterEach(() => {
      provideNotificationService(previousNotifications);
      clearNotifications();
    });

    it("reports a failed reload and keeps the rows, but says nothing of a cancelled one", async () => {
      await open();
      await chooseAll();
      expect(cells()).toEqual(["1", "Ann", "2", "Bob"]);

      allAnswer = failure("cancelled", "Cancelled");
      await reload();
      expect(reports()).toEqual([]);
      expect(cells()).toEqual(["1", "Ann", "2", "Bob"]);

      allAnswer = failure("database", "connection reset");
      await reload();
      expect(reports()).toEqual([["error", "Cannot load all rows of users", "connection reset"]]);
      expect(cells()).toEqual(["1", "Ann", "2", "Bob"]);
    });

    it("reports a failed switch to All and keeps the page", async () => {
      await open();
      allAnswer = failure("database", "connection reset");
      await chooseAll();
      expect(reports()).toEqual([["error", "Cannot load all rows of users", "connection reset"]]);
      expect(cells()).toEqual(["1", "Ann"]);
    });

    it("takes the balloon away once the table loads again, a page or all rows", async () => {
      provideNotificationService(notificationServiceImpl);
      const loaded = allAnswer;
      await open();
      allAnswer = failure("database", "connection reset");
      await chooseAll();
      expect(balloons()).toEqual(["Cannot load all rows of users"]);
      await reload();
      expect(balloons()).toEqual([]);

      await chooseAll();
      expect(balloons()).toEqual(["Cannot load all rows of users"]);
      allAnswer = loaded;
      await chooseAll();
      expect(cells()).toEqual(["1", "Ann", "2", "Bob"]);
      expect(balloons()).toEqual([]);
    });

    it("keeps the balloon over the page a tab opened on All falls back to", async () => {
      provideNotificationService(notificationServiceImpl);
      await open();
      await chooseAll();
      cleanup();
      allAnswer = failure("database", "connection reset");
      await open();
      expect(cells()).toEqual(["1", "Ann"]);
      expect(balloons()).toEqual(["Cannot load all rows of users"]);
    });

    it.each([
      ["was stopped", () => press("Cancel Running Statements")],
      ["belongs to a closed tab", async () => cleanup()],
    ])("says nothing when a load that %s fails", async (_name, end) => {
      await open();
      await chooseAll();
      let answer!: (value: unknown) => void;
      allAnswer = new Promise((resolve) => (answer = resolve));
      await reload();
      await end();
      await act(async () => answer(failure("database", "connection reset")));
      expect(reports()).toEqual([]);
    });
  });

  it("disables editing, submit, revert and reload after the first chunk while All is still loading", async () => {
    const uninstall = installTableEditorFocus();
    try {
      let releaseSecond!: (value: unknown) => void;
      let allCalls = 0;
      backend.page.mockImplementation(
        (
          _r: unknown,
          _id: unknown,
          _s: unknown,
          _t: unknown,
          _f: unknown,
          _so: unknown,
          offset: number,
          limit: number,
        ) => {
          if (limit === ALL_ROWS_CHUNK) {
            allCalls++;
            if (allCalls === 1)
              return Promise.resolve({
                status: "ok",
                data: tablePage(
                  [
                    ["1", "Ann"],
                    ["2", "Bob"],
                  ],
                  true,
                  offset,
                ),
              });
            return new Promise((resolve) => (releaseSecond = resolve));
          }
          return Promise.resolve({ status: "ok", data: tablePage([["1", "Ann"]], true, offset) });
        },
      );
      await act(async () => {
        render(<TableEditor input={tableInput("source", "default", "users")} />);
      });
      await screen.findByRole("gridcell", { name: "Ann" });
      act(() => screen.getByRole("grid").focus());
      fireEvent.click(screen.getByRole("button", { name: "Page size" }));
      await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
      expect(await screen.findByRole("gridcell", { name: "Bob" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Cancel Running Statements" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Add Row" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Revert" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Reload Page" })).toBeDisabled();
      expect(activeTableEditor()!.commands!.reload!.enabled([])).toBe(false);
      expect(activeTableEditor()!.commands!.addRow!.enabled([])).toBe(false);
      fireEvent.doubleClick(screen.getByRole("gridcell", { name: "Ann" }));
      expect(screen.queryByRole("textbox", { name: "Edit name" })).toBeNull();
      await act(async () => {
        releaseSecond({ status: "ok", data: tablePage([["3", "Cat"]], false, 2) });
      });
      expect(await screen.findByRole("gridcell", { name: "Cat" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Add Row" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Reload Page" })).toBeEnabled();
      fireEvent.doubleClick(screen.getByRole("gridcell", { name: "Ann" }));
      expect(screen.getByRole("textbox", { name: "Edit name" })).toBeVisible();
    } finally {
      uninstall();
    }
  });

  it("disables All for drivers without cursor support and falls back a remembered All to a finite page", async () => {
    backend.driver = "postgres";
    backend.page.mockImplementation(
      (
        _r: unknown,
        _id: unknown,
        _s: unknown,
        _t: unknown,
        _f: unknown,
        _so: unknown,
        offset: number,
        _limit: number,
      ) => Promise.resolve({ status: "ok", data: tablePage([["1", "Ann"]], false, offset) }),
    );
    const input = tableInput("source", "default", "users");
    let first!: ReturnType<typeof render>;
    await act(async () => {
      first = render(<TableEditor input={input} />);
    });
    await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
    await screen.findByText("1-1 of 1");
    await act(async () => first.unmount());

    backend.driver = "oracle";
    backend.page.mockClear();
    await act(async () => {
      render(<TableEditor input={input} />);
    });
    expect(await screen.findByRole("gridcell", { name: "Ann" })).toBeVisible();
    expect(backend.page.mock.calls.at(-1)?.[7]).toBe(500);
    expect(backend.page.mock.calls.at(-1)?.[8]).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
    expect(backend.page.mock.calls.at(-1)?.[7]).toBe(500);
    expect(backend.page.mock.calls.at(-1)?.[8]).toBeNull();
  });

  it("drops a late chunk after the table input changes", async () => {
    let releaseStale!: (value: unknown) => void;
    let staleAll = false;
    let staleRequest!: number;
    let staleLoad = "";
    backend.page.mockImplementation(
      (
        request: number,
        _id: unknown,
        _s: unknown,
        table: unknown,
        _f: unknown,
        _so: unknown,
        offset: number,
        limit: number,
        load: string | null,
      ) => {
        if (limit === ALL_ROWS_CHUNK && table === "users" && !staleAll) {
          staleAll = true;
          staleRequest = request;
          staleLoad = load!;
          return new Promise((resolve) => (releaseStale = resolve));
        }
        if (limit === ALL_ROWS_CHUNK)
          return Promise.resolve({ status: "ok", data: tablePage([["2", "New"]], false, offset) });
        return Promise.resolve({ status: "ok", data: tablePage([["1", "Ann"]], true) });
      },
    );
    let rendered!: ReturnType<typeof render>;
    await act(async () => {
      rendered = render(<TableEditor input={tableInput("source", "default", "users")} />);
    });
    await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
    await vi.waitFor(() => expect(staleAll).toBe(true));
    backend.releaseCursor.mockClear();
    backend.cancel.mockClear();
    await act(async () => {
      rendered.rerender(<TableEditor input={tableInput("source", "default", "orders")} />);
    });
    expect(await screen.findByRole("gridcell", { name: "New" })).toBeVisible();
    expect(backend.cancel).toHaveBeenCalledWith(staleRequest);
    expect(backend.releaseCursor).toHaveBeenCalledWith(staleLoad);
    releaseStale({
      status: "ok",
      data: tablePage([["9", "Stale"]], false),
    });
    await act(async () => {});
    expect(screen.queryByRole("gridcell", { name: "Stale" })).toBeNull();
    expect(screen.getByRole("gridcell", { name: "New" })).toBeVisible();
  });

  it("cancels and releases the All cursor when leaving the table view before the first chunk", async () => {
    backend.driver = "postgres";
    let pendingFirst: { request: number; load: string; resolve: (value: unknown) => void } | null = null;
    backend.page.mockImplementation(
      (
        request: number,
        _id: unknown,
        _s: unknown,
        _t: unknown,
        _f: unknown,
        _so: unknown,
        offset: number,
        limit: number,
        load: string | null,
      ) => {
        if (limit === ALL_ROWS_CHUNK) {
          return new Promise((resolve) => {
            pendingFirst = { request, load: load!, resolve };
          });
        }
        return Promise.resolve({ status: "ok", data: tablePage([["1", "Ann"]], false, offset) });
      },
    );
    let rendered!: ReturnType<typeof render>;
    await act(async () => {
      rendered = render(<TableEditor input={tableInput("source", "default", "users")} />);
    });
    await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    backend.releaseCursor.mockClear();
    backend.cancel.mockClear();
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
    await vi.waitFor(() => expect(pendingFirst).not.toBeNull());
    expect(screen.getByRole("button", { name: "Cancel Running Statements" })).toBeEnabled();
    await act(async () => {
      rendered.unmount();
    });
    expect(backend.cancel).toHaveBeenCalledWith(pendingFirst!.request);
    expect(backend.releaseCursor).toHaveBeenCalledWith(pendingFirst!.load);
    await act(async () => {
      pendingFirst!.resolve({ status: "ok", data: tablePage([["9", "Stale"]], false) });
    });
    expect(backend.page.mock.calls.filter((call) => call[7] === ALL_ROWS_CHUNK)).toHaveLength(1);
  });

  it("cancels and releases the All cursor when leaving the table view during a continuation chunk", async () => {
    backend.driver = "postgres";
    let pendingSecond: { request: number; load: string; resolve: (value: unknown) => void } | null = null;
    const loadIds: string[] = [];
    backend.page.mockImplementation(
      (
        request: number,
        _id: unknown,
        _s: unknown,
        _t: unknown,
        _f: unknown,
        _so: unknown,
        offset: number,
        limit: number,
        load: string | null,
      ) => {
        if (limit === ALL_ROWS_CHUNK) {
          loadIds.push(load!);
          if (offset === 0) return Promise.resolve({ status: "ok", data: tablePage([["1", "Ann"]], true, offset) });
          return new Promise((resolve) => {
            pendingSecond = { request, load: load!, resolve };
          });
        }
        return Promise.resolve({ status: "ok", data: tablePage([["1", "Ann"]], false, offset) });
      },
    );
    let rendered!: ReturnType<typeof render>;
    await act(async () => {
      rendered = render(<TableEditor input={tableInput("source", "default", "users")} />);
    });
    await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.click(screen.getByRole("button", { name: "Page size" }));
    backend.releaseCursor.mockClear();
    backend.cancel.mockClear();
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "All" })));
    await vi.waitFor(() => expect(pendingSecond).not.toBeNull());
    expect(await screen.findByRole("gridcell", { name: "Ann" })).toBeVisible();
    expect(pendingSecond!.load).toBe(loadIds[0]);
    await act(async () => {
      rendered.unmount();
    });
    expect(backend.cancel).toHaveBeenCalledWith(pendingSecond!.request);
    expect(backend.releaseCursor).toHaveBeenCalledWith(loadIds[0]);
    await act(async () => {
      pendingSecond!.resolve({ status: "ok", data: tablePage([["2", "Stale"]], false, 1) });
    });
    expect(backend.page.mock.calls.filter((call) => call[7] === ALL_ROWS_CHUNK)).toHaveLength(2);
  });
});

describe("cancel running statements", () => {
  const input = tableInput("source", "public", "users");
  const CANCEL = "db.cancelRunningStatements";
  const stop = vi.fn();
  const disconnect = vi.fn();
  const notify = vi.fn();
  const previousNotifications = notifications();
  let teardown: Array<() => void> = [];
  const button = (name: string) => screen.getByRole("button", { name });
  const enabled = () => isActionEnabled(getAction(CANCEL)!);
  let tabId = "";
  const editor = (tab: string) => (
    <EditorTabIdProvider value={tab}>
      <TableEditor input={input} />
    </EditorTabIdProvider>
  );
  const open = () => act(async () => void render(editor(tabId)));
  const pressStop = () =>
    act(async () => void fireEvent.keyDown(document.body, { key: "F2", code: "F2", metaKey: true }));
  const filter = async (text: string) => {
    const where = screen.getByRole("textbox", { name: "WHERE filter" });
    fireEvent.change(where, { target: { value: text } });
    if (screen.queryByRole("listbox", { name: "SQL completion" })) fireEvent.keyDown(where, { key: "Escape" });
    await act(async () => fireEvent.keyDown(where, { key: "Enter" }));
  };
  const cancelled = { status: "error", error: { kind: "cancelled", message: "Cancelled", data: null } };
  const held = new Map<number, (answer: unknown) => void>();
  /** The next page request stays open until it is cancelled, as in the backend; returns its request id. */
  const holdNextPage = () => {
    let request: number | undefined;
    backend.page.mockImplementationOnce((id: number) => {
      request = id;
      return new Promise((resolve) => held.set(id, resolve));
    });
    return () => request;
  };

  beforeEach(() => {
    backend.driver = "postgres";
    backend.cancel.mockReset().mockImplementation(async (id: number) => {
      held.get(id)?.(cancelled);
      return { status: "ok", data: null };
    });
    for (const spy of [stop, disconnect, notify]) spy.mockClear();
    const tabs = initialTabsState();
    const opened = openTab(tabs, tabs.activePane, input);
    tabId = opened.tabId;
    useTabs.setState(opened.state, true);
    provideNotificationService({ notify });
    teardown = [
      activate(),
      registerAction({ id: "run.stop", title: "Stop", when: "projectOpen", run: stop }),
      installKeyboardDispatcher(),
    ];
    // The registered Deactivate with its own conditions; only what it does is replaced.
    teardown.push(registerAction({ ...getAction("db.disconnect")!, run: disconnect }));
    setContext("projectOpen", true);
    setContext("editorAreaFocus", true);
  });
  afterEach(() => {
    teardown.reverse().forEach((off) => off());
    provideEditorService(undefined);
    provideNotificationService(previousNotifications);
    for (const key of ["projectOpen", "editorAreaFocus", "databaseViewFocus"]) clearContext(key);
    useDatabase.setState({ running: {} });
    useTabs.setState(initialTabsState(), true);
  });

  it("cancels a filter's page load with Stop's shortcut and shows the earlier rows again", async () => {
    await open();
    await screen.findByRole("gridcell", { name: "Ann" });
    expect(button("Cancel Running Statements")).toBeDisabled();
    expect(enabled()).toBe(false);

    const request = holdNextPage();
    await filter("id > 1");
    expect(button("Cancel Running Statements")).toBeEnabled();
    expect(enabled()).toBe(true);
    await pressStop();

    expect(backend.cancel.mock.calls).toEqual([[request()]]);
    expect(stop).toHaveBeenCalledTimes(0);
    expect(notify).toHaveBeenCalledTimes(0);
    expect(screen.getByRole("gridcell", { name: "Ann" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "WHERE filter" })).toHaveValue("");
    expect(button("Cancel Running Statements")).toBeDisabled();
    expect(enabled()).toBe(false);
  });

  it("leaves the shortcut to Stop and Deactivate where they had it", async () => {
    await open();
    await screen.findByRole("gridcell", { name: "Ann" });
    // In the table with nothing running.
    await pressStop();
    expect([stop.mock.calls.length, disconnect.mock.calls.length]).toEqual([1, 0]);

    // Outside the editor while the table loads: any other part of the window, then the Database tree.
    holdNextPage();
    await act(async () => fireEvent.click(button("Reload Page")));
    setContext("editorAreaFocus", false);
    await pressStop();
    expect([stop.mock.calls.length, disconnect.mock.calls.length]).toEqual([2, 0]);
    setContext("databaseViewFocus", true);
    await pressStop();
    expect([stop.mock.calls.length, disconnect.mock.calls.length]).toEqual([2, 1]);
    expect(backend.cancel).toHaveBeenCalledTimes(0);
  });

  it("cancels the statements of the console in front, or of the one its toolbar names", async () => {
    provideEditorService({
      activeInput: () => ({ kind: "file", key: "front.sql", path: "front.sql" }),
    } as unknown as EditorService);
    useDatabase.setState({ running: { "front.sql": 71, "split.sql": 72 } });
    await pressStop();
    await act(async () => void executeAction(CANCEL, "split.sql"));
    expect(backend.cancel.mock.calls).toEqual([[71], [72]]);
    expect(stop).toHaveBeenCalledTimes(0);

    useDatabase.setState({ running: {} });
    expect(enabled()).toBe(false);
  });

  it("cancels only the load of its own split, and leaves the shortcut to Stop in an idle one", async () => {
    const left = useTabs.getState().activePane;
    const split = splitPane(useTabs.getState(), left, "row");
    await act(async () => void render(<div data-testid="left">{editor(tabId)}</div>));
    await act(
      async () => void render(<div data-testid="right">{editor(split.state.panes[split.paneId]!.active!)}</div>),
    );
    const inSplit = (side: string, name: string) => within(screen.getByTestId(side)).getByRole("button", { name });
    const leftLoad = holdNextPage();
    await act(async () => fireEvent.click(inSplit("left", "Reload Page")));

    useTabs.setState(split.state, true);
    await pressStop();
    expect([stop.mock.calls.length, backend.cancel.mock.calls.length]).toEqual([1, 0]);

    const rightLoad = holdNextPage();
    await act(async () => fireEvent.click(inSplit("right", "Reload Page")));
    await act(async () => fireEvent.click(inSplit("right", "Cancel Running Statements")));
    expect(backend.cancel.mock.calls).toEqual([[rightLoad()]]);
    expect(inSplit("left", "Cancel Running Statements")).toBeEnabled();

    useTabs.setState(setActivePane(split.state, left), true);
    await pressStop();
    expect(backend.cancel.mock.calls).toEqual([[rightLoad()], [leftLoad()]]);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("shows the earlier rows and the typed filter when something else cancels a reload", async () => {
    await open();
    await screen.findByRole("gridcell", { name: "Ann" });
    const where = screen.getByRole("textbox", { name: "WHERE filter" });
    fireEvent.change(where, { target: { value: "name = 'draft'" } });
    // Deactivate and Refresh end a load this way.
    backend.page.mockResolvedValueOnce(cancelled);
    await act(async () => fireEvent.click(button("Reload Page")));
    expect(button("Reload Page")).toBeEnabled();
    expect(button("Cancel Running Statements")).toBeDisabled();
    expect(screen.getByRole("gridcell", { name: "Ann" })).toBeVisible();
    expect(where).toHaveValue("name = 'draft'");
  });

  it("says a table's first load was cancelled and loads it on Reload Page", async () => {
    holdNextPage();
    await open();
    expect(screen.getByText("Loading…")).toBeVisible();
    await pressStop();
    expect(screen.getByText("Cancelled")).toBeVisible();
    await act(async () => fireEvent.click(button("Reload Page")));
    expect(screen.getByRole("gridcell", { name: "Ann" })).toBeVisible();
  });

  it("does not offer submitted edits again after the reload that follows them is cancelled or fails", async () => {
    backend.applyEdits.mockResolvedValue({ status: "ok", data: 1 });
    await open();
    await screen.findByRole("gridcell", { name: "Ann" });
    fireEvent.click(button("Add Row"));
    holdNextPage();
    await act(async () => fireEvent.click(button("Submit")));
    await pressStop();
    expect(button("Submit")).toBeDisabled();
    expect(button("Cancel Running Statements")).toBeDisabled();
    expect(screen.getByRole("gridcell", { name: "Ann" })).toBeVisible();

    fireEvent.click(button("Add Row"));
    backend.page.mockResolvedValueOnce({
      status: "error",
      error: { kind: "database", message: "connection lost", data: null },
    });
    await act(async () => fireEvent.click(button("Submit")));
    expect(screen.getByText("connection lost")).toBeVisible();
    expect(button("Submit")).toBeDisabled();
    expect(backend.applyEdits).toHaveBeenCalledTimes(2);
  });
});
