import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useRemote } from "@/platform/remote";
import { deferred } from "@/test/deferred";
import { SourceDialog } from "./SourceDialog";

const ipc = vi.hoisted(() => ({ call: vi.fn(), cancel: vi.fn(async () => {}), saveSource: vi.fn(), desktop: true }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  // The commands `call` receives must not reach Tauri's invoke, which jsdom lacks.
  const request =
    (name: string) =>
    (...args: unknown[]) => [name, ...args];
  return {
    ...real,
    isTauri: () => ipc.desktop,
    call: ipc.call,
    commands: {
      ...real.commands,
      dbJdbcDrivers: request("dbJdbcDrivers"),
      dbTest: request("dbTest"),
      dbDatabaseNames: request("dbDatabaseNames"),
      dbPgpassReview: request("dbPgpassReview"),
      dbAgentQueries: request("dbAgentQueries"),
      dbSetAgentQueries: request("dbSetAgentQueries"),
      dbApprovePgpass: request("dbApprovePgpass"),
      dbTestTunnel: request("dbTestTunnel"),
      dbTestExternalTunnel: request("dbTestExternalTunnel"),
      dbApproveExternalTunnel: request("dbApproveExternalTunnel"),
      cancelRequest: ipc.cancel,
    },
  };
});
vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  saveSource: ipc.saveSource,
}));

const savePassword = () => screen.getByRole("checkbox", { name: "Save password" }) as HTMLInputElement;
const sshTab = () => fireEvent.click(screen.getByRole("tab", { name: "SSH/SSL" }));
const button = (name: string) => screen.getByRole("button", { name });
const select = (label: string, option: string) => {
  fireEvent.click(button(label));
  fireEvent.click(within(screen.getByRole("listbox")).getByText(option, { exact: true }));
};

beforeEach(() => {
  vi.resetAllMocks();
  ipc.desktop = true;
  ipc.call.mockImplementation(async ([command, source]) =>
    command === "dbPgpassReview" ? [source.ssh?.enabled ? source.ssh.host : null, false, true] : [],
  );
  ipc.saveSource.mockResolvedValue(undefined);
  useRemote.setState({ session: null });
});

