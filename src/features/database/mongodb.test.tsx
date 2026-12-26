import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DataSource } from "@/platform/ipc";
import type { DbNode } from "./nodes";
import { parseSourceUrl, splitMongoPassword } from "./model";
import { canDrop, canModifyTable, canRename } from "./objects";
import { SourceDialog } from "./SourceDialog";
import { useDatabase } from "./store";
import { newMenu, nodeMenu } from "./treeMenu";
import { sourceUrl, vendorById, vendorPreset } from "./vendors";

const ipc = vi.hoisted(() => ({ call: vi.fn(), saveSource: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const request =
    (name: string) =>
    (...args: unknown[]) => [name, ...args];
  return {
    ...real,
    isTauri: () => true,
    call: ipc.call,
    commands: { ...real.commands, dbJdbcDrivers: request("dbJdbcDrivers"), dbTest: request("dbTest") },
  };
});
vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  saveSource: ipc.saveSource,
}));

const SRV = "mongodb+srv://ann:p%40ss@cluster0.example.mongodb.net/shop?retryWrites=true";
const SRV_SAVED = "mongodb+srv://ann@cluster0.example.mongodb.net/shop?retryWrites=true";
const preset = vendorPreset(vendorById("mongodb")!);
const tab = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));
const url = () => screen.getByLabelText("URL:");
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const labels = (items: ReturnType<typeof nodeMenu>) => items.flatMap((i) => ("label" in i && i.label ? [i.label] : []));

beforeEach(() => {
  vi.resetAllMocks();
  ipc.call.mockResolvedValue([]);
  ipc.saveSource.mockResolvedValue(undefined);
  useDatabase.setState({ sources: [] });
});

describe("MongoDB URLs", () => {
  it("reads one host into the fields and its options into properties", () => {
    expect(parseSourceUrl("mongodb://ann:s%40cret@db.local:27018/shop?authSource=admin&tls=true")).toEqual({
      source: {
        driver: "mongodb",
        host: "db.local",
        port: 27018,
        user: "ann",
        database: "shop",
        ssl: "verifyFull",
        properties: [{ name: "authSource", value: "admin" }],
      },
      password: "s@cret",
    });
    expect(parseSourceUrl("mongodb://[::1]")?.source).toMatchObject({ host: "::1", port: null });
  });

  it("keeps an SRV record and several hosts as a URL, without the password", () => {
    expect(parseSourceUrl(SRV)).toEqual({
      source: {
        driver: "mongodb",
        host: "cluster0.example.mongodb.net",
        port: null,
        user: "",
        database: "shop",
        ssl: "verifyFull",
        url: SRV_SAVED,
        urlOnly: true,
      },
      password: "p@ss",
    });
    const set = parseSourceUrl("mongodb://a.example:27017,b.example:27018/?replicaSet=rs0");
    expect(set?.source).toMatchObject({
      urlOnly: true,
      url: "mongodb://a.example:27017,b.example:27018/?replicaSet=rs0",
    });
    expect(set?.source.ssl).toBeUndefined();
  });

  it("follows what the URL says about TLS", () => {
    const ssl = (query: string, scheme = "mongodb") => parseSourceUrl(`${scheme}://h/?${query}`)?.source.ssl;
    expect(ssl("")).toBeUndefined();
    expect(ssl("ssl=false")).toBe("disable");
    expect(ssl("tls=false", "mongodb+srv")).toBe("disable");
    expect(ssl("tls=true&tlsInsecure=true")).toBe("require");
    expect(ssl("tlsCAFile=/ca.pem")).toBe("verifyFull");
  });

  it("does not take the placeholder of an Atlas URL for a password", () => {
    expect(splitMongoPassword("mongodb+srv://ann:<db_password>@c.example.net/")).toEqual({
      url: "mongodb+srv://ann@c.example.net/",
      password: null,
    });
  });

  it("rejects what is no MongoDB URL", () => {
    for (const bad of ["mongodb://", "mongodb://h:99999/", "mongodb://a,/x", "mongodbx://h"])
      expect(parseSourceUrl(bad), bad).toBeNull();
  });

  it("shows the fields as a URL the driver reads", () => {
    expect(sourceUrl({ driver: "mongodb", host: "db", port: null, database: "shop" } as DataSource)).toBe(
      "mongodb://db:27017/shop",
    );
  });
});

