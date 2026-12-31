import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DEPLOYMENT_SERVER } from "@/platform/remoteSettings";
import type { RemoteEntry } from "@/platform/ipc";

const mocks = vi.hoisted(() => ({
  menu: vi.fn(),
  execute: vi.fn(),
  groups: [] as { id: string; name: string; servers: string[] }[],
  servers: null as unknown[] | null,
  sshConfigs: [] as unknown[],
  defaultServer: null as string | null,
}));
// The context menu host is not mounted here: read the items it was given.
vi.mock("@/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui")>()),
  showContextMenu: mocks.menu,
}));
vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction: mocks.execute,
}));
vi.mock("@/platform/workflowSettings", () => ({
  useWorkflowSettings: (select: (s: unknown) => unknown) =>
    select({
      deployment: {
        servers: mocks.servers ?? [
          { ...DEFAULT_DEPLOYMENT_SERVER, id: "staging", name: "Staging", rootPath: "/srv/www" },
        ],
        groups: mocks.groups,
        defaultServer: mocks.defaultServer,
      },
      ssh: { configs: mocks.sshConfigs },
    }),
}));
vi.mock("./remoteHost", () => ({
  ensureRoot: vi.fn(),
  loadFolder: vi.fn(),
  refreshAll: vi.fn(),
  navigateRoot: vi.fn(),
  openRemote: vi.fn(),
  copyRemotePath: vi.fn(),
  deleteEntries: vi.fn(),
  downloadTo: vi.fn(),
  downloadToProject: vi.fn(),
  newFolder: vi.fn(),
  renameEntry: vi.fn(),
}));
vi.mock("./useRemoteUploadDrop", () => ({ useRemoteUploadDrop: () => null }));

const { RemoteHostView } = await import("./RemoteHostView");
const { useProject } = await import("@/platform/project");
const openProject = (open: boolean) => useProject.setState({ project: open ? ({ root: "/project" } as never) : null });
const { EMPTY_TREE, useDeployment } = await import("./store");
const { ensureRoot } = await import("./remoteHost");

const entry = (path: string, isDir = false): RemoteEntry => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
  isDir,
  isSymlink: false,
  size: 1,
  mtime: null,
  permissions: "",
});

type Item = { id?: string; label?: string; disabled?: boolean; run?: () => void };
const menuAt = (name: string) => {
  fireEvent.contextMenu(screen.getByText(name));
  return mocks.menu.mock.lastCall![1] as Item[];
};
const compareItem = (name: string) => menuAt(name).find((i) => i.id === "compareWithLocal");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.groups = [];
  mocks.servers = null;
  mocks.sshConfigs = [];
  mocks.defaultServer = null;
  openProject(true);
  useDeployment.setState({
    remoteServer: "staging",
    trees: {
      staging: {
        ...EMPTY_TREE,
        root: "/srv/www",
        mappings: [{ local: "/project/site", deployment: "/srv/www/site" }],
        listings: {
          "/srv/www": [entry("/srv/www/site", true), entry("/srv/www/README.md")],
          "/srv/www/site": [entry("/srv/www/site/index.php")],
        },
        expanded: new Set(["/srv/www/site"]),
      },
    },
  });
});
afterEach(cleanup);

describe("Remote Host › Compare with Local Version", () => {
  it("compares a mapped remote file with its local version on the Remote Host's server", () => {
    render(<RemoteHostView />);
    const item = compareItem("index.php");
    expect(item).toMatchObject({ label: "Compare with Local Version", disabled: false });
    item!.run!();
    expect(mocks.execute).toHaveBeenCalledWith("deployment.compareWithLocal", {
      server: "staging",
      path: "/srv/www/site/index.php",
    });
  });

  it("is disabled on a folder and on a file outside every mapping", () => {
    render(<RemoteHostView />);
    expect(compareItem("site")?.disabled).toBe(true);
    expect(compareItem("README.md")?.disabled).toBe(true);
  });

  it("is disabled for a multi-selection", () => {
    render(<RemoteHostView />);
    fireEvent.mouseDown(screen.getByText("index.php"));
    fireEvent.mouseDown(screen.getByText("README.md"), { metaKey: true });
    expect(compareItem("index.php")?.disabled).toBe(true);
  });

  it("is not offered without an open project", () => {
    openProject(false);
    render(<RemoteHostView />);
    expect(compareItem("index.php")).toBeUndefined();
  });
});

describe("Remote Host › symbolic links", () => {
  it("marks a linked file and a linked folder, and no ordinary entry", () => {
    const linked = (path: string, isDir = false) => ({ ...entry(path, isDir), isSymlink: true });
    useDeployment.setState((s) => ({
      trees: {
        staging: {
          ...s.trees.staging!,
          listings: {
            "/srv/www": [
              entry("/srv/www/site", true),
              linked("/srv/www/storage", true),
              entry("/srv/www/README.md"),
              linked("/srv/www/current.php"),
            ],
          },
          expanded: new Set(),
        },
      },
    }));
    render(<RemoteHostView />);
    const mark = (name: string) =>
      within(screen.getByText(name).closest<HTMLElement>('[role="treeitem"]')!).queryByLabelText("Symbolic link");
    expect(mark("storage")).toBeInTheDocument();
    expect(mark("current.php")).toBeInTheDocument();
    expect(mark("site")).toBeNull();
    expect(mark("README.md")).toBeNull();
  });
});