describe("queries of agents without a verified read-only session", () => {
  const label = "Let agents run queries without a verified read-only session";
  const open = (source: object) => {
    const view = render(
      <SourceDialog initial={{ id: "ms", name: "Orders", host: "db.invalid", user: "reader", ...source }} />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Options" }));
    return view;
  };

  it("is off until the user turns it on, and is saved apart from the data source", async () => {
    open({ driver: "sqlServer" });
    const box = await screen.findByRole("checkbox", { name: label });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    fireEvent.click(button("OK"));
    await waitFor(() => expect(ipc.saveSource).toHaveBeenCalled());
    const source = expect.objectContaining({ id: "ms", host: "db.invalid" });
    expect(ipc.call).toHaveBeenCalledWith(["dbSetAgentQueries", source, true]);
    expect(JSON.stringify(ipc.saveSource.mock.lastCall)).not.toMatch(/agent/i);
  });

  it("turns off again", async () => {
    ipc.call.mockImplementation(async ([command]) => (command === "dbAgentQueries" ? true : []));
    open({ driver: "mysql" });
    const box = await screen.findByRole("checkbox", { name: label });
    expect(box).toBeChecked();
    fireEvent.click(box);
    fireEvent.click(button("OK"));
    await waitFor(() => expect(ipc.call).toHaveBeenCalledWith(["dbSetAgentQueries", expect.anything(), false]));
  });

  it("isn't offered for a database with a verified session, or by an older server", async () => {
    const postgres = open({ driver: "postgres" });
    expect(screen.queryByRole("checkbox", { name: label })).toBeNull();
    postgres.unmount();
    ipc.call.mockImplementation(async ([command]) => {
      if (command === "dbAgentQueries") throw new Error("not available remotely");
      return [];
    });
    open({ driver: "sqlServer" });
    await act(async () => {});
    expect(screen.queryByRole("checkbox", { name: label })).toBeNull();
  });
});

describe("new data source", () => {
  it("requires a fresh destination review and omits the password for PostgreSQL password files", async () => {
    render(<SourceDialog initial={null} preset={{ host: "db.invalid", user: "reader", database: "sample" }} />);
    select("PostgreSQL authentication", "PostgreSQL password file");
    expect(screen.queryByRole("checkbox", { name: "Save password" })).toBeNull();
    expect(button("Test Connection")).toBeDisabled();
    const approve = async () => {
      const box = screen.getByRole("checkbox", { name: /Allow password file/ });
      await waitFor(() => expect(box).toBeEnabled());
      fireEvent.click(box);
    };
    await approve();
    fireEvent.change(screen.getByLabelText("Database:"), { target: { value: "next" } });
    expect(button("OK")).toBeDisabled();
    await approve();
    const source = expect.objectContaining({ auth: "pgpass", database: "next", savePassword: false });
    fireEvent.click(button("Test Connection"));
    await waitFor(() => expect(ipc.call).toHaveBeenCalledWith(["dbTest", source, null, null]));
    expect(ipc.call).toHaveBeenCalledWith(["dbApprovePgpass", source, null]);
    fireEvent.click(button("OK"));
    await waitFor(() => expect(ipc.saveSource).toHaveBeenCalledWith(source, null, undefined));
  });

  it("does not allow a project preset or edited SSH route to approve itself", async () => {
    render(
      <SourceDialog
        initial={{
          id: "pg",
          driver: "postgres",
          host: "db.invalid",
          user: "reader",
          database: "sample",
          auth: "pgpass",
          ssh: { enabled: true, host: "jump.invalid", user: "proxy", auth: "password" },
        }}
      />,
    );
    expect(button("Test Connection")).toBeDisabled();
    expect(button("URL only")).toBeDisabled();
    const approval = screen.getByRole("checkbox", { name: /Allow password file/ });
    await waitFor(() => expect(approval).toBeEnabled());
    fireEvent.click(approval);
    sshTab();
    expect(button("Test SSH Tunnel")).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Port:", { selector: "#db-ssh-port" }), { target: { value: "2222" } });
    fireEvent.change(screen.getByLabelText("User:", { selector: "#db-ssh-user" }), { target: { value: "new" } });
    await waitFor(() => expect(button("Test SSH Tunnel")).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Host:", { selector: "#db-ssh-host" }), {
      target: { value: "next.invalid" },
    });
    expect(button("Test SSH Tunnel")).toBeDisabled();
    expect(button("Test Connection")).toBeDisabled();
    expect(ipc.call).not.toHaveBeenCalledWith(["dbApprovePgpass", expect.anything(), expect.anything()]);
  });

  it("reuses approval for a resolved SSH host and reviews new key paths separately", async () => {
    ipc.call.mockImplementation(async ([command]) =>
      command === "dbPgpassReview" ? ["actual.invalid", true, false] : [],
    );
    render(
      <SourceDialog
        initial={{
          id: "pg",
          driver: "postgres",
          host: "db.invalid",
          database: "sample",
          user: "reader",
          auth: "pgpass",
          sslCaFile: "/fixture/ca",
          ssh: { enabled: true, host: "alias", auth: "openSsh" },
        }}
      />,
    );
    await screen.findByText(/actual.invalid/);
    expect(screen.getByRole("checkbox", { name: /Allow password file/ })).toBeChecked();
    expect(button("Test Connection")).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /Allow these SSH/ }));
    fireEvent.click(button("Test Connection"));
    await waitFor(() =>
      expect(ipc.call).toHaveBeenCalledWith(["dbApprovePgpass", expect.anything(), "actual.invalid"]),
    );
  });

  it("starts PostgreSQL with the postgres database", () => {
    render(<SourceDialog initial={null} />);
    expect(screen.getByLabelText("Database:")).toHaveValue("postgres");
  });

  it("drops the PostgreSQL default when another type is chosen", () => {
    render(<SourceDialog initial={null} />);
    select("Data source type", "MySQL");
    expect(screen.getByLabelText("Database:")).toHaveValue("");
  });

  it("uses ClickHouse's own defaults after starting from PostgreSQL", () => {
    render(<SourceDialog initial={null} />);
    select("Data source type", "ClickHouse");
    expect(screen.getByLabelText("Database:")).toHaveValue("default");
    expect(screen.getByLabelText("User:")).toHaveValue("default");
  });

  it("does not save the database password unless asked to", () => {
    render(<SourceDialog initial={null} />);
    expect(savePassword().checked).toBe(false);
  });

  it("does not save the SSH tunnel password unless asked to", () => {
    render(<SourceDialog initial={null} />);
    sshTab();
    select("Connection method", "SSH tunnel");
    fireEvent.click(screen.getByRole("button", { name: "SSH authentication type" }));
    fireEvent.click(within(screen.getByRole("listbox")).getByText("Password"));
    expect(savePassword().checked).toBe(false);
  });

  it("keeps Windows authentication visible in URL mode and omits hidden credentials", async () => {
    useRemote.setState({
      session: {
        target: { kind: "ssh", config: "example" },
        root: "/project",
        host: "example",
        os: "windows",
        commands: [],
      },
    });
    render(<SourceDialog initial={null} preset={{ driver: "sqlServer", host: "sql.example" }} />);
    fireEvent.change(screen.getByLabelText("User:"), { target: { value: "old" } });
    fireEvent.change(screen.getByLabelText("Password:"), { target: { value: "draft" } });
    fireEvent.click(savePassword());
    select("SQL Server authentication", "Windows credentials");
    fireEvent.click(button("URL only"));
    expect(button("SQL Server authentication")).toHaveTextContent("Windows credentials");
    expect(screen.queryByLabelText("User:")).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Save password" })).toBeNull();
    const source = expect.objectContaining({ auth: "windows", user: "", savePassword: false, urlOnly: true });
    fireEvent.click(button("Test Connection"));
    await waitFor(() => expect(ipc.call).toHaveBeenCalledWith(["dbTest", source, null, null]));
    fireEvent.click(button("OK"));
    await waitFor(() => expect(ipc.saveSource).toHaveBeenCalledWith(source, null, undefined));
  });

  it("names the secret of a Snowflake source after its authentication method", () => {
    render(
      <SourceDialog
        initial={null}
        preset={{
          driver: "snowflake",
          host: "",
          snowflake: { warehouse: "", role: "", auth: "keyPair", privateKeyFile: "" },
        }}
      />,
    );
    expect(screen.getByText("Account:")).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "SSH/SSL" })).toBeNull();
    expect(screen.getByLabelText("Private key:")).toBeTruthy();
    expect((screen.getByLabelText("Passphrase:") as HTMLInputElement).type).toBe("password");
    expect(savePassword().checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Snowflake authentication" }));
    fireEvent.click(within(screen.getByRole("listbox")).getByText("Password"));
    expect(screen.queryByLabelText("Private key:")).toBeNull();
    expect((screen.getByLabelText("Password:") as HTMLInputElement).type).toBe("password");
    for (const field of ["Schema:", "Warehouse:", "Role:"]) expect(screen.getByLabelText(field)).toBeTruthy();
  });
});