describe("MongoDB data source dialog", () => {
  it("offers the TLS modes and options the driver has", () => {
    render(<SourceDialog initial={null} preset={preset} />);
    expect(screen.getByLabelText("Port:")).toHaveValue("27017");
    tab("SSH/SSL");
    expect(screen.queryByLabelText("Client key file:")).toBeNull();
    click("SSL mode");
    const modes = within(screen.getByRole("listbox")).getAllByRole("option");
    expect(modes.map((o) => o.textContent)).toEqual(["Disable", "Require", "Verify Full"]);
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    tab("Options");
    expect(screen.getByRole("checkbox", { name: "Read-only" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Startup script:")).toBeNull();
    expect(screen.queryByLabelText("Time zone:")).toBeNull();
    tab("Advanced");
    expect(screen.getByText(/Added to the connection string/)).toBeInTheDocument();
  });

  it("switches to URL only for an SRV URL and saves it without the password", async () => {
    render(<SourceDialog initial={null} preset={preset} />);
    type(url(), SRV);
    expect(screen.getByRole("button", { name: "URL only" })).toHaveAttribute("aria-pressed", "true");
    expect(url()).toHaveValue(SRV_SAVED);
    click("OK");
    await waitFor(() => expect(ipc.saveSource).toHaveBeenCalled());
    const [source, password] = ipc.saveSource.mock.calls[0]!;
    expect(source).toMatchObject({ driver: "mongodb", url: SRV_SAVED, urlOnly: true, ssl: "verifyFull" });
    expect(password).toBe("p@ss");
  });

  it("moves a password typed in URL-only mode out of the URL", async () => {
    render(<SourceDialog initial={null} preset={{ ...preset, urlOnly: true, url: "mongodb://h/" }} />);
    type(url(), "mongodb://ann:secret@h/");
    click("OK");
    await waitFor(() => expect(ipc.saveSource).toHaveBeenCalled());
    const [source, password] = ipc.saveSource.mock.calls[0]!;
    expect(source.url).toBe("mongodb://ann@h/");
    expect(password).toBe("secret");
  });
});

describe("MongoDB in the tree", () => {
  const source = { id: "m", name: "Shop", driver: "mongodb" } as DataSource;
  const at = { id: "m", schema: "shop" };
  const table: DbNode = {
    kind: "table",
    key: "m/shop/users",
    table: { name: "users", kind: "table", comment: null },
    ...at,
  };

  it("is offered by New", () => {
    const item = newMenu().find((i) => "label" in i && i.label === "Data Source");
    expect(item && "submenu" in item && labels(item.submenu ?? [])).toContain("MongoDB");
  });

  it("offers only what works without SQL", () => {
    useDatabase.setState({ sources: [source] });
    const actions = (items: ReturnType<typeof nodeMenu>): string[] =>
      items.flatMap((i) => ("submenu" in i && i.submenu ? actions(i.submenu) : "action" in i ? [i.action] : []));
    expect(actions(nodeMenu(table))).toEqual(["db.refresh", "db.copyReference"]);
    expect(actions(nodeMenu({ kind: "source", key: "m", source }))).toEqual([
      "db.properties",
      "db.copyReference",
      "db.duplicateSource",
      "db.refresh",
      "db.disconnect",
      "db.rename",
      "db.drop",
    ]);
    const users = { kind: "table", schema: "shop", name: "users" } as const;
    expect([canRename("mongodb", users), canDrop("mongodb", users), canModifyTable("mongodb")]).toEqual([
      false,
      false,
      false,
    ]);
  });
});
