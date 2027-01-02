import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IpcError, type DataSource, type DbJdbcDriver, type ProjectInfo } from "@/platform/ipc";
import { registerHostPathChooser } from "@/platform/choosePath";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { SourceDialog } from "./SourceDialog";
import { DatabaseDialogs } from "./Dialogs";
import { JdbcDriverProfiles } from "./JdbcDriverProfiles";
import { sourceIcon, sourceLabel } from "./model";
import { newMenu, nodeMenu } from "./treeMenu";
import { useDatabase } from "./store";

const backend = vi.hoisted(() => ({
  call: vi.fn(),
  saveSource: vi.fn(),
  pick: vi.fn(),
  pickNew: vi.fn(),
  confirm: vi.fn(),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const request =
    (name: string) =>
    (...args: unknown[]) => [name, ...args];
  return {
    ...real,
    isTauri: () => true,
    call: backend.call,
    commands: {
      ...real.commands,
      dbJdbcDrivers: request("list"),
      clipboardText: request("clipboard"),
      dbJdbcDriverClasses: request("classes"),
      dbApproveJdbcSource: request("approve"),
      dbApproveDucklakeSource: request("approveLake"),
      dbSaveJdbcDriver: request("save"),
      dbRemoveJdbcDriver: request("remove"),
      dbTest: request("test"),
      dbCreateDucklake: request("createLake"),
      dbAgentQueries: request("agentQueries"),
    },
  };
});
vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  saveSource: backend.saveSource,
}));
vi.mock("@/platform/dialog", () => ({ open: backend.pick, save: backend.pickNew }));
vi.mock("@/workbench/messages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/messages")>()),
  confirm: backend.confirm,
}));

const driver: DbJdbcDriver = {
  id: "example-driver",
  name: "Example JDBC",
  jars: ["/local/example-driver.jar", "/local/dependency.jar"],
  className: "org.example.jdbc.Driver",
  urlTemplate: "jdbc:example://<host>:<port>/<database>",
};

function select(label: string, option: string) {
  fireEvent.click(screen.getByRole("button", { name: label }));
  fireEvent.click(within(screen.getByRole("listbox")).getByText(option, { exact: true }));
}

beforeEach(() => {
  vi.clearAllMocks();
  backend.call.mockImplementation(async ([command]: [string]) =>
    command === "list" ? [driver] : command === "classes" ? [] : "Example database",
  );
  backend.saveSource.mockResolvedValue(undefined);
  backend.pick.mockResolvedValue(driver.jars);
  backend.pickNew.mockResolvedValue(null);
  backend.confirm.mockResolvedValue(false);
  useDatabase.setState({ sources: [], dialog: null, loaded: true });
  useProject.setState({ project: null });
});