describe("Database names", () => {
  const field = () => screen.getByLabelText("Database:");
  const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const testNow = () => fireEvent.click(button("Test Connection"));
  const succeeded = () => screen.findByText("Succeeded: Server 1");
  const listed = () =>
    waitFor(() => {
      expect(button("Show list")).toBeEnabled();
      expect(button("Show list")).not.toHaveAttribute("aria-busy");
    });
  // What the dialog asks as it opens doesn't count.
  const opening = ["dbJdbcDrivers", "dbAgentQueries"];
  const calls = () => ipc.call.mock.calls.map(([call]) => call).filter(([name]) => !opening.includes(name));
  const requests = () => calls().map(([command]) => command);
  const options = () => screen.getAllByRole("option").map((option) => option.textContent);
  let names: () => Promise<string[]>;
  let test: () => Promise<string>;
  beforeEach(() => {
    names = async () => ["archive_reports", "hr_old", "sales"];
    test = async () => "Server 1";
    ipc.call.mockImplementation(([command]) =>
      command === "dbTest" ? test() : command === "dbDatabaseNames" ? names() : Promise.resolve([]),
    );
  });
  const open = (database = "") =>
    render(<SourceDialog initial={null} preset={{ driver: "mysql", database, user: "reader" }} />);

  it.each([
    ["PostgreSQL", true],
    ["MySQL", true],
    ["MariaDB", true],
    ["Microsoft SQL Server", true],
    ["Oracle", false],
    ["ClickHouse", false],
    ["MongoDB", false],
  ])("tests %s with the plain request first", async (vendor, lists) => {
    render(<SourceDialog initial={null} />);
    if (vendor !== "PostgreSQL") select("Data source type", vendor);
    type("Host:", "db.example");
    type("User:", "reader");
    type("Password:", "pw");
    testNow();
    await succeeded();
    if (lists) await listed();
    const [tested, asked] = calls();
    expect(tested).toEqual(["dbTest", expect.objectContaining({ host: "db.example", user: "reader" }), "pw", null]);
    // The names are read with exactly what was tested.
    expect(asked).toEqual(lists ? ["dbDatabaseNames", expect.any(Number), ...tested.slice(1)] : undefined);
    expect(requests()).toHaveLength(lists ? 2 : 1);
  });

  it("shows the result and frees OK without waiting for the names", async () => {
    names = () => deferred<string[]>().promise;
    open();
    testNow();
    await succeeded();
    expect(button("OK")).toBeEnabled();
    expect(button("Show list")).toHaveAttribute("aria-busy", "true");
  });

  it("asks for no names after a failed test, and takes the old ones away", async () => {
    open();
    testNow();
    await listed();
    test = () => Promise.reject(new Error("[42000] Unknown database 'slaes'"));
    fireEvent.click(button("Refresh databases"));
    await screen.findByText("[42000] Unknown database 'slaes'");
    expect(requests()).toEqual(["dbTest", "dbDatabaseNames", "dbTest"]);
    expect(button("Show list")).toBeDisabled();
  });

  it("only notes that the names could not be read", async () => {
    names = () => Promise.reject(new Error("[28000] Access denied"));
    open();
    testNow();
    await screen.findByText("Could not read the database names.");
    expect(screen.getByText("Succeeded: Server 1")).toBeInTheDocument();
    names = async () => [];
    testNow();
    await screen.findByText("No databases found.");
  });

  it("cancels the read and drops its answer when the login is edited, also when typed back", async () => {
    const answer = deferred<string[]>();
    names = () => answer.promise;
    open();
    testNow();
    await succeeded();
    type("Name:", "Reports");
    type("Database:", "sales");
    fireEvent.click(screen.getByRole("tab", { name: "Options" }));
    fireEvent.click(screen.getByRole("tab", { name: "General" }));
    expect(ipc.cancel).not.toHaveBeenCalled();
    type("User:", "other");
    type("User:", "reader");
    expect(ipc.cancel).toHaveBeenCalledTimes(1);
    await act(async () => answer.resolve(["late"]));
    expect(button("Show list")).toBeDisabled();
    expect(requests()).toEqual(["dbTest", "dbDatabaseNames"]);
  });

  it.each(["edited", "closed"])("asks for nothing when the dialog was %s while its test ran", async (how) => {
    const tested = deferred<string>();
    test = () => tested.promise;
    const { unmount } = open();
    testNow();
    if (how === "edited") type("User:", "other");
    else unmount();
    await act(async () => tested.resolve("Server 1"));
    expect(requests()).toEqual(["dbTest"]);
  });

  it("cancels the read when the dialog closes", async () => {
    names = () => deferred<string[]>().promise;
    const { unmount } = open();
    testNow();
    await succeeded();
    unmount();
    expect(ipc.cancel).toHaveBeenCalledTimes(1);
  });

  it("leaves every key but Alt+Down to the text field", async () => {
    open("hr");
    testNow();
    await listed();
    for (const init of [
      { key: "Enter", shiftKey: true },
      { key: "Enter", altKey: true },
      { key: "ArrowDown" },
      { key: "ArrowUp" },
      { key: "ArrowUp", shiftKey: true },
      { key: "ArrowDown", shiftKey: true },
    ])
      expect(fireEvent.keyDown(field(), init)).toBe(true);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(field()).toHaveValue("hr");
    fireEvent.keyDown(field(), { key: "ArrowDown", altKey: true });
    expect(screen.getByRole("listbox")).toBeInTheDocument();
  });

  it("keeps a typed name that isn't listed unless another one is chosen", async () => {
    open("hr");
    testNow();
    await listed();
    fireEvent.click(button("Show list"));
    expect(options()).toEqual(["hr", "archive_reports", "hr_old", "sales"]);
    fireEvent.keyDown(screen.getByPlaceholderText("Search…"), { key: "Enter" });
    expect(field()).toHaveValue("hr");
    fireEvent.click(button("Show list"));
    const search = screen.getByPlaceholderText("Search…");
    fireEvent.change(search, { target: { value: "Sales" } });
    expect(options()).toEqual(["sales", 'Use "Sales"']);
    fireEvent.keyDown(search, { key: "Enter" });
    expect(field()).toHaveValue("sales");
    // Part of a name takes the match, and the Enter still held then doesn't press OK.
    fireEvent.click(button("Show list"));
    fireEvent.change(screen.getByPlaceholderText("Search…"), { target: { value: "reports" } });
    fireEvent.keyDown(screen.getByPlaceholderText("Search…"), { key: "Enter" });
    expect(field()).toHaveValue("archive_reports");
    fireEvent.keyDown(field(), { key: "Enter", repeat: true });
    await act(async () => {});
    expect(ipc.saveSource).not.toHaveBeenCalled();
    fireEvent.keyDown(field(), { key: "Enter" });
    await waitFor(() => expect(ipc.saveSource).toHaveBeenCalledTimes(1));
  });

  it("stays the plain field with a URL alone and on an older remote host", async () => {
    open();
    fireEvent.click(button("URL only"));
    testNow();
    await succeeded();
    expect(requests()).toEqual(["dbTest"]);
    fireEvent.click(button("default"));
    expect(button("Show list")).toBeDisabled();
    act(() =>
      useRemote.setState({
        session: {
          target: { kind: "ssh", config: "dev" },
          root: "/project",
          host: "dev",
          os: "linux",
          commands: ["db_test"],
        },
      }),
    );
    expect(field()).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show list" })).toBeNull();
  });
});