describe("Remote Host › server groups in the selector", () => {
  const setup = () => {
    mocks.groups = [
      { id: "g1", name: "A very long group name that cannot fit the tool window", servers: ["staging"] },
      { id: "g2", name: "Edge", servers: ["staging"] },
    ];
    return render(<RemoteHostView />);
  };

  it("lists a server under each of its groups, and keeps its checkmark on the picked row", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Deployment server" }));
    expect(screen.getAllByRole("option", { name: "Staging" })).toHaveLength(2);
    expect(screen.getAllByRole("option", { selected: true })).toHaveLength(1);
    expect(screen.getAllByText("Edge").length).toBeGreaterThan(0);
    expect(screen.queryByRole("option", { name: "Edge" })).toBeNull();
    fireEvent.click(screen.getAllByRole("option", { name: "Staging" })[1]!);
    expect(useDeployment.getState().remoteServer).toBe("staging");
    fireEvent.click(screen.getByRole("button", { name: "Deployment server" }));
    const rows = screen.getAllByRole("option", { name: "Staging" });
    expect(rows.map((r) => r.getAttribute("aria-selected"))).toEqual(["false", "true"]);
  });

  it("keeps a group heading while one of its servers matches the filter", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Deployment server" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "stag" } });
    expect(screen.getAllByText("Edge").length).toBeGreaterThan(0);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "zzz" } });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });
});

describe("Remote Host › server selector without groups", () => {
  it("filters the flat list of servers and SSH hosts, and opens the match", async () => {
    mocks.servers = [
      { ...DEFAULT_DEPLOYMENT_SERVER, id: "staging", name: "Staging", rootPath: "/srv/www" },
      { ...DEFAULT_DEPLOYMENT_SERVER, id: "production", name: "Production", rootPath: "/srv/www" },
    ];
    mocks.sshConfigs = [{ id: "box", name: "Box", host: "box.example" }];
    render(<RemoteHostView />);
    fireEvent.click(screen.getByRole("button", { name: "Deployment server" }));
    expect(screen.getAllByRole("option")).toHaveLength(3);
    await userEvent.type(screen.getByRole("textbox"), "prod");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Production"]);
    await userEvent.keyboard("{Enter}");
    expect(useDeployment.getState().remoteServer).toBe("production");
  });
});

describe("Remote Host › no default server", () => {
  const selector = () => screen.getByRole("button", { name: "Deployment server" });

  it("connects to nothing until a server is chosen, then remembers it", async () => {
    useDeployment.setState({ remoteServer: null, trees: {} });
    const { unmount } = render(<RemoteHostView />);
    expect(selector()).toHaveTextContent("Choose a server…");
    expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Collapse All" })).toBeDisabled();
    expect(ensureRoot).not.toHaveBeenCalled();

    selector().focus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(useDeployment.getState().remoteServer).toBe("staging");
    expect(ensureRoot).toHaveBeenCalledWith(expect.objectContaining({ id: "staging" }));
    expect(selector()).toHaveTextContent("Staging");
    expect(selector()).toHaveFocus();

    unmount();
    render(<RemoteHostView />);
    expect(selector()).toHaveTextContent("Staging");
  });

  it("checks no row, also when servers are listed under groups", () => {
    mocks.groups = [{ id: "g", name: "Web", servers: ["staging"] }];
    useDeployment.setState({ remoteServer: null });
    render(<RemoteHostView />);
    expect(selector()).toHaveTextContent("Choose a server…");
    fireEvent.click(selector());
    // `aria-selected` is the list's cursor; the chosen row has a check icon.
    expect(screen.getByRole("option", { name: "Staging" }).querySelector("svg")).toBeNull();
  });

  it("does not connect when only SSH hosts exist", () => {
    mocks.servers = [];
    mocks.sshConfigs = [{ id: "box", name: "Box", host: "box.example" }];
    useDeployment.setState({ remoteServer: null });
    render(<RemoteHostView />);
    expect(selector()).toHaveTextContent("Choose a server…");
    expect(ensureRoot).not.toHaveBeenCalled();
  });

  it("does not connect when the default server or the chosen one no longer exists", () => {
    mocks.defaultServer = "gone";
    useDeployment.setState({ remoteServer: "removed" });
    render(<RemoteHostView />);
    expect(selector()).toHaveTextContent("Choose a server…");
    expect(ensureRoot).not.toHaveBeenCalled();
  });

  it("still connects to the default server on opening", () => {
    mocks.defaultServer = "staging";
    useDeployment.setState({ remoteServer: null });
    render(<RemoteHostView />);
    expect(ensureRoot).toHaveBeenCalledWith(expect.objectContaining({ id: "staging" }));
  });
});