describe("DuckDB data sources", () => {
  const duckdb: DbJdbcDriver = {
    id: "duckdb-driver",
    vendor: "duckdb",
    name: "DuckDB JDBC",
    jars: ["/local/duckdb_jdbc.jar"],
    className: "org.duckdb.DuckDBDriver",
    urlTemplate: "jdbc:duckdb:{file}",
  };
  const startDuckDb = () => {
    const dialog = render(<SourceDialog initial={null} />);
    select("Data source type", "DuckDB");
    return dialog;
  };

  it("tests and saves an existing DuckLake file read-only", async () => {
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [duckdb] : "DuckDB"));
    backend.pick.mockResolvedValueOnce("/tmp/warehouse.ducklake");
    startDuckDb();
    fireEvent.click(screen.getByRole("button", { name: "DuckLake" }));
    const catalog = screen.getByLabelText("Catalog file:");
    const testConnection = screen.getByRole("button", { name: "Test Connection" });
    fireEvent.change(catalog, { target: { value: "relative.ducklake" } });
    expect(testConnection).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Browse for DuckLake catalog" }));
    await waitFor(() => expect(catalog).toHaveValue("/tmp/warehouse.ducklake"));
    expect(backend.pick).toHaveBeenCalledWith(expect.objectContaining({ directory: false, multiple: false }));
    expect(screen.queryByLabelText("User:")).toBeNull();
    expect(screen.queryByLabelText("Password:")).toBeNull();
    expect(screen.queryByRole("tab", { name: "Advanced" })).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Options" }));
    expect(screen.getByRole("checkbox", { name: "Read-only" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Read-only" })).toBeDisabled();
    fireEvent.click(testConnection);
    const source = expect.objectContaining({
      driver: "jdbc",
      vendor: "duckdb",
      jdbcDriver: duckdb.id,
      url: "jdbc:duckdb:",
      readOnly: true,
      user: "",
      savePassword: false,
      properties: [],
      duckLake: { kind: "file", value: "/tmp/warehouse.ducklake", dataPath: null },
    });
    await waitFor(() => expect(backend.call).toHaveBeenCalledWith(["test", source, null, null]));
    const save = screen.getByRole("button", { name: "OK" });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await waitFor(() => expect(backend.saveSource).toHaveBeenCalledWith(source, null, undefined));
    expect(backend.call).toHaveBeenCalledWith(["approveLake", source]);
    expect(backend.call.mock.calls.map(([request]) => request[0])).not.toContain("createLake");
  });

  it.each([
    {
      global: false,
      kind: "protocol" as const,
      message: "command db_approve_ducklake_source is not available remotely",
      expected: "Update the remote OpenIDEA server to save DuckLake data sources.",
    },
    {
      global: true,
      kind: "protocol" as const,
      message: "command db_approve_ducklake_source is not available remotely",
      expected: "Update the remote OpenIDEA server to save DuckLake data sources.",
    },
    {
      global: false,
      kind: "invalidInput" as const,
      message: "DuckLake requires a valid catalog file",
      expected: "DuckLake requires a valid catalog file",
    },
  ])("stops before saving a DuckLake when $kind approval fails (global=$global)", async (entry) => {
    backend.call.mockImplementation(async ([op]) => {
      if (op === "approveLake") throw new IpcError({ kind: entry.kind, message: entry.message });
      return op === "list" ? [duckdb] : undefined;
    });
    render(
      <SourceDialog
        initial={{
          driver: "jdbc",
          vendor: "duckdb",
          jdbcDriver: duckdb.id,
          url: "jdbc:duckdb:",
          duckLake: { kind: "file", value: "/tmp/warehouse.ducklake" },
          global: entry.global,
        }}
      />,
    );
    const save = screen.getByRole("button", { name: "OK" });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    expect(await screen.findByText(entry.expected)).toBeVisible();
    expect(backend.call.mock.calls.map(([request]) => request[0])).toEqual(["list", "approveLake"]);
    expect(backend.saveSource).not.toHaveBeenCalled();
  });

  it("restores the Lake secret and restricts data directory overrides to host paths", async () => {
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [duckdb] : "DuckDB"));
    backend.pick.mockResolvedValueOnce("/tmp/lake-data");
    render(
      <SourceDialog
        initial={{
          driver: "jdbc",
          vendor: "duckdb",
          jdbcDriver: duckdb.id,
          duckLake: { kind: "secret", value: "warehouse_catalog" },
          url: "jdbc:duckdb:",
          user: "old-user",
          savePassword: true,
          properties: [{ name: "threads", value: "4" }],
          options: { startupScript: "setup.sql", defaultSchema: "old_schema", timeZone: "UTC", transaction: "manual" },
        }}
        presetPassword="synthetic-old-password"
      />,
    );
    expect(screen.getByRole("button", { name: "DuckLake", pressed: true })).toBeVisible();
    const secret = screen.getByLabelText("Secret name:");
    expect(secret).toHaveValue("warehouse_catalog");
    const testConnection = screen.getByRole("button", { name: "Test Connection" });
    await waitFor(() => expect(testConnection).toBeEnabled());
    fireEvent.change(secret, { target: { value: "postgres:dbname=example" } });
    expect(testConnection).toBeDisabled();
    fireEvent.change(secret, { target: { value: "warehouse_catalog" } });
    const dataDirectory = screen.getByLabelText("Data directory:");
    fireEvent.change(dataDirectory, { target: { value: "s3://example/data" } });
    expect(testConnection).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Browse for DuckLake data directory" }));
    await waitFor(() => expect(dataDirectory).toHaveValue("/tmp/lake-data"));
    expect(backend.pick).toHaveBeenCalledWith(expect.objectContaining({ directory: true, multiple: false }));
    fireEvent.click(testConnection);
    await waitFor(() =>
      expect(backend.call).toHaveBeenCalledWith([
        "test",
        expect.objectContaining({
          readOnly: true,
          user: "",
          savePassword: false,
          properties: [],
          options: expect.objectContaining({ startupScript: "", defaultSchema: "", timeZone: "", transaction: "auto" }),
          duckLake: { kind: "secret", value: "warehouse_catalog", dataPath: "/tmp/lake-data" },
        }),
        null,
        null,
      ]),
    );
  });

  it("creates a new DuckLake only after a separate confirmation", async () => {
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [duckdb] : undefined));
    backend.pickNew.mockResolvedValue("/tmp/new-lake");
    startDuckDb();
    fireEvent.click(screen.getByRole("button", { name: "DuckLake" }));
    const create = screen.getByRole("button", { name: "Create New DuckLake…" });
    await waitFor(() => expect(create).toBeEnabled());
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
    fireEvent.click(create);
    await waitFor(() => expect(backend.confirm).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(create).toBeEnabled());
    expect(backend.confirm).toHaveBeenCalledWith({
      title: "Create New DuckLake",
      message: "Create a DuckLake in '/tmp/new-lake'? The directory must not already exist.",
      ok: "Create",
    });
    expect(backend.call.mock.calls.map(([request]) => request[0])).not.toContain("createLake");

    backend.confirm.mockResolvedValueOnce(true);
    fireEvent.click(create);
    await waitFor(() => expect(backend.call).toHaveBeenCalledWith(["createLake", duckdb.id, "/tmp/new-lake"]));
    expect(await screen.findByText("DuckLake created. The data source opens it read-only.")).toBeVisible();
    expect(screen.getByLabelText("Catalog file:")).toHaveValue("/tmp/new-lake/catalog.ducklake");
    const ops = backend.call.mock.calls.map(([request]) => request[0]);
    expect(ops.filter((op) => op === "createLake")).toHaveLength(1);
    expect(ops).not.toContain("test");
    expect(backend.saveSource).not.toHaveBeenCalled();
  });

  it("browses DuckLake paths on the database host in a remote window", async () => {
    const choose = vi
      .fn()
      .mockResolvedValueOnce(["/srv/project/catalog.ducklake"])
      .mockResolvedValueOnce(["/srv/project/data"])
      .mockResolvedValueOnce(["/srv/project/new-lake"]);
    const unregister = registerHostPathChooser(choose);
    useRemote.setState({ session: { root: "/srv/project", os: "linux", commands: [] } as never });
    useProject.setState({ project: { root: "/srv/project" } as ProjectInfo });
    try {
      backend.call.mockImplementation(async ([op]) => (op === "list" ? [duckdb] : "OK"));
      startDuckDb();
      fireEvent.click(screen.getByRole("button", { name: "DuckLake" }));
      fireEvent.click(screen.getByRole("button", { name: "Browse for DuckLake catalog" }));
      await waitFor(() => expect(screen.getByLabelText("Catalog file:")).toHaveValue("/srv/project/catalog.ducklake"));
      fireEvent.click(screen.getByRole("button", { name: "Browse for DuckLake data directory" }));
      await waitFor(() => expect(screen.getByLabelText("Data directory:")).toHaveValue("/srv/project/data"));
      fireEvent.click(screen.getByRole("button", { name: "Create New DuckLake…" }));
      await waitFor(() => expect(backend.confirm).toHaveBeenCalled());
      expect(choose).toHaveBeenNthCalledWith(1, expect.objectContaining({ directory: false }));
      expect(choose).toHaveBeenNthCalledWith(2, expect.objectContaining({ directory: true }));
      expect(choose).toHaveBeenNthCalledWith(3, expect.objectContaining({ save: true }));
      expect(backend.pick).not.toHaveBeenCalled();
      expect(backend.pickNew).not.toHaveBeenCalled();
      expect(backend.call.mock.calls.map(([request]) => request[0])).not.toContain("createLake");
    } finally {
      unregister();
      useRemote.setState({ session: null });
    }
  });

  it("offers DuckDB in the new data source menu", () => {
    const dataSource = newMenu().find((item) => "label" in item && item.label === "Data Source");
    expect(dataSource && "submenu" in dataSource && dataSource.submenu).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: "DuckDB", icon: "db-duckdb" })]),
    );
  });

  function openFromMenu(label: string) {
    const entry = newMenu().find((item) => "label" in item && item.label === label);
    if (!entry || !("run" in entry) || !entry.run) throw new Error(`Missing menu entry: ${label}`);
    act(entry.run);
  }

  it.each([
    { file: "/tmp/warehouse.DUCKDB", type: "DuckDB" },
    { file: "/tmp/warehouse.db", type: "SQLite" },
  ])("opens $file as $type from the File action", async ({ file, type }) => {
    backend.pick.mockResolvedValueOnce(file);
    render(<DatabaseDialogs />);
    openFromMenu("Data Source from File…");
    const picker = await screen.findByRole("button", { name: "Data source type" });
    expect(picker).toHaveTextContent(type);
    expect(screen.getByLabelText("File:")).toHaveValue(file);
    expect(backend.saveSource).not.toHaveBeenCalled();
  });

  it.each(["Data Source from URL…", "Import from Clipboard"])(
    "opens the named JDBC URL draft from %s without approving, saving or connecting",
    async (action) => {
      const url = "jdbc:duckdb:/tmp/quarter end.duckdb;threads=1";
      const unassigned = { ...duckdb, vendor: null };
      backend.call.mockImplementation(async ([op]) => (op === "list" ? [unassigned] : op === "clipboard" ? url : "OK"));
      render(<DatabaseDialogs />);
      openFromMenu(action);
      if (action === "Data Source from URL…") {
        const fromUrl = within(await screen.findByRole("dialog", { name: "Data Source from URL" }));
        fireEvent.change(fromUrl.getByLabelText("URL:"), { target: { value: url } });
        fireEvent.click(fromUrl.getByRole("button", { name: "OK" }));
      }
      const dialog = within(await screen.findByRole("dialog", { name: "New Data Source" }));
      expect(dialog.getByRole("button", { name: "Data source type" })).toHaveTextContent("DuckDB");
      expect(dialog.getByRole("button", { name: "JDBC URL", pressed: true })).toBeVisible();
      expect(dialog.getByLabelText("URL:")).toHaveValue(url);
      await dialog.findByText(/Add the official DuckDB JDBC JAR/);
      expect(dialog.getByRole("button", { name: "OK" })).toBeDisabled();
      expect(dialog.getByRole("button", { name: "Test Connection" })).toBeDisabled();
      expect(backend.call.mock.calls.map(([request]) => request[0])).not.toContain("approve");
      expect(backend.call.mock.calls.map(([request]) => request[0])).not.toContain("test");
      expect(backend.saveSource).not.toHaveBeenCalled();
    },
  );

  it("guides missing JARs through the existing profile manager and trust prompt", async () => {
    startDuckDb();
    await screen.findByText(/Add the official DuckDB JDBC JAR/);
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Connection driver" }));
    expect(within(screen.getByRole("listbox")).queryByText("Built-in")).toBeNull();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Manage Drivers…" }));
    fireEvent.click(screen.getByRole("button", { name: "Add…" }));
    expect(screen.getByLabelText("Driver class:")).toHaveValue(duckdb.className);
    expect(screen.getByLabelText("URL template:")).toHaveValue(duckdb.urlTemplate);
    backend.pick.mockResolvedValueOnce(duckdb.jars);
    fireEvent.click(screen.getByRole("button", { name: "Add JARs…" }));
    await screen.findByText("duckdb_jdbc.jar");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(await screen.findByRole("button", { name: "Trust and Save" }));
    await waitFor(() =>
      expect(backend.call).toHaveBeenCalledWith([
        "save",
        expect.objectContaining({ vendor: "duckdb", className: duckdb.className, jars: duckdb.jars }),
      ]),
    );
  });

  it.each([
    { action: "Browse…", method: backend.pick, path: "/tmp/existing file.duckdb" },
    { action: "New File…", method: backend.pickNew, path: "/tmp/new.duckdb" },
  ])("saves and reopens a database file chosen with $action", async ({ action, method, path }) => {
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [driver, duckdb] : "OK"));
    method.mockResolvedValueOnce(path);
    const view = startDuckDb();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Connection driver" })).toHaveTextContent(duckdb.name),
    );
    fireEvent.click(screen.getByRole("button", { name: action }));
    await waitFor(() => expect(screen.getByLabelText("File:")).toHaveValue(path));
    const url = `jdbc:duckdb:${path}`;
    expect(screen.getByLabelText("URL:")).toHaveValue(url);
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() =>
      expect(backend.saveSource).toHaveBeenCalledWith(
        expect.objectContaining({
          driver: "jdbc",
          vendor: "duckdb",
          jdbcDriver: duckdb.id,
          file: path,
          url,
          urlOnly: false,
        }),
        undefined,
        undefined,
      ),
    );
    const [source] = backend.saveSource.mock.calls[0]!;
    view.unmount();
    render(<SourceDialog initial={source} />);
    expect(screen.getByRole("button", { name: "File", pressed: true })).toBeVisible();
    expect(screen.getByLabelText("File:")).toHaveValue(path);
  });

  it.each([
    { mode: "In memory", url: "jdbc:duckdb:", urlOnly: false },
    { mode: "JDBC URL", url: "jdbc:duckdb:/tmp/custom.duckdb", urlOnly: true },
  ])("saves and reopens a source in $mode mode", async ({ mode, url, urlOnly }) => {
    const second = { ...duckdb, id: "second-driver", name: "DuckDB JDBC 2" };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [driver, duckdb, second] : "OK"));
    const view = startDuckDb();
    await waitFor(() => expect(screen.getByRole("button", { name: "Manage Drivers…" })).toBeEnabled());
    select("Connection driver", second.name);
    fireEvent.click(screen.getByRole("button", { name: mode }));
    if (urlOnly) {
      fireEvent.change(screen.getByLabelText("URL:"), { target: { value: "jdbc:other:local" } });
      expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
      fireEvent.change(screen.getByLabelText("URL:"), { target: { value: url } });
    }
    expect(screen.queryByLabelText("File:")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() =>
      expect(backend.saveSource).toHaveBeenCalledWith(
        expect.objectContaining({ driver: "jdbc", vendor: "duckdb", jdbcDriver: second.id, file: null, url, urlOnly }),
        undefined,
        undefined,
      ),
    );
    const [source] = backend.saveSource.mock.calls[0]!;
    view.unmount();
    render(<SourceDialog initial={source} />);
    expect(screen.getByRole("button", { name: mode, pressed: true })).toBeVisible();
    expect(screen.getByLabelText("URL:")).toHaveValue(url);
  });

  it("starts the explicit JDBC URL draft from the file currently in the form", async () => {
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [duckdb] : "OK"));
    render(
      <SourceDialog
        initial={{
          driver: "jdbc",
          vendor: "duckdb",
          jdbcDriver: duckdb.id,
          file: "/tmp/previous.duckdb",
          url: "jdbc:duckdb:/tmp/previous.duckdb",
        }}
      />,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Go to Driver" })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("File:"), { target: { value: "/tmp/current.duckdb" } });
    fireEvent.click(screen.getByRole("button", { name: "JDBC URL" }));
    expect(screen.getByLabelText("URL:")).toHaveValue("jdbc:duckdb:/tmp/current.duckdb");
  });

  it.each([
    { draft: "generated", authoredUrl: null, expected: "jdbc:duckdb:/tmp/selected.duckdb" },
    {
      draft: "user-authored",
      authoredUrl: "jdbc:duckdb:/tmp/explicit.duckdb;threads=2",
      expected: "jdbc:duckdb:/tmp/explicit.duckdb;threads=2",
    },
  ])("handles a $draft JDBC URL draft after choosing a new file", async ({ authoredUrl, expected }) => {
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [duckdb] : "OK"));
    backend.pick.mockResolvedValueOnce("/tmp/selected.duckdb");
    render(
      <SourceDialog
        initial={{
          driver: "jdbc",
          vendor: "duckdb",
          jdbcDriver: duckdb.id,
          file: "/tmp/original.duckdb",
          url: "jdbc:duckdb:/tmp/original.duckdb",
        }}
      />,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Go to Driver" })).toBeEnabled());
    const urlMode = screen.getByRole("button", { name: "JDBC URL" });
    const fileMode = screen.getByRole("button", { name: "File" });
    fireEvent.click(urlMode);
    expect(screen.getByLabelText("URL:")).toHaveValue("jdbc:duckdb:/tmp/original.duckdb");
    if (authoredUrl) fireEvent.change(screen.getByLabelText("URL:"), { target: { value: authoredUrl } });

    fireEvent.click(fileMode);
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect(screen.getByLabelText("File:")).toHaveValue("/tmp/selected.duckdb"));
    fireEvent.click(urlMode);
    expect(screen.getByLabelText("URL:")).toHaveValue(expected);

    fireEvent.click(screen.getByRole("button", { name: "In memory" }));
    fireEvent.click(urlMode);
    expect(screen.getByLabelText("URL:")).toHaveValue(authoredUrl ?? "jdbc:duckdb:");
    fireEvent.click(fileMode);
    fireEvent.click(urlMode);
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() =>
      expect(backend.saveSource).toHaveBeenCalledWith(
        expect.objectContaining({ url: expected, urlOnly: true }),
        undefined,
        undefined,
      ),
    );
  });

  it("rejects a database path the JDBC driver would parse as URL properties", async () => {
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [duckdb] : "OK"));
    startDuckDb();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Connection driver" })).toHaveTextContent(duckdb.name),
    );
    fireEvent.change(screen.getByLabelText("File:"), { target: { value: "/tmp/actual.duckdb;different" } });
    expect(screen.getByText("DuckDB database paths cannot contain semicolons.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Test Connection" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
  });

  it("browses and selects a new destination on the project host in a remote window", async () => {
    const choose = vi
      .fn()
      .mockResolvedValueOnce(["/srv/project/existing.duckdb"])
      .mockResolvedValueOnce(["/srv/project/new.duckdb"]);
    const unregister = registerHostPathChooser(choose);
    useRemote.setState({ session: { root: "/srv/project", os: "linux", commands: [] } as never });
    useProject.setState({ project: { root: "/srv/project" } as ProjectInfo });
    try {
      backend.call.mockImplementation(async ([op]) => (op === "list" ? [duckdb] : "OK"));
      startDuckDb();
      fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
      await waitFor(() => expect(screen.getByLabelText("File:")).toHaveValue("/srv/project/existing.duckdb"));
      expect(choose).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "/srv/project" }));
      fireEvent.click(screen.getByRole("button", { name: "New File…" }));
      await waitFor(() => expect(screen.getByLabelText("File:")).toHaveValue("/srv/project/new.duckdb"));
      expect(choose).toHaveBeenCalledWith(expect.objectContaining({ save: true }));
      expect(backend.pick).not.toHaveBeenCalled();
      expect(backend.pickNew).not.toHaveBeenCalled();
    } finally {
      unregister();
      useRemote.setState({ session: null });
    }
  });

  it.each(["jdbc:duckdb::memory:;threads=1", "jdbc:duckdb:memory:default", "jdbc:duckdb::memory:local;threads=1"])(
    "requires write access for the in-memory URL %s",
    async (url) => {
      backend.call.mockImplementation(async ([op]) => (op === "list" ? [duckdb] : "OK"));
      render(
        <SourceDialog
          initial={{
            driver: "jdbc",
            vendor: "duckdb",
            jdbcDriver: duckdb.id,
            url,
            urlOnly: true,
            readOnly: true,
          }}
        />,
      );
      await screen.findByText("Turn off Read-only in Options to use an in-memory DuckDB database.");
      expect(screen.getByRole("button", { name: "Test Connection" })).toBeDisabled();
      fireEvent.click(screen.getByRole("tab", { name: "Options" }));
      const readOnly = screen.getByRole("checkbox", { name: "Read-only" });
      fireEvent.click(readOnly);
      expect(readOnly).toBeDisabled();
      await waitFor(() => expect(screen.getByRole("button", { name: "Test Connection" })).toBeEnabled());
    },
  );

  it("keeps read-only available for a file with a memory-like name", async () => {
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [duckdb] : "OK"));
    render(
      <SourceDialog
        initial={{
          driver: "jdbc",
          vendor: "duckdb",
          jdbcDriver: duckdb.id,
          url: "jdbc:duckdb:./memory:default",
          urlOnly: true,
        }}
      />,
    );
    fireEvent.click(await screen.findByRole("tab", { name: "Options" }));
    expect(screen.getByRole("checkbox", { name: "Read-only" })).toBeEnabled();
  });

  it("keeps an existing generic DuckDB JDBC source generic", async () => {
    const legacy = { ...duckdb, vendor: null };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [legacy] : "OK"));
    render(<SourceDialog initial={{ driver: "jdbc", jdbcDriver: legacy.id, url: "jdbc:duckdb:" }} />);
    const test = screen.getByRole("button", { name: "Test Connection" });
    await waitFor(() => expect(test).toBeEnabled());
    expect(screen.getByRole("button", { name: "Data source type" })).toHaveTextContent("Custom JDBC");
    fireEvent.click(test);
    await waitFor(() =>
      expect(backend.call).toHaveBeenCalledWith([
        "test",
        expect.objectContaining({ driver: "jdbc", vendor: "", jdbcDriver: legacy.id, url: "jdbc:duckdb:" }),
        null,
        null,
      ]),
    );
  });
});

