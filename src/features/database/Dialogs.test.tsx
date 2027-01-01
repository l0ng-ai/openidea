import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DataSource } from "@/platform/ipc";

const backend = vi.hoisted(() => ({
  save: vi.fn(),
  password: vi.fn(),
  sshSecret: vi.fn(),
  sources: vi.fn(),
  connected: vi.fn(),
  applyEdits: vi.fn(),
  fileText: vi.fn(),
}));
vi.mock("@/platform/dialog", () => ({ open: async () => "/tmp/orders.csv" }));
vi.mock("@/platform/desktopFiles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/desktopFiles")>()),
  readDesktopText: backend.fileText,
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      dbSaveSources: backend.save,
      dbSetPassword: backend.password,
      dbSetSshSecret: backend.sshSecret,
      dbSources: backend.sources,
      dbConnected: backend.connected,
      dbApplyEdits: backend.applyEdits,
    },
  };
});
import { DatabaseDialogs } from "./Dialogs";
import { detailsKey, useDatabase } from "./store";

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const mysql: DataSource = { id: "my", name: "MySQL", driver: "mysql", user: "manage" };
const tunnelled: DataSource = {
  ...mysql,
  ssh: { enabled: true, host: "bastion", port: 22, user: "u", auth: "password", saveSecret: false },
} as DataSource;

function ask(kind: "password" | "sshSecret", source: DataSource) {
  const resolve = vi.fn();
  useDatabase.setState({
    sources: [source],
    dialog: kind === "password" ? { kind, source, resolve } : { kind, source, prompt: "password required", resolve },
  });
  render(<DatabaseDialogs />);
  return resolve;
}

function answer(secret: string) {
  fireEvent.change(document.querySelector("input[type=password]")!, { target: { value: secret } });
  fireEvent.click(screen.getByRole("checkbox", { name: "Save password" }));
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
}

beforeEach(() => {
  for (const m of Object.values(backend)) m.mockReset();
  backend.save.mockResolvedValue(ok(null));
  backend.password.mockResolvedValue(ok(null));
  backend.sshSecret.mockResolvedValue(ok(null));
  backend.sources.mockImplementation(async () => ok(backend.save.mock.calls.at(-1)?.[0] ?? [mysql]));
  backend.connected.mockResolvedValue(ok([]));
});

describe("connect-time secret prompts", () => {
  it("points PostgreSQL users to the password file option", () => {
    ask("password", { id: "pg", driver: "postgres" });
    expect(screen.getByText(/choose PostgreSQL password file/)).toBeVisible();
  });

  it("turns on the data source's Save password when it is ticked in the prompt", async () => {
    const resolve = ask("password", mysql);
    answer("secret");
    await waitFor(() => expect(resolve).toHaveBeenCalledWith(true));
    expect(backend.save).toHaveBeenCalledWith([{ ...mysql, savePassword: true }]);
    expect(backend.password).toHaveBeenCalledWith("my", "secret", true);
  });

  it("only stores the password when the setting already matches", async () => {
    const resolve = ask("password", { ...mysql, savePassword: true });
    fireEvent.change(document.querySelector("input[type=password]")!, { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(resolve).toHaveBeenCalledWith(true));
    expect(backend.save).not.toHaveBeenCalled();
    expect(backend.password).toHaveBeenCalledWith("my", "secret", true);
  });

  it("turns on the SSH tunnel's Save password of the data source's own SSH settings", async () => {
    const resolve = ask("sshSecret", tunnelled);
    answer("ssh-secret");
    await waitFor(() => expect(resolve).toHaveBeenCalledWith(true));
    expect(backend.save).toHaveBeenCalledWith([{ ...tunnelled, ssh: { ...tunnelled.ssh, saveSecret: true } }]);
    expect(backend.sshSecret).toHaveBeenCalledWith("my", "ssh-secret", true);
  });
});

it.each([
  ["with a header", "id,price,doubled,note\n3,8,16,new", false],
  ["without a header", "3,8,new", true],
])("imports a file %s into every column but the computed one", async (_name, text, headerless) => {
  const column = { dataType: "INT", nullable: true, default: null, primaryKey: false };
  backend.fileText.mockResolvedValue(text);
  backend.applyEdits.mockResolvedValue(ok(1));
  useDatabase.setState({
    sources: [{ id: "shop", driver: "sqlite" }],
    details: {
      [detailsKey("shop", "main", "orders")]: {
        status: "ok",
        value: {
          columns: [
            { ...column, name: "id", primaryKey: true },
            { ...column, name: "price" },
            { ...column, name: "doubled", generation: "computed" },
            { ...column, name: "note" },
          ],
          indexes: [],
          foreignKeys: [],
          triggers: [],
        },
      },
    },
    dialog: { kind: "import", id: "shop", schema: "main", table: "orders" },
  });
  render(<DatabaseDialogs />);
  fireEvent.click(await screen.findByRole("button", { name: "Choose File…" }));
  if (headerless) fireEvent.click(screen.getByRole("checkbox", { name: /First row is header/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Import 1 Rows" }));
  await waitFor(() =>
    expect(backend.applyEdits.mock.calls).toEqual([
      [
        "shop",
        "main",
        "orders",
        [
          {
            kind: "insert",
            values: [
              { column: "id", value: "3" },
              { column: "price", value: "8" },
              { column: "note", value: "new" },
            ],
          },
        ],
      ],
    ]),
  );
});
