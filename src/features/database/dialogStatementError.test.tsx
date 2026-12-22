import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands } from "@/platform/ipc";
import { provideNotificationService, type NotificationService } from "@/workbench/contributions";
import { ObjectDialogs } from "./ObjectDialogs";
import { detailsKey, openDialog, useDatabase } from "./store";

const notify = vi.fn<NotificationService["notify"]>();
const column = (name: string, dataType: string) => ({
  name,
  dataType,
  nullable: true,
  default: null,
  primaryKey: false,
});

beforeEach(() => {
  notify.mockClear();
  provideNotificationService({ notify });
  useDatabase.setState({
    sources: [{ id: "shop", name: "Shop", driver: "postgres", options: { singleDatabase: true } }],
    connected: new Set(["shop"]),
    details: {
      [detailsKey("shop", "app", "orders")]: {
        status: "ok",
        value: { columns: [column("total", "integer")], indexes: [], foreignKeys: [], triggers: [] },
      },
    },
  });
  vi.spyOn(commands, "dbExecute").mockImplementation(async (_req, _id, statements) => ({
    status: "ok",
    data: [{ statement: statements[0]!, result: null, error: 'type "nonsense" does not exist' }],
  }));
  vi.spyOn(commands, "dbDisconnect").mockResolvedValue({ status: "ok", data: null } as never);
  vi.spyOn(commands, "dbCreateDatabase").mockResolvedValue({
    status: "error",
    error: { kind: "other", message: 'type "nonsense" does not exist' },
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  useDatabase.setState({ dialog: null, details: {}, sources: [], connected: new Set() });
});

describe("a dialog whose statement fails", () => {
  it("stays open and shows the error itself until its statements change", async () => {
    openDialog({ kind: "modifyTable", id: "shop", schema: "app", table: "orders" });
    render(<ObjectDialogs />);
    fireEvent.change(screen.getByLabelText("Data type"), { target: { value: "nonsense" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent('type "nonsense" does not exist');
    expect(alert).toHaveTextContent("[Shop] alter table app.orders");
    // A notification would be hidden behind the dialog.
    expect(notify).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Data type")).toHaveValue("nonsense");

    fireEvent.change(screen.getByLabelText("Data type"), { target: { value: "bigint" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reports the error in a notification when the dialog was closed meanwhile", async () => {
    let fail = () => {};
    vi.spyOn(commands, "dbExecute").mockImplementation(
      (_req, _id, statements) =>
        new Promise((resolve) => {
          fail = () =>
            resolve({ status: "ok", data: [{ statement: statements[0]!, result: null, error: "deadlock detected" }] });
        }),
    );
    openDialog({ kind: "truncate", id: "shop", schema: "app", table: "orders" });
    render(<ObjectDialogs />);
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(commands.dbExecute).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fail();
    await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.objectContaining({ body: "deadlock detected" })));
  });

  it.each([
    ["Rename", { kind: "rename", id: "shop", object: { kind: "table", schema: "app", name: "orders" } }, "Refactor"],
    ["Truncate", { kind: "truncate", id: "shop", schema: "app", table: "orders" }, "OK"],
    ["Rename Database", { kind: "renameDatabase", id: "shop", database: "orders" }, "Refactor"],
    ["New Database", { kind: "createDatabase", id: "shop" }, "OK"],
    ["New Schema", { kind: "createSchema", id: "shop" }, "OK"],
  ] as const)("shows the error in %s", async (_title, dialog, button) => {
    openDialog(dialog);
    render(<ObjectDialogs />);
    const field = screen.queryByRole("textbox", { name: /to:|Name:/ });
    if (field) fireEvent.change(field, { target: { value: "purchases" } });
    fireEvent.click(screen.getByRole("button", { name: button }));
    expect(await screen.findByRole("alert")).toHaveTextContent('type "nonsense" does not exist');
    expect(notify).not.toHaveBeenCalled();
  });
});