describe("Test SSH Tunnel", () => {
  it("tests the tunnel typed in the SSH/SSL tab, without the database login", async () => {
    ipc.call.mockImplementation(async ([op]) => (op === "dbTestTunnel" ? "dev@bastion:22 reaches 127.0.0.1:5432" : []));
    render(<SourceDialog initial={null} preset={{ driver: "postgres", host: "127.0.0.1" }} />);
    sshTab();
    expect(button("Connection method")).toHaveTextContent("Direct");
    expect(screen.queryByRole("button", { name: "Test SSH Tunnel" })).toBeNull();
    select("Connection method", "SSH tunnel");
    expect(button("Test SSH Tunnel")).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Host:", { selector: "#db-ssh-host" }), { target: { value: "bastion" } });
    fireEvent.click(button("Test SSH Tunnel"));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("SSH tunnel works: dev@bastion:22 reaches 127.0.0.1:5432"),
    );
    expect(ipc.call).toHaveBeenCalledWith(["dbTestTunnel", expect.anything(), null]);
  });
});

describe("External TCP tunnel", () => {
  const externalTunnel = {
    executable: "/opt/Example Tools/forward",
    arguments: ["--port={localPort}", "{host}:{port}", '  file with "quotes"  ', "hidden\u202e", ""],
  };
  const preset = { host: "db.example.test", database: "example", externalTunnel };
  const review = () => within(screen.getByRole("group", { name: "Review External Tunnel" }));
  const approval = () => review().getByRole("checkbox", { name: "Allow this command for the destination shown" });
  const generalTab = () => fireEvent.click(screen.getByRole("tab", { name: "General" }));

  it("reviews the literal command and destination before a one-shot test or persistent approval", async () => {
    ipc.call.mockImplementation(async ([op]) => (op === "dbTestExternalTunnel" ? "PostgreSQL 17" : []));
    render(<SourceDialog initial={null} preset={{ host: preset.host, database: preset.database }} />);
    sshTab();
    select("Connection method", "External TCP tunnel");
    expect(button("Test Connection")).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Executable:"), { target: { value: externalTunnel.executable } });
    expect(button("Test Connection")).toBeDisabled();
    for (const [index, argument] of externalTunnel.arguments.entries()) {
      fireEvent.click(button("Add Argument"));
      fireEvent.change(screen.getByLabelText(`Argument ${index + 1}`), { target: { value: argument } });
    }

    generalTab();
    fireEvent.click(button("OK"));
    expect(approval()).toHaveFocus();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(review().getByText(JSON.stringify(externalTunnel.executable))).toBeVisible();
    expect(review().getByText('"db.example.test:5432"')).toBeVisible();
    expect(review().getByText('"example"')).toBeVisible();
    expect(
      review()
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual(['"--port={localPort}"', '"{host}:{port}"', '"  file with \\"quotes\\"  "', '"hidden\\u{202e}"', '""']);
    expect(ipc.call).not.toHaveBeenCalledWith(["dbApproveExternalTunnel", expect.anything()]);
    expect(ipc.saveSource).not.toHaveBeenCalled();

    generalTab();
    fireEvent.click(button("Test Connection"));
    expect(approval()).toHaveFocus();
    expect(ipc.call).not.toHaveBeenCalledWith(["dbTestExternalTunnel", expect.anything(), expect.anything(), null]);
    fireEvent.click(approval());
    expect(ipc.call).not.toHaveBeenCalledWith(["dbTestExternalTunnel", expect.anything(), expect.anything(), null]);
    fireEvent.click(button("Test Connection"));
    const source = expect.objectContaining({ ...preset, ssh: null });
    await screen.findByText("Succeeded: PostgreSQL 17");
    expect(ipc.call).toHaveBeenCalledWith(["dbTestExternalTunnel", expect.any(Number), source, null]);
    expect(ipc.call).not.toHaveBeenCalledWith(["dbApproveExternalTunnel", expect.anything()]);
    expect(ipc.saveSource).not.toHaveBeenCalled();

    generalTab();
    fireEvent.click(button("OK"));
    await waitFor(() => expect(ipc.saveSource).toHaveBeenCalledWith(source, undefined, undefined));
    expect(ipc.call).toHaveBeenCalledWith(["dbApproveExternalTunnel", source]);
  });

  it("revokes acknowledgement after command, destination or TLS edits", () => {
    render(<SourceDialog initial={null} preset={preset} />);
    sshTab();
    fireEvent.click(approval());
    const argument = screen.getByLabelText("Argument 1");
    fireEvent.change(argument, { target: { value: "--listen={localPort}" } });
    fireEvent.change(argument, { target: { value: externalTunnel.arguments[0] } });
    expect(approval()).not.toBeChecked();

    fireEvent.click(approval());
    generalTab();
    fireEvent.change(screen.getByLabelText("Host:", { selector: "#db-host" }), {
      target: { value: "other.example.test" },
    });
    fireEvent.click(button("Test Connection"));
    expect(review().getByText('"other.example.test:5432"')).toBeVisible();
    expect(approval()).not.toBeChecked();
    expect(ipc.call).not.toHaveBeenCalledWith(["dbTestExternalTunnel", expect.anything(), expect.anything(), null]);

    fireEvent.click(approval());
    select("SSL mode", "Require");
    expect(approval()).not.toBeChecked();
    fireEvent.click(button("OK"));
    expect(ipc.call).not.toHaveBeenCalledWith(["dbApproveExternalTunnel", expect.anything()]);
    expect(ipc.saveSource).not.toHaveBeenCalled();
  });

  it.each(["close", "unmount"])("cancels the running external test on %s", async (dismiss) => {
    let complete: (version: string) => void = () => {};
    const pending = new Promise<string>((resolve) => {
      complete = resolve;
    });
    ipc.call.mockImplementation(async ([op]) => (op === "dbTestExternalTunnel" ? pending : []));
    const dialog = render(<SourceDialog initial={null} preset={preset} />);
    fireEvent.click(button("Test Connection"));
    fireEvent.click(approval());
    fireEvent.click(button("Test Connection"));
    expect(button("Test Connection")).toBeDisabled();
    const request = ipc.call.mock.calls.find(([[op]]) => op === "dbTestExternalTunnel")?.[0][1];
    expect(request).toEqual(expect.any(Number));
    if (dismiss === "unmount") dialog.unmount();
    else fireEvent.click(button("Cancel"));
    expect(ipc.cancel).toHaveBeenCalledExactlyOnceWith(request);
    await act(async () => complete("Late result"));
    expect(screen.queryByText("Succeeded: Late result")).toBeNull();
  });

  it("keeps the external and SSH routes mutually exclusive", async () => {
    render(<SourceDialog initial={null} preset={preset} />);
    sshTab();
    expect(button("Connection method")).toHaveTextContent("External TCP tunnel");
    select("Connection method", "SSH tunnel");
    fireEvent.change(screen.getByLabelText("Host:", { selector: "#db-ssh-host" }), { target: { value: "bastion" } });
    fireEvent.click(button("Test Connection"));
    await waitFor(() =>
      expect(ipc.call).toHaveBeenCalledWith([
        "dbTest",
        expect.objectContaining({
          externalTunnel: null,
          ssh: expect.objectContaining({ enabled: true, host: "bastion" }),
        }),
        null,
        null,
      ]),
    );
    select("Connection method", "Direct");
    fireEvent.click(button("OK"));
    await waitFor(() =>
      expect(ipc.saveSource).toHaveBeenCalledWith(
        expect.objectContaining({ externalTunnel: null, ssh: expect.objectContaining({ enabled: false }) }),
        undefined,
        undefined,
      ),
    );
  });

  it("keeps Verify Full selected and blocks the test and save", () => {
    render(<SourceDialog initial={null} preset={{ ...preset, ssl: "verifyFull" }} />);
    sshTab();
    expect(button("SSL mode")).toHaveTextContent("Verify Full");
    expect(screen.getByRole("status")).toHaveTextContent("Verify Full is unavailable with an external TCP tunnel.");
    expect(button("Test Connection")).toBeDisabled();
    expect(button("OK")).toBeDisabled();
  });

  it("requires the default connection fields when switching from URL-only mode", () => {
    render(
      <SourceDialog
        initial={null}
        preset={{ ...preset, urlOnly: true, url: "postgresql://different.example.test:5433/other" }}
      />,
    );
    expect(button("Test Connection")).toBeDisabled();
    expect(button("URL only")).toBeDisabled();
    fireEvent.click(button("default"));
    expect(button("Test Connection")).toBeEnabled();
    fireEvent.click(button("Test Connection"));
    expect(review().getByText('"db.example.test:5432"')).toBeVisible();
    expect(review().queryByText(/different\.example\.test/)).toBeNull();
  });

  it("offers the helper for every network database an SSH tunnel can carry", () => {
    for (const driver of ["mysql", "sqlServer", "clickhouse", "oracle"] as const) {
      const { unmount } = render(<SourceDialog initial={null} preset={{ driver, host: "db.example.test" }} />);
      sshTab();
      select("Connection method", "External TCP tunnel");
      expect(screen.getByLabelText("Executable:")).toBeVisible();
      unmount();
    }
  });

  it("keeps the legacy SSH editor in remote windows", () => {
    useRemote.setState({
      session: {
        target: { kind: "ssh", config: "example" },
        root: "/project",
        host: "example",
        os: "linux",
        commands: [],
      },
    });
    render(<SourceDialog initial={null} />);
    sshTab();
    expect(screen.queryByRole("button", { name: "Connection method" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Use SSH tunnel" })).toBeVisible();
  });
});

it("keeps the virtual foreign keys of a data source whose settings are edited", async () => {
  const virtualForeignKeys = [
    {
      schema: "public",
      table: "audit",
      columns: ["actor"],
      refSchema: "public",
      refTable: "users",
      refColumns: ["id"],
    },
  ];
  render(<SourceDialog initial={{ id: "pg", name: "Shop", driver: "postgres", host: "db", virtualForeignKeys }} />);
  fireEvent.change(screen.getByLabelText("Host:"), { target: { value: "db2" } });
  fireEvent.click(button("OK"));
  const edited = expect.objectContaining({ host: "db2", virtualForeignKeys });
  await waitFor(() => expect(ipc.saveSource).toHaveBeenCalledWith(edited, undefined, undefined));
});
