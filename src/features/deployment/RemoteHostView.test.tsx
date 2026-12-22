import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DEPLOYMENT_SERVER } from "@/platform/remoteSettings";
import type { RemoteEntry } from "@/platform/ipc";

const mocks = vi.hoisted(() => ({
  menu: vi.fn(),
  execute: vi.fn(),
  groups: [] as { id: string; name: string; servers: string[] }[],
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
        servers: [{ ...DEFAULT_DEPLOYMENT_SERVER, id: "staging", name: "Staging", rootPath: "/srv/www" }],
        groups: mocks.groups,
        defaultServer: null,
      },
      ssh: { configs: [] },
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