describe("custom JDBC data sources", () => {
  it("uses URL template defaults for empty fields when previewing, testing and saving", async () => {
    const profile = { ...driver, urlTemplate: "jdbc:example://{host::localhost}:{port::5432}/{database::app}" };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [profile] : "OK"));
    render(<SourceDialog initial={null} preset={{ driver: "jdbc", host: "" }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "JDBC driver profile" })).toBeEnabled());
    select("JDBC driver profile", profile.name);
    expect(screen.getByLabelText("Host:")).toHaveValue("localhost");
    expect(screen.getByLabelText("Port:")).toHaveValue("5432");
    expect(screen.getByLabelText("Database:")).toHaveValue("app");
    expect(screen.getByLabelText("URL:")).toHaveAttribute("placeholder", profile.urlTemplate);
    expect(screen.getByLabelText("URL:")).toHaveValue("jdbc:example://localhost:5432/app");
    const test = screen.getByRole("button", { name: "Test Connection" });
    fireEvent.click(test);
    await screen.findByText("Succeeded: OK");
    expect(backend.call).toHaveBeenCalledWith([
      "test",
      expect.objectContaining({ url: "jdbc:example://localhost:5432/app" }),
      null,
      null,
    ]);
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() =>
      expect(backend.saveSource).toHaveBeenCalledWith(
        expect.objectContaining({ url: "jdbc:example://localhost:5432/app" }),
        undefined,
        undefined,
      ),
    );
    expect(profile.urlTemplate).toBe("jdbc:example://{host::localhost}:{port::5432}/{database::app}");
  });

  it("prefills host and port form fields from template defaults", async () => {
    const profile = { ...driver, urlTemplate: "jdbc:example://{host::dmhost}:{port::5236}/{database::app}" };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [profile] : "OK"));
    render(<SourceDialog initial={null} preset={{ driver: "jdbc" }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "JDBC driver profile" })).toBeEnabled());
    select("JDBC driver profile", profile.name);
    expect(screen.getByLabelText("Host:")).toHaveValue("dmhost");
    expect(screen.getByLabelText("Port:")).toHaveValue("5236");
    expect(screen.getByLabelText("Database:")).toHaveValue("app");
    expect(screen.getByLabelText("URL:")).toHaveValue("jdbc:example://dmhost:5236/app");
  });

  it("replaces previous profile defaults when switching profiles but keeps manually edited fields", async () => {
    const first = { ...driver, urlTemplate: "jdbc:example://{host::dmhost}:{port::5236}/{database::app}" };
    const second = {
      ...driver,
      id: "second",
      name: "Second",
      urlTemplate: "jdbc:second://{host::pghost}:{port::5432}/{database::warehouse}",
    };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [first, second] : "OK"));
    render(<SourceDialog initial={null} preset={{ driver: "jdbc" }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "JDBC driver profile" })).toBeEnabled());
    select("JDBC driver profile", first.name);
    expect(screen.getByLabelText("Host:")).toHaveValue("dmhost");
    expect(screen.getByLabelText("Port:")).toHaveValue("5236");
    select("JDBC driver profile", second.name);
    expect(screen.getByLabelText("Host:")).toHaveValue("pghost");
    expect(screen.getByLabelText("Port:")).toHaveValue("5432");
    expect(screen.getByLabelText("Database:")).toHaveValue("warehouse");
    expect(screen.getByLabelText("URL:")).toHaveValue("jdbc:second://pghost:5432/warehouse");

    fireEvent.change(screen.getByLabelText("Host:"), { target: { value: "custom.example" } });
    select("JDBC driver profile", first.name);
    expect(screen.getByLabelText("Host:")).toHaveValue("custom.example");
    expect(screen.getByLabelText("Port:")).toHaveValue("5236");
    expect(screen.getByLabelText("Database:")).toHaveValue("app");
  });

  it("prefers connection fields to URL template defaults and restores defaults when cleared", async () => {
    const profile = {
      ...driver,
      urlTemplate: "jdbc:example://{host::server}:{port::5432}/{database::app}?file={file::./local.db}",
    };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [profile] : "OK"));
    render(<SourceDialog initial={null} preset={{ driver: "jdbc" }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "JDBC driver profile" })).toBeEnabled());
    select("JDBC driver profile", profile.name);
    expect(screen.getByLabelText("URL:")).toHaveValue("jdbc:example://server:5432/app?file=./local.db");
    for (const [label, value] of [
      ["Host:", "db.example"],
      ["Port:", "15432"],
      ["Database:", "other"],
      ["File:", "./other.db"],
    ]) {
      fireEvent.change(screen.getByLabelText(label!), { target: { value } });
    }
    expect(screen.getByLabelText("URL:")).toHaveValue("jdbc:example://db.example:15432/other?file=./other.db");
    for (const label of ["Host:", "Port:", "Database:", "File:"]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value: "" } });
    }
    expect(screen.getByLabelText("URL:")).toHaveValue("jdbc:example://server:5432/app?file=./local.db");
  });

  it.each([
    { template: "jdbc:example:{file::./data/local.db}", expected: "jdbc:example:./data/local.db" },
    { template: "jdbc:example:{file::C:/data/local.db}", expected: "jdbc:example:C:/data/local.db" },
    {
      template: "jdbc:example://{host::[::1]}/{database::catalog/schema}",
      expected: "jdbc:example://[::1]/catalog/schema",
    },
    {
      template: "jdbc:example://{host::localhost}:8080/{database::app}",
      expected: "jdbc:example://localhost:8080/app",
    },
    { template: "jdbc:example://{host::localhost}/{database::}", expected: "jdbc:example://localhost/" },
    { template: "jdbc:example://{host::localhost}/{host::backup}", expected: "jdbc:example://localhost/backup" },
    {
      template: "jdbc:example://{host:[a-z.]+:localhost}/{database:database/[^?]+:postgres}",
      expected: "jdbc:example://localhost/postgres",
    },
    { template: "jdbc:example://{host:[a-z.]+}/x", expected: "jdbc:example://{host:[a-z.]+}/x" },
    {
      template: "jdbc:example://{host::localhost}/{schema::public}",
      expected: "jdbc:example://localhost/{schema::public}",
    },
  ])("expands defaults up to the closing brace in $template", async ({ template, expected }) => {
    const profile = { ...driver, urlTemplate: template };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [profile] : "OK"));
    render(<SourceDialog initial={null} preset={{ driver: "jdbc", host: "" }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "JDBC driver profile" })).toBeEnabled());
    select("JDBC driver profile", profile.name);
    expect(screen.getByLabelText("URL:")).toHaveValue(expected);
    expect(screen.queryByLabelText("Schema:")).toBeNull();
  });

  it("keeps unresolved legacy placeholders and literal ports unchanged", async () => {
    const profile = { ...driver, urlTemplate: "jdbc:example://{host}:8080/{database}" };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [profile] : "OK"));
    render(<SourceDialog initial={null} preset={{ driver: "jdbc", host: "" }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "JDBC driver profile" })).toBeEnabled());
    select("JDBC driver profile", profile.name);
    expect(screen.getByLabelText("URL:")).toHaveValue(profile.urlTemplate);
    expect(screen.getByRole("button", { name: "Test Connection" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Host:"), { target: { value: "db.example" } });
    fireEvent.change(screen.getByLabelText("Database:"), { target: { value: "app" } });
    expect(screen.getByLabelText("URL:")).toHaveValue("jdbc:example://db.example:8080/app");
    expect(screen.getByRole("button", { name: "Test Connection" })).toBeEnabled();
  });

  it("expands the selected profile's URL template for testing and saving, and keeps a manual URL editable", async () => {
    const first = { ...driver, urlTemplate: "jdbc:example://{host}:{port}/{database}" };
    const second = { ...driver, id: "duck", name: "DuckDB", urlTemplate: "jdbc:duckdb:{file}" };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [first, second] : "OK"));
    render(<SourceDialog initial={null} preset={{ driver: "jdbc" }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "JDBC driver profile" })).toBeEnabled());
    select("JDBC driver profile", first.name);
    const test = screen.getByRole("button", { name: "Test Connection" });
    expect(test).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Host:"), { target: { value: "localhost" } });
    fireEvent.change(screen.getByLabelText("Port:"), { target: { value: "5433" } });
    fireEvent.change(screen.getByLabelText("Database:"), { target: { value: "sample" } });
    expect(screen.getByLabelText("URL:")).toHaveValue("jdbc:example://localhost:5433/sample");
    fireEvent.click(test);
    await screen.findByText("Succeeded: OK");
    expect(backend.call).toHaveBeenCalledWith([
      "test",
      expect.objectContaining({ url: "jdbc:example://localhost:5433/sample" }),
      null,
      null,
    ]);
    select("JDBC driver profile", second.name);
    fireEvent.change(screen.getByLabelText("File:"), { target: { value: "/tmp/example.db" } });
    expect(screen.getByLabelText("URL:")).toHaveValue("jdbc:duckdb:/tmp/example.db");
    fireEvent.change(screen.getByLabelText("URL:"), { target: { value: "jdbc:duckdb:" } });
    expect(screen.queryByLabelText("File:")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Use URL template" }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() =>
      expect(backend.saveSource).toHaveBeenCalledWith(
        expect.objectContaining({ url: "jdbc:duckdb:/tmp/example.db" }),
        undefined,
        undefined,
      ),
    );
  });

  it("tests a read-only JDBC source and preserves the option on save", async () => {
    render(
      <SourceDialog initial={{ driver: "jdbc", jdbcDriver: driver.id, url: "jdbc:example:local", readOnly: true }} />,
    );
    const test = screen.getByRole("button", { name: "Test Connection" });
    await waitFor(() => expect(test).toBeEnabled());
    fireEvent.click(test);
    await waitFor(() =>
      expect(backend.call).toHaveBeenCalledWith(["test", expect.objectContaining({ readOnly: true }), null, null]),
    );
    fireEvent.click(screen.getByRole("tab", { name: "Options" }));
    expect(screen.getByRole("checkbox", { name: "Read-only" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() =>
      expect(backend.saveSource).toHaveBeenCalledWith(
        expect.objectContaining({ readOnly: true }),
        undefined,
        undefined,
      ),
    );
  });

  it("offers Custom JDBC in the new data source menu", () => {
    const dataSource = newMenu().find((item) => "label" in item && item.label === "Data Source");
    expect(dataSource && "submenu" in dataSource && dataSource.submenu).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: "Custom JDBC" })]),
    );
  });

  it("requires a profile and explicit URL, and keeps driver code out of source configuration", async () => {
    render(<SourceDialog initial={null} preset={{ driver: "jdbc" }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "JDBC driver profile" })).toBeEnabled());
    const test = screen.getByRole("button", { name: "Test Connection" });
    expect(test).toBeDisabled();
    select("JDBC driver profile", driver.name);
    expect(screen.getByLabelText("URL:")).toHaveValue(driver.urlTemplate);
    expect(screen.getByLabelText("URL:")).toHaveAttribute("placeholder", driver.urlTemplate);
    expect(test).toBeDisabled();
    expect(screen.queryByRole("tab", { name: "SSH/SSL" })).toBeNull();
    expect(screen.queryByLabelText("Host:")).toBeNull();
    fireEvent.change(screen.getByLabelText("URL:"), { target: { value: "jdbc:example://{host::localhost}" } });
    expect(test).toBeDisabled();
    fireEvent.change(screen.getByLabelText("URL:"), { target: { value: "https://example.invalid" } });
    expect(test).toBeDisabled();
    const url = "jdbc:example://example.invalid/catalog?ssl=true&setting=a%20b";
    fireEvent.change(screen.getByLabelText("URL:"), { target: { value: url } });
    fireEvent.change(screen.getByLabelText("User:"), { target: { value: "reader" } });
    fireEvent.change(screen.getByLabelText("Password:"), { target: { value: "typed secret" } });
    fireEvent.click(screen.getByRole("tab", { name: "Options" }));
    expect(screen.queryByRole("button", { name: "Transaction control" })).toBeNull();
    expect(screen.queryByLabelText("Time zone:")).toBeNull();
    expect(screen.queryByLabelText("Startup script:")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Advanced" }));
    fireEvent.click(screen.getByRole("button", { name: "Add Property" }));
    fireEvent.change(screen.getByLabelText("Property name"), { target: { value: "ssl" } });
    fireEvent.change(screen.getByLabelText("Property value"), { target: { value: "true" } });
    fireEvent.click(test);
    await screen.findByText("Succeeded: Example database");
    const request = backend.call.mock.calls.find(([request]) => request[0] === "test")![0];
    expect(request).toEqual([
      "test",
      expect.objectContaining({
        driver: "jdbc",
        jdbcDriver: driver.id,
        url,
        user: "reader",
        properties: [{ name: "ssl", value: "true" }],
      }),
      "typed secret",
      null,
    ]);
    for (const key of ["jars", "className", "classpath", "exec", "password"])
      expect(request[1]).not.toHaveProperty(key);
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() =>
      expect(backend.saveSource).toHaveBeenCalledWith(
        expect.objectContaining({ driver: "jdbc", jdbcDriver: driver.id, url }),
        "typed secret",
        undefined,
      ),
    );
  });

  it("keeps an existing password unchanged and blocks a missing driver profile", async () => {
    render(<SourceDialog initial={{ driver: "jdbc", jdbcDriver: "missing", url: "jdbc:example:local" }} />);
    await screen.findByText("The JDBC driver profile is missing. Select or add a profile before connecting.");
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
    expect(screen.getByLabelText("Password:")).toHaveAttribute("placeholder", "<unchanged>");
    select("JDBC driver profile", driver.name);
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(backend.saveSource).toHaveBeenCalledWith(expect.anything(), undefined, undefined));
  });

  it("requires explicit security configuration after switching from native ClickHouse and restores native settings", async () => {
    const source: DataSource = {
      driver: "clickhouse",
      name: "Secure native",
      host: "example.invalid",
      ssl: "verifyFull",
      sslCaFile: "/local/ca.pem",
      sslCertFile: "/local/client.pem",
      sslKeyFile: "/local/client.key",
      urlOnly: true,
      url: "https://example.invalid:8443/default",
      properties: [{ name: "max_threads", value: "2" }],
    };
    render(<SourceDialog initial={source} />);
    select("Data source type", "Custom JDBC");
    await waitFor(() => expect(screen.getByRole("button", { name: "JDBC driver profile" })).toBeEnabled());
    select("JDBC driver profile", driver.name);
    expect(screen.getByLabelText("URL:")).toHaveValue(driver.urlTemplate);
    fireEvent.change(screen.getByLabelText("URL:"), { target: { value: "jdbc:example://example.invalid?ssl=true" } });
    expect(screen.getByRole("button", { name: "Test Connection" })).toBeDisabled();
    fireEvent.click(screen.getByRole("tab", { name: "Advanced" }));
    expect(screen.queryByLabelText("Property name")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "General" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "I have configured JDBC connection security." }));
    expect(screen.getByRole("button", { name: "Test Connection" })).toBeEnabled();
    select("Data source type", "ClickHouse");
    expect(screen.getByLabelText("URL:")).toHaveValue(source.url!);
    expect(screen.getByRole("button", { name: "Test Connection" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "I have configured built-in connection security." }));
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await waitFor(() =>
      expect(backend.call).toHaveBeenCalledWith(["test", expect.objectContaining(source), null, null]),
    );
  });

  it("shows driver-list failures and retries without allowing a connection", async () => {
    backend.call.mockRejectedValueOnce(new Error("Cannot read local profiles"));
    render(<SourceDialog initial={null} preset={{ driver: "jdbc" }} />);
    await screen.findByText("Cannot read local profiles");
    expect(screen.getByRole("button", { name: "Test Connection" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Manage Drivers…" })).toBeEnabled());
  });

  it("hides vendor-specific editing from JDBC tree nodes", () => {
    useDatabase.setState({ sources: [{ id: "jdbc-source", driver: "jdbc" }] });
    const menu = nodeMenu({ kind: "schema", id: "jdbc-source", key: "schema", schema: "PUBLIC" });
    expect(menu).not.toEqual(expect.arrayContaining([expect.objectContaining({ action: "db.drop" })]));
    expect(menu).not.toEqual(expect.arrayContaining([expect.objectContaining({ action: "db.compareSchemas" })]));
  });
});

describe("JDBC drivers for named database types", () => {
  it.each([
    { setting: "read-only", patch: { readOnly: true } },
    { setting: "startup script", patch: { options: { startupScript: "SET ROLE reader" } } },
    { setting: "default schema", patch: { options: { defaultSchema: "app" } } },
    { setting: "time zone", patch: { options: { timeZone: "UTC" } } },
    { setting: "manual transaction mode", patch: { options: { transaction: "manual" as const } } },
  ])("asks to review $setting before switching an unsaved native source", async ({ patch }) => {
    const pg = { ...driver, vendor: "postgres", urlTemplate: "jdbc:example:local" };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [pg] : "OK"));
    render(<SourceDialog initial={null} preset={{ driver: "postgres", ...patch }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Manage Drivers…" })).toBeEnabled());
    select("Connection driver", pg.name);
    const test = screen.getByRole("button", { name: "Test Connection" });
    expect(test).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "I have configured JDBC connection security." }));
    fireEvent.click(test);
    await screen.findByText("Succeeded: OK");
    expect(backend.call).toHaveBeenCalledWith([
      "test",
      expect.objectContaining({ driver: "jdbc", properties: [] }),
      null,
      null,
    ]);
  });

  it("assigns a matching type to a saved Custom JDBC source without changing its URL or properties", async () => {
    const clickhouse = { ...driver, vendor: "clickhouse" };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [clickhouse] : "OK"));
    const url = "jdbc:clickhouse:https://example.invalid:8443/sample";
    const properties = [{ name: "socket_timeout", value: "2000" }];
    render(<SourceDialog initial={{ driver: "jdbc", jdbcDriver: driver.id, url, properties }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Manage Drivers…" })).toBeEnabled());
    select("Data source type", "ClickHouse");
    expect(screen.getByRole("button", { name: "Connection driver" })).toHaveTextContent(driver.name);
    expect(screen.getByLabelText("URL:")).toHaveValue(url);
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() =>
      expect(backend.saveSource).toHaveBeenCalledWith(
        expect.objectContaining({ driver: "jdbc", vendor: "clickhouse", jdbcDriver: driver.id, url, properties }),
        undefined,
        undefined,
      ),
    );
  });

  it("keeps the native Snowflake passphrase out of the JDBC draft", async () => {
    const snowflake = { ...driver, vendor: "snowflake", urlTemplate: "jdbc:snowflake://example.invalid" };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [snowflake] : "OK"));
    render(
      <SourceDialog
        initial={{
          driver: "snowflake",
          host: "example.invalid",
          user: "reader",
          snowflake: { auth: "keyPair", privateKeyFile: "/fixture/key.pem" },
          savePassword: true,
        }}
      />,
    );
    fireEvent.change(screen.getByLabelText("Passphrase:"), { target: { value: "fixture-passphrase" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Manage Drivers…" })).toBeEnabled());
    select("Connection driver", snowflake.name);
    expect(screen.getByLabelText("Password:")).toHaveValue("");
    expect(screen.getByRole("checkbox", { name: "Save password" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: "I have configured JDBC connection security." }));
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await screen.findByText("Succeeded: OK");
    expect(backend.call).toHaveBeenCalledWith([
      "test",
      expect.objectContaining({
        driver: "jdbc",
        savePassword: false,
        snowflake: expect.objectContaining({ auth: "keyPair" }),
      }),
      null,
      null,
    ]);
    select("Connection driver", "Built-in");
    expect(screen.getByLabelText("Passphrase:")).toHaveValue("fixture-passphrase");
    expect(screen.getByRole("checkbox", { name: "Save password" })).toBeChecked();
    select("Snowflake authentication", "Password");
    expect(screen.getByLabelText("Password:")).toHaveValue("");
  });

  it("clears the typed Snowflake secret when a URL selects a different authentication method", async () => {
    const snowflake = { ...driver, vendor: "snowflake", urlTemplate: "jdbc:snowflake://example.invalid" };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [snowflake] : "OK"));
    render(
      <SourceDialog
        initial={{
          driver: "snowflake",
          user: "reader",
          urlOnly: true,
          url: "jdbc:snowflake://example.invalid/?authenticator=oauth&password=fixture-url-token",
        }}
      />,
    );
    fireEvent.change(screen.getByLabelText("Token:"), { target: { value: "fixture-token" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Manage Drivers…" })).toBeEnabled());
    select("Connection driver", snowflake.name);
    expect(screen.getByLabelText("Password:")).toHaveValue("");
    expect(
      screen.queryByText("If the connection used a password in the previous URL, enter it in the Password field."),
    ).toBeNull();
    select("Connection driver", "Built-in");
    expect(screen.getByLabelText("Token:")).toHaveValue("fixture-token");
    fireEvent.change(screen.getByLabelText("URL:"), {
      target: { value: "jdbc:snowflake://example.invalid/?authenticator=snowflake" },
    });
    expect(screen.getByLabelText("Password:")).toHaveValue("");
    select("Connection driver", snowflake.name);
    fireEvent.click(screen.getByRole("checkbox", { name: "I have configured JDBC connection security." }));
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await screen.findByText("Succeeded: OK");
    expect(backend.call).toHaveBeenCalledWith(["test", expect.objectContaining({ driver: "jdbc" }), "", null]);
  });

  it.each([
    { type: "clickhouse", url: "jdbc:clickhouse:https://new.example.invalid:8443/new", host: "new.example.invalid" },
    { type: "sqlServer", url: "jdbc:sqlserver://new.example.invalid;databaseName=new", host: "" },
  ])("reviews the actual $type endpoint before using the built-in driver", async ({ type, url, host }) => {
    const profile = { ...driver, vendor: type };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [profile] : "OK"));
    render(
      <SourceDialog
        initial={{
          driver: "jdbc",
          vendor: type,
          host: "stale.example.invalid",
          jdbcDriver: driver.id,
          url,
          options: { keepAliveSecs: 45 },
        }}
      />,
    );
    await screen.findByRole("button", { name: "Go to Driver" });
    select("Connection driver", "Built-in");
    expect(screen.getByLabelText("Host:")).toHaveValue(host);
    const test = screen.getByRole("button", { name: "Test Connection" });
    expect(test).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "I have configured built-in connection security." }));
    if (host) {
      fireEvent.click(test);
      await screen.findByText("Succeeded: OK");
      expect(backend.call).toHaveBeenCalledWith([
        "test",
        expect.objectContaining({
          driver: "clickhouse",
          host,
          database: "new",
          port: 8443,
          ssl: "verifyFull",
          options: expect.objectContaining({ keepAliveSecs: 45 }),
        }),
        null,
        null,
      ]);
    } else expect(test).toBeDisabled();
  });

  it("blocks an incompatible source and keeps the scoped manager empty", async () => {
    render(
      <SourceDialog initial={{ driver: "jdbc", vendor: "neon", jdbcDriver: driver.id, url: "jdbc:example:local" }} />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Select a matching profile or update its type in Custom JDBC.",
    );
    expect(screen.getByRole("button", { name: "Test Connection" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Manage Drivers…" }));
    const profiles = within(screen.getByRole("dialog", { name: "JDBC Driver Profiles" }));
    const picker = profiles.getByRole("button", { name: "JDBC driver profiles" });
    expect(picker).toHaveTextContent("No JDBC driver profiles");
    expect(picker).toBeDisabled();
    expect(profiles.queryByRole("button", { name: "Use Driver" })).toBeNull();
  });

  it("uses a matching profile with a wire-compatible preset and reopens it with that type", async () => {
    const pg = { ...driver, id: "pg", name: "PostgreSQL JDBC", vendor: "postgres" };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [pg, { ...driver, vendor: "neon" }] : "OK"));
    const { unmount } = render(
      <SourceDialog
        initial={{
          id: "neon-example",
          name: "Neon example",
          driver: "postgres",
          vendor: "neon",
          host: "example.invalid",
          ssl: "verifyFull",
          sslCaFile: "/local/ca.pem",
          urlOnly: true,
          url: "postgresql://reader:url-fixture@example.invalid:5432/catalog?sslmode=verify-full",
          savePassword: true,
        }}
      />,
    );
    const driverButton = screen.getByRole("button", { name: "Connection driver" });
    expect(driverButton).toHaveTextContent("Built-in");
    const manage = screen.getByRole("button", { name: "Manage Drivers…" });
    await waitFor(() => expect(manage).toBeEnabled());
    fireEvent.click(driverButton);
    const choices = within(screen.getByRole("listbox"));
    expect(choices.getAllByRole("option")).toHaveLength(2);
    fireEvent.click(choices.getByRole("option", { name: driver.name }));
    expect(screen.getByRole("button", { name: "Data source type" })).toHaveTextContent("Neon");
    expect(driverButton).toHaveTextContent(driver.name);
    expect(screen.queryByRole("tab", { name: "SSH/SSL" })).toBeNull();
    expect(screen.getByLabelText("User:")).toHaveValue("reader");
    expect(
      screen.getByText("If the connection used a password in the previous URL, enter it in the Password field."),
    ).toBeVisible();
    const jdbcUrl = "jdbc:example://example.invalid/catalog?ssl=true";
    fireEvent.change(screen.getByLabelText("URL:"), { target: { value: jdbcUrl } });
    const save = screen.getByRole("button", { name: "OK" });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "I have configured JDBC connection security." }));
    fireEvent.click(save);
    await waitFor(() =>
      expect(backend.saveSource).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "neon-example",
          driver: "jdbc",
          vendor: "neon",
          jdbcDriver: driver.id,
          url: jdbcUrl,
          user: "reader",
          savePassword: true,
        }),
        undefined,
        undefined,
      ),
    );
    const saved: DataSource = backend.saveSource.mock.calls[0]![0];
    expect(sourceIcon(saved)).toBe("db-neon");
    expect(sourceLabel(saved)).toBe("Neon example (Neon)");
    unmount();
    backend.call.mockImplementation(async ([op]) =>
      op === "list"
        ? [
            { ...pg, vendor: "neon", urlTemplate: "jdbc:example://localhost/readonly" },
            { ...driver, vendor: "neon", urlTemplate: "jdbc:example://{host}/{database}?ssl=true" },
          ]
        : "OK",
    );
    render(<SourceDialog initial={saved} />);
    expect(screen.getByRole("button", { name: "Data source type" })).toHaveTextContent("Neon");
    fireEvent.click(await screen.findByRole("button", { name: "Go to Driver" }));
    const profiles = within(screen.getByRole("dialog", { name: "JDBC Driver Profiles" }));
    expect(profiles.getByRole("button", { name: "JDBC driver profiles" })).toHaveTextContent(driver.name);
    expect(profiles.getByText("dependency.jar")).toBeVisible();
    fireEvent.click(profiles.getByText("Close", { exact: true }));
    select("Connection driver", pg.name);
    expect(screen.getByLabelText("URL:")).toHaveValue(jdbcUrl);
    expect(screen.getByRole("button", { name: "Use URL template" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Test Connection" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "I have configured JDBC connection security." }));
    expect(screen.getByRole("button", { name: "Test Connection" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Use URL template" }));
    expect(screen.getByLabelText("URL:")).toHaveValue("jdbc:example://localhost/readonly");
    expect(screen.getByRole("button", { name: "Test Connection" })).toBeDisabled();
  });

  const sqlite = { ...driver, name: "Xerial SQLite", vendor: "sqlite", urlTemplate: "jdbc:sqlite:{file}" };

  it.each([
    ["/fixture/project", "fixtures/local.db", "/fixture/project/fixtures/local.db"],
    ["D:/fixture/project", "fixtures\\local.db", "D:/fixture/project/fixtures/local.db"],
    ["//fixture/project", "fixtures\\local.db", "//fixture/project/fixtures/local.db"],
  ])("uses a SQLite file relative to %s and restores its native path", async (root, file, absolute) => {
    useProject.setState({ project: { root } as ProjectInfo });
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [sqlite] : "SQLite"));
    render(<SourceDialog initial={null} preset={{ driver: "sqlite", file }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Manage Drivers…" })).toBeEnabled());
    select("Connection driver", sqlite.name);
    const url = `jdbc:sqlite:${absolute}`;
    expect(screen.getByLabelText("File:")).toHaveValue(absolute);
    expect(screen.getByLabelText("URL:")).toHaveValue(url);
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await waitFor(() =>
      expect(backend.call).toHaveBeenCalledWith([
        "test",
        expect.objectContaining({ driver: "jdbc", vendor: "sqlite", url }),
        null,
        null,
      ]),
    );
    select("Connection driver", "Built-in");
    expect(screen.getByLabelText("File:")).toHaveValue(file);
    expect(screen.getByRole("button", { name: "Test Connection" })).toBeEnabled();
  });

  it("requires a fresh file choice for a Windows drive-relative path", async () => {
    useProject.setState({ project: { root: "D:/fixture/project" } as ProjectInfo });
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [sqlite] : "SQLite"));
    render(<SourceDialog initial={null} preset={{ driver: "sqlite", file: "D:local.db" }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Manage Drivers…" })).toBeEnabled());
    select("Connection driver", sqlite.name);
    expect(screen.getByLabelText("File:")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Test Connection" })).toBeDisabled();
  });

  it("uses the file from the saved SQLite JDBC URL rather than stale template fields", async () => {
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [sqlite] : "SQLite"));
    render(
      <SourceDialog
        initial={{
          driver: "jdbc",
          vendor: "sqlite",
          jdbcDriver: sqlite.id,
          url: "jdbc:sqlite:/fixture/new.db",
          file: "/fixture/stale.db",
          options: { keepAliveSecs: 45 },
        }}
      />,
    );
    await screen.findByRole("button", { name: "Go to Driver" });
    select("Connection driver", "Built-in");
    expect(screen.getByLabelText("File:")).toHaveValue("/fixture/new.db");
    const test = screen.getByRole("button", { name: "Test Connection" });
    expect(test).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "I have configured built-in connection security." }));
    fireEvent.click(test);
    await screen.findByText("Succeeded: SQLite");
    expect(backend.call).toHaveBeenCalledWith([
      "test",
      expect.objectContaining({ driver: "sqlite", options: expect.objectContaining({ keepAliveSecs: null }) }),
      null,
      null,
    ]);
  });

  it("clears keep-alive when switching from a native network source to built-in SQLite", async () => {
    render(
      <SourceDialog
        initial={{
          driver: "postgres",
          options: { keepAliveSecs: 30, autoDisconnectSecs: 90 },
        }}
      />,
    );
    select("Data source type", "SQLite");
    fireEvent.change(screen.getByLabelText("File:"), { target: { value: "/fixture/local.db" } });
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await screen.findByText("Succeeded: Example database");
    expect(backend.call).toHaveBeenCalledWith([
      "test",
      expect.objectContaining({
        driver: "sqlite",
        options: expect.objectContaining({ keepAliveSecs: null, autoDisconnectSecs: 90 }),
      }),
      null,
      null,
    ]);
  });

  it("leaves a legacy hidden SQLite keep-alive disabled when switching to JDBC", async () => {
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [sqlite] : "SQLite"));
    render(
      <SourceDialog
        initial={{
          driver: "sqlite",
          file: "/fixture/local.db",
          options: { keepAliveSecs: 30, autoDisconnectSecs: 90 },
        }}
      />,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Manage Drivers…" })).toBeEnabled());
    select("Connection driver", sqlite.name);
    fireEvent.click(screen.getByRole("checkbox", { name: "I have configured JDBC connection security." }));
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await screen.findByText("Succeeded: SQLite");
    expect(backend.call).toHaveBeenCalledWith([
      "test",
      expect.objectContaining({
        driver: "jdbc",
        options: expect.objectContaining({ keepAliveSecs: null, autoDisconnectSecs: 90 }),
      }),
      null,
      null,
    ]);
  });

  it("keeps shared source options and restores the native draft's password", async () => {
    const pg = { ...driver, name: "PostgreSQL JDBC", vendor: "postgres", urlTemplate: "jdbc:example:local" };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [pg] : "OK"));
    render(
      <SourceDialog
        initial={{
          driver: "postgres",
          user: "native",
          savePassword: true,
          options: { keepAliveSecs: 30, autoDisconnectSecs: 90 },
        }}
      />,
    );
    fireEvent.change(screen.getByLabelText("Password:"), { target: { value: "native-fixture" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Manage Drivers…" })).toBeEnabled());
    select("Connection driver", pg.name);
    expect(screen.getByRole("button", { name: "Test Connection" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("User:"), { target: { value: "jdbc" } });
    fireEvent.change(screen.getByLabelText("Password:"), { target: { value: "jdbc-fixture" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Save password" }));
    fireEvent.click(screen.getByRole("tab", { name: "Options" }));
    const keepAlive = screen.getByLabelText("Run keep-alive query each (seconds)");
    expect(keepAlive).toBeEnabled();
    expect(keepAlive).toHaveValue("30");
    fireEvent.change(keepAlive, { target: { value: "45" } });
    expect(screen.getByLabelText("Auto-disconnect after (seconds)")).toHaveValue("90");
    fireEvent.change(screen.getByLabelText("Auto-disconnect after (seconds)"), { target: { value: "60" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Read-only" }));
    fireEvent.click(screen.getByRole("tab", { name: "General" }));
    select("Connection driver", "Built-in");
    expect(screen.getByLabelText("User:")).toHaveValue("native");
    expect(screen.getByLabelText("Password:")).toHaveValue("native-fixture");
    expect(screen.getByRole("checkbox", { name: "Save password" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("tab", { name: "Options" }));
    expect(screen.getByRole("checkbox", { name: "Read-only" })).toBeChecked();
    expect(screen.getByLabelText("Run keep-alive query each (seconds)")).toHaveValue("45");
    expect(screen.getByLabelText("Auto-disconnect after (seconds)")).toHaveValue("60");
  });
});

describe("local JDBC driver profiles", () => {
  it("scopes the picker, editing and deletion to the source's type", async () => {
    const clickhouse = { ...driver, id: "ch", name: "ClickHouse JDBC", vendor: "clickhouse" };
    const sqlite = { ...driver, id: "sqlite", name: "SQLite JDBC", vendor: "sqlite" };
    const pg = { ...driver, id: "pg", name: "PostgreSQL JDBC", vendor: "postgres" };
    backend.call.mockImplementation(async ([op]) => (op === "list" ? [sqlite, pg, driver, clickhouse] : "OK"));
    render(<SourceDialog initial={null} preset={{ driver: "clickhouse" }} />);
    const manage = screen.getByRole("button", { name: "Manage Drivers…" });
    await waitFor(() => expect(manage).toBeEnabled());
    fireEvent.click(manage);
    const profiles = within(screen.getByRole("dialog", { name: "JDBC Driver Profiles" }));
    const picker = profiles.getByRole("button", { name: "JDBC driver profiles" });
    expect(picker).toHaveTextContent(clickhouse.name);
    fireEvent.click(picker);
    const choices = within(screen.getByRole("listbox"));
    expect(choices.getAllByRole("option")).toHaveLength(1);
    fireEvent.click(choices.getByRole("option", { name: clickhouse.name }));

    fireEvent.click(profiles.getByRole("button", { name: "Edit…" }));
    const editor = within(screen.getByRole("dialog", { name: "Edit JDBC Driver" }));
    const type = editor.getByRole("button", { name: "Data source type" });
    expect(type).toHaveTextContent("ClickHouse");
    expect(type).toBeDisabled();
    fireEvent.click(editor.getByRole("button", { name: "Cancel" }));

    fireEvent.click(profiles.getByRole("button", { name: "Delete…" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      const emptyPicker = profiles.getByRole("button", { name: "JDBC driver profiles" });
      expect(emptyPicker).toHaveTextContent("No JDBC driver profiles");
      expect(emptyPicker).toBeDisabled();
    });
    expect(backend.call).toHaveBeenCalledWith(["remove", clickhouse.id]);
    expect(profiles.getByRole("button", { name: "Edit…" })).toBeDisabled();
    expect(profiles.getByRole("button", { name: "Delete…" })).toBeDisabled();
    fireEvent.click(profiles.getByRole("button", { name: "Add…" }));
    const addType = within(screen.getByRole("dialog", { name: "Add JDBC Driver" })).getByRole("button", {
      name: "Data source type",
    });
    expect(addType).toHaveTextContent("ClickHouse");
    expect(addType).toBeDisabled();
  });

  it("lets the unscoped manager associate an existing legacy profile", async () => {
    render(
      <JdbcDriverProfiles
        drivers={[driver]}
        selected={driver.id}
        onSave={vi.fn()}
        onRemove={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit…" }));
    select("Data source type", "Neon");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(screen.getByRole("button", { name: "Trust and Save" }));
    await waitFor(() => expect(backend.call).toHaveBeenCalledWith(["save", { ...driver, vendor: "neon" }]));
  });

  it("warns before reassigning a profile previously associated with a named type", async () => {
    render(
      <JdbcDriverProfiles
        drivers={[{ ...driver, vendor: "postgres" }]}
        selected={driver.id}
        onSave={vi.fn()}
        onRemove={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit…" }));
    select("Data source type", "Neon");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("dialog", { name: "Trust JDBC Driver?" })).toHaveTextContent(
      "including sources in other projects.",
    );
    expect(backend.call.mock.calls.some(([[op]]) => op === "save")).toBe(false);
  });

  it("validates profiles, selects dependency JARs and requires trust before saving", async () => {
    const saved = vi.fn();
    render(<JdbcDriverProfiles drivers={[]} selected="" onSave={saved} onRemove={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Add…" }));
    expect(
      screen.getByText("Use {host}, {port}, {database} or {file} for fields on the connection form.", { exact: false }),
    ).toBeVisible();
    expect(screen.getByText(/Set defaults with/)).toBeVisible();
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Name:"), { target: { value: "Example JDBC" } });
    fireEvent.change(screen.getByLabelText("Driver class:"), { target: { value: "Driver" } });
    fireEvent.click(screen.getByRole("button", { name: "Add JARs…" }));
    await screen.findByTitle(driver.jars[1]!);
    expect(backend.pick).toHaveBeenCalledWith(
      expect.objectContaining({ multiple: true, filters: [{ name: "Java archives", extensions: ["jar"] }] }),
    );
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Driver class:"), { target: { value: driver.className } });
    fireEvent.change(screen.getByLabelText("URL template:"), { target: { value: driver.urlTemplate } });
    fireEvent.click(save);
    const trust = screen.getByRole("dialog", { name: "Trust JDBC Driver?" });
    expect(trust).toHaveTextContent("execute local code with your user permissions");
    for (const jar of driver.jars) expect(within(trust).getByText(jar)).toBeVisible();
    expect(backend.call.mock.calls.some(([[command]]) => command === "save")).toBe(false);
    fireEvent.click(within(trust).getByRole("button", { name: "Cancel" }));
    expect(saved).not.toHaveBeenCalled();
    fireEvent.click(save);
    fireEvent.click(screen.getByRole("button", { name: "Trust and Save" }));
    await waitFor(() => expect(saved).toHaveBeenCalledWith({ ...driver, id: expect.any(String) }));
  });

  it("edits and deletes profiles through IPC and invalidates a deleted source reference", async () => {
    render(<SourceDialog initial={{ driver: "jdbc", jdbcDriver: driver.id, url: "jdbc:example:local" }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Manage Drivers…" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Manage Drivers…" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit…" }));
    fireEvent.change(within(screen.getByRole("dialog", { name: "Edit JDBC Driver" })).getByLabelText("Name:"), {
      target: { value: "Renamed driver" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(screen.getByRole("button", { name: "Trust and Save" }));
    await waitFor(() => expect(backend.call).toHaveBeenCalledWith(["save", { ...driver, name: "Renamed driver" }]));
    await screen.findByRole("dialog", { name: "JDBC Driver Profiles" });
    fireEvent.click(screen.getByRole("button", { name: "Delete…" }));
    expect(screen.getByRole("dialog", { name: "Delete JDBC Driver?" })).toHaveTextContent(
      "Data sources using it will need another driver profile.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(backend.call).toHaveBeenCalledWith(["remove", driver.id]));
    fireEvent.click(within(screen.getByRole("dialog", { name: "JDBC Driver Profiles" })).getByText("Close"));
    await screen.findByText("The JDBC driver profile is missing. Select or add a profile before connecting.");
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
  });

  it("keeps a failed profile edit available for correction and retry", async () => {
    const saved = vi.fn();
    backend.call.mockRejectedValueOnce(new Error("Driver JAR cannot be read"));
    render(
      <JdbcDriverProfiles
        drivers={[driver]}
        selected={driver.id}
        onSave={saved}
        onRemove={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit…" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(screen.getByRole("button", { name: "Trust and Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Driver JAR cannot be read");
    expect(screen.getByLabelText("Driver class:")).toHaveValue(driver.className);
    expect(saved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(screen.getByRole("button", { name: "Trust and Save" }));
    await waitFor(() => expect(saved).toHaveBeenCalledWith(driver));
  });

  it("deduplicates picked JARs and lets users remove a dependency", async () => {
    backend.pick.mockResolvedValue([driver.jars[0], driver.jars[1], driver.jars[0]]);
    render(
      <JdbcDriverProfiles
        drivers={[driver]}
        selected={driver.id}
        onSave={vi.fn()}
        onRemove={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit…" }));
    fireEvent.click(screen.getByRole("button", { name: "Add JARs…" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Add JARs…" })).toBeEnabled());
    expect(screen.getAllByTitle(driver.jars[0]!)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: `Remove JAR ${driver.jars[1]}` }));
    expect(screen.queryByTitle(driver.jars[1]!)).toBeNull();
  });
});

describe("JDK home of a custom JDBC data source", () => {
  it("is browsed on the Advanced tab and tested with the data source", async () => {
    backend.pick.mockResolvedValue("/opt/jdk-21");
    const source = {
      id: "a",
      name: "a",
      driver: "jdbc",
      jdbcDriver: driver.id,
      urlOnly: true,
      url: "jdbc:example://db/shop",
    } as DataSource;
    render(<SourceDialog initial={source} />);
    await waitFor(() => expect(backend.call).toHaveBeenCalledWith(["list"]));
    fireEvent.click(screen.getByRole("tab", { name: "Advanced" }));
    fireEvent.click(screen.getByRole("button", { name: "Browse for JDK home" }));
    await waitFor(() => expect(screen.getByLabelText("JDK home:")).toHaveValue("/opt/jdk-21"));
    expect(backend.pick).toHaveBeenCalledWith(expect.objectContaining({ directory: true }));
    const test = screen.getByRole("button", { name: "Test Connection" });
    await waitFor(() => expect(test).toBeEnabled());
    fireEvent.click(test);
    await waitFor(() =>
      expect(backend.call).toHaveBeenCalledWith([
        "test",
        expect.objectContaining({ jdkHome: "/opt/jdk-21" }),
        null,
        null,
      ]),
    );
  });
});
