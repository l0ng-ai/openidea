import { beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { choosePaths } from "@/platform/choosePath";
import { commands, type ProjectDiscovery } from "@/platform/ipc";
import { provideProjectTrustPrompt } from "@/platform/projectTrust";
import { useProject } from "@/platform/project";
import { MessagesHost } from "@/workbench/messages";
import { WorkspaceDialogHost } from "../WorkspaceDialog";
import { showWorkspaceDialog } from "../workspaceDialogState";
import { openProjectWithPolicy } from "../windows";
import { openRemoteProject } from "@/workbench/projectWindow";

vi.mock("../windows", () => ({ openProjectWithPolicy: vi.fn(async () => {}) }));
const remote = vi.hoisted(() => ({ session: null as null | { target: { kind: "ssh"; config: string } } }));
vi.mock("@/platform/remote", () => ({ isRemoteWindow: () => !!remote.session, useRemote: { getState: () => remote } }));
vi.mock("@/workbench/projectWindow", async (original) => ({
  ...(await original<typeof import("@/workbench/projectWindow")>()),
  openRemoteProject: vi.fn(async () => true),
}));
// The folder chooser of the host the window's commands run on (the remote machine in a remote window).
vi.mock("@/platform/choosePath", () => ({ choosePaths: vi.fn(async () => []), choosePath: vi.fn(async () => null) }));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(openProjectWithPolicy).mockClear();
  vi.mocked(openRemoteProject).mockClear();
  remote.session = null;
  vi.mocked(choosePaths).mockReset();
  vi.spyOn(commands, "projectTrustStatus").mockResolvedValue({
    status: "ok",
    data: { root: "/work", trusted: true, decided: true },
  });
  vi.spyOn(commands, "scaffoldFreeName").mockImplementation(async (_location, base) => ({ status: "ok", data: base }));
  useProject.setState({ project: null, settings: null, lightEdit: false });
});

const created = (root: string) => ({ status: "ok" as const, data: root });
const discovered = (path: string, root: string) => ({ path, root, relative_path: path.slice(root.length + 1) });

it.each(["create", "manage"] as const)(
  "merges folder selections and adds only checked projects in %s mode",
  async (mode) => {
    const project = {
      root: mode === "manage" ? "/work/workspace" : "/work/one/linked",
      name: "Workspace",
      trusted: true,
      isGit: false,
      settings: {},
      workspace: mode === "manage" ? { name: "Workspace", projects: ["/work/one/linked"], version: 1 } : null,
    };
    useProject.setState({ project, settings: {} } as never);
    vi.mocked(choosePaths).mockResolvedValue(["/work/one", "/work/two", "/work/empty", "/work/one/direct"]);
    const scan = vi.spyOn(commands, "workspaceDiscoverProjects").mockResolvedValue({
      status: "ok",
      data: {
        direct: ["/work/empty", "/work/one/direct"],
        projects: [
          discovered("/work/one/linked", "/work/one"),
          discovered("/work/one/direct", "/work/one"),
          discovered("/work/one/frontend", "/work/one"),
          discovered("/work/two/group/backend", "/work/two"),
        ],
        truncated: false,
      },
    });
    const create = vi.spyOn(commands, "workspaceCreate").mockResolvedValue(created("/work/workspace"));
    const update = vi.spyOn(commands, "workspaceUpdate").mockResolvedValue({ status: "ok", data: project } as never);
    showWorkspaceDialog(mode);
    render(<WorkspaceDialogHost />);
    fireEvent.click(screen.getByRole("button", { name: "Add Projects…" }));
    const linked = await screen.findByRole("checkbox", { name: "linked" });
    expect(scan).toHaveBeenCalledWith(expect.any(Number), [
      "/work/one",
      "/work/two",
      "/work/empty",
      "/work/one/direct",
    ]);
    expect(linked).toBeDisabled();
    expect(linked).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "direct" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "direct" })).not.toBeChecked();
    expect(screen.getAllByText("Already linked")).toHaveLength(2);
    expect(screen.getByRole("checkbox", { name: "frontend" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "group/backend" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Select None" }));
    expect(screen.getByRole("button", { name: "Add Selected" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Select All" }));
    expect(linked).not.toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: "group/backend" }));
    fireEvent.click(screen.getByRole("button", { name: "Add Selected" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: mode === "create" ? /^Create$/ : /^Apply$/ }));
    const included = ["/work/one/linked", "/work/empty", "/work/one/direct", "/work/one/frontend"];
    await waitFor(() =>
      mode === "create"
        ? expect(create).toHaveBeenCalledWith("/work/one/workspace", "Workspace", included, false)
        : expect(update).toHaveBeenCalledWith("Workspace", included),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  },
);

it("adds direct and empty folders without a checklist and retains an entry-limit warning", async () => {
  vi.mocked(choosePaths).mockResolvedValue(["/work/direct", "/work/empty"]);
  vi.spyOn(commands, "workspaceDiscoverProjects").mockResolvedValue({
    status: "ok",
    data: { direct: ["/work/direct", "/work/empty"], projects: [], truncated: true },
  });
  showWorkspaceDialog("create");
  render(<WorkspaceDialogHost />);
  fireEvent.click(screen.getByRole("button", { name: "Add Projects…" }));
  expect(await screen.findAllByRole("listitem")).toHaveLength(2);
  expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("Search stopped at the entry limit.");
});

it("returns from the checklist without adding unchecked projects", async () => {
  vi.mocked(choosePaths).mockResolvedValue(["/work"]);
  vi.spyOn(commands, "workspaceDiscoverProjects").mockResolvedValue({
    status: "ok",
    data: { direct: [], projects: [discovered("/work/app", "/work")], truncated: false },
  });
  showWorkspaceDialog("create");
  render(<WorkspaceDialogHost />);
  fireEvent.click(screen.getByRole("button", { name: "Add Projects…" }));
  fireEvent.click(await screen.findByRole("button", { name: "Back" }));
  expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
});

it("cancels scanning on the window's host on close and ignores late results (#9085)", async () => {
  vi.mocked(choosePaths).mockResolvedValue(["/work"]);
  let finish!: (result: { status: "ok"; data: ProjectDiscovery }) => void;
  const scan = vi.spyOn(commands, "workspaceDiscoverProjects").mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const cancel = vi.spyOn(commands, "cancelRequest").mockResolvedValue();
  showWorkspaceDialog("create");
  render(<WorkspaceDialogHost />);
  fireEvent.click(screen.getByRole("button", { name: "Add Projects…" }));
  expect(await screen.findByRole("status")).toHaveTextContent("Searching for projects…");
  expect(screen.getByRole("button", { name: "Add Projects…" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(cancel).toHaveBeenCalledWith(scan.mock.calls[0]![0]);
  await act(async () =>
    finish({ status: "ok", data: { direct: [], projects: [discovered("/work/app", "/work")], truncated: false } }),
  );
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("does not scan when the folder chooser is cancelled", async () => {
  vi.mocked(choosePaths).mockResolvedValue([]);
  const scan = vi.spyOn(commands, "workspaceDiscoverProjects");
  showWorkspaceDialog("create");
  render(<WorkspaceDialogHost />);
  fireEvent.click(screen.getByRole("button", { name: "Add Projects…" }));
  await waitFor(() => expect(choosePaths).toHaveBeenCalled());
  expect(scan).not.toHaveBeenCalled();
});

it("creates a workspace from the pending project field without an extra Add click", async () => {
  const save = vi.spyOn(commands, "workspaceCreate").mockResolvedValue(created("/work/full"));
  showWorkspaceDialog("create");
  render(<WorkspaceDialogHost />);
  fireEvent.change(screen.getByLabelText("Workspace location"), { target: { value: "/work/full" } });
  fireEvent.change(screen.getByLabelText("Project folder path"), { target: { value: "/work/frontend" } });
  fireEvent.click(screen.getByRole("button", { name: /^Create$/ }));
  await waitFor(() => expect(save).toHaveBeenCalledWith("/work/full", "Workspace", ["/work/frontend"], false));
  expect(openProjectWithPolicy).toHaveBeenCalledWith("/work/full");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

it("uses the shared opening policy after creation from an already open project", async () => {
  useProject.setState({
    project: { root: "/work/frontend", name: "frontend", trusted: true, isGit: false, settings: {} },
    settings: { general: { openProjectIn: "ask" } },
  } as never);
  vi.spyOn(commands, "workspaceCreate").mockResolvedValue(created("/work/full"));
  showWorkspaceDialog("create");
  render(<WorkspaceDialogHost />);
  fireEvent.change(screen.getByLabelText("Workspace location"), { target: { value: "/work/full" } });
  fireEvent.click(screen.getByRole("button", { name: /^Create$/ }));
  await waitFor(() => expect(openProjectWithPolicy).toHaveBeenCalledWith("/work/full"));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

it("opens a workspace created in a remote window on that window's host (#9085)", async () => {
  remote.session = { target: { kind: "ssh", config: "box" } };
  useProject.setState({
    project: { root: "/srv/app", name: "app", trusted: true, isGit: false, settings: {} },
    settings: {},
  } as never);
  vi.spyOn(commands, "workspaceCreate").mockResolvedValue(created("/srv/workspace"));
  showWorkspaceDialog("create");
  render(<WorkspaceDialogHost />);
  expect(screen.getByLabelText("Workspace location")).toHaveValue("/srv/workspace");
  fireEvent.click(screen.getByRole("button", { name: /^Create$/ }));
  await waitFor(() => expect(openRemoteProject).toHaveBeenCalledWith({ kind: "ssh", config: "box" }, "/srv/workspace"));
  expect(commands.workspaceCreate).toHaveBeenCalledWith("/srv/workspace", "Workspace", ["/srv/app"], false);
  expect(openProjectWithPolicy).not.toHaveBeenCalled();
});

it("retains the form and linked folders when saving fails", async () => {
  vi.spyOn(commands, "workspaceCreate").mockResolvedValue({
    status: "error",
    error: { kind: "invalidArgument", message: "Folder does not exist" },
  } as never);
  showWorkspaceDialog("create");
  render(<WorkspaceDialogHost />);
  fireEvent.change(screen.getByLabelText("Workspace location"), { target: { value: "/work/full" } });
  fireEvent.change(screen.getByLabelText("Project folder path"), { target: { value: "/work/missing" } });
  fireEvent.click(screen.getByRole("button", { name: /^Create$/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Folder does not exist");
  expect(screen.getByLabelText("Project folder path")).toHaveValue("/work/missing");
  fireEvent.click(screen.getByRole("button", { name: /^Cancel$/ }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it.each(["restricted", "cancelled"])("retains Manage Workspace when project trust is %s", async (decision) => {
  useProject.setState({
    project: {
      root: "/work/primary",
      name: "primary",
      trusted: true,
      isGit: false,
      settings: {},
      workspace: { version: 1, name: "primary", projects: ["/work/primary"] },
    },
  } as never);
  vi.mocked(commands.projectTrustStatus).mockResolvedValue({
    status: "ok",
    data: { root: "/work/restricted", trusted: false, decided: true },
  });
  const update = vi.spyOn(commands, "workspaceUpdate");
  const dispose = provideProjectTrustPrompt(async () => decision !== "cancelled");
  try {
    showWorkspaceDialog("manage");
    render(<WorkspaceDialogHost />);
    fireEvent.change(screen.getByLabelText("Project folder path"), { target: { value: "/work/restricted" } });
    fireEvent.click(screen.getByRole("button", { name: /^Apply$/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: /^Apply$/ })).toBeEnabled());
    expect(update).not.toHaveBeenCalled();
    if (decision === "restricted") {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Cannot attach /work/restricted because it is restricted. Open it separately and choose Trust Project, then attach it again.",
      );
    } else expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Project folder path")).toHaveValue("/work/restricted");
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/ }));
  } finally {
    dispose();
  }
});

it("asks about trust for each project before creating the workspace", async () => {
  const create = vi.spyOn(commands, "workspaceCreate").mockResolvedValue(created("/work/full"));
  const trust = vi.fn(async (_path: string) => {
    expect(create).not.toHaveBeenCalled();
    return true;
  });
  const dispose = provideProjectTrustPrompt(trust);
  try {
    showWorkspaceDialog("create");
    render(<WorkspaceDialogHost />);
    fireEvent.change(screen.getByLabelText("Workspace location"), { target: { value: "/work/full" } });
    fireEvent.change(screen.getByLabelText("Project folder path"), { target: { value: "/work/frontend" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.change(screen.getByLabelText("Project folder path"), { target: { value: "/work/backend" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(openProjectWithPolicy).toHaveBeenCalledWith("/work/full"));
  } finally {
    dispose();
  }
  expect(trust.mock.calls.map(([path]) => path)).toEqual(["/work/frontend", "/work/backend"]);
});

it.each(["restricted", "cancelled"])("keeps the New Workspace form when project trust is %s", async (decision) => {
  vi.mocked(commands.projectTrustStatus).mockResolvedValue({
    status: "ok",
    data: { root: "/work/restricted", trusted: false, decided: true },
  });
  const create = vi.spyOn(commands, "workspaceCreate").mockResolvedValue(created("/work/full"));
  const dispose = provideProjectTrustPrompt(async () => decision !== "cancelled");
  try {
    showWorkspaceDialog("create");
    render(<WorkspaceDialogHost />);
    fireEvent.change(screen.getByLabelText("Workspace location"), { target: { value: "/work/full" } });
    fireEvent.change(screen.getByLabelText("Project folder path"), { target: { value: "/work/restricted" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(screen.getByLabelText("Workspace location")).toHaveFocus());
  } finally {
    dispose();
  }
  expect(create).not.toHaveBeenCalled();
  expect(openProjectWithPolicy).not.toHaveBeenCalled();
  if (decision === "restricted")
    expect(screen.getByRole("alert")).toHaveTextContent("Cannot attach /work/restricted because it is restricted.");
  else expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByLabelText("Project folder path")).toHaveValue("/work/restricted");
});

const existing = (open = false, projects = ["/work/storefront", "/work/billing"]) => ({
  status: "ok" as const,
  data: { root: "/work/shop", workspace: { version: 1, name: "Shop", projects }, open },
});

/** New Workspace filled in for a folder that already has one, with Create pressed. */
async function createOverExisting() {
  showWorkspaceDialog("create");
  render(
    <>
      <WorkspaceDialogHost />
      <MessagesHost />
    </>,
  );
  fireEvent.change(screen.getByLabelText("Workspace name"), { target: { value: "Mine" } });
  fireEvent.change(screen.getByLabelText("Workspace location"), { target: { value: "/work/shop" } });
  for (const path of ["/work/storefront", "/work/notifications"]) {
    fireEvent.change(screen.getByLabelText("Project folder path"), { target: { value: path } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
  }
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  return screen.findByRole("dialog", { name: "Workspace Already Exists" });
}

it("opens the workspace that is already at the location", async () => {
  const create = vi.spyOn(commands, "workspaceCreate").mockResolvedValue(existing());
  const question = await createOverExisting();
  expect(question).toHaveTextContent(
    '/work/shop already contains the workspace "Shop" with these projects: storefront, billing.',
  );
  fireEvent.click(within(question).getByRole("button", { name: "Open Existing" }));
  await waitFor(() => expect(openProjectWithPolicy).toHaveBeenCalledWith("/work/shop"));
  expect(create).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

it("replaces the existing workspace without asking about trust again", async () => {
  const create = vi
    .spyOn(commands, "workspaceCreate")
    .mockResolvedValueOnce(existing())
    .mockResolvedValueOnce(created("/work/shop"));
  const trust = vi.fn(async (..._args: unknown[]) => true);
  const dispose = provideProjectTrustPrompt(trust);
  try {
    fireEvent.click(within(await createOverExisting()).getByRole("button", { name: "Replace" }));
    await waitFor(() => expect(openProjectWithPolicy).toHaveBeenCalledWith("/work/shop"));
  } finally {
    dispose();
  }
  const projects = ["/work/storefront", "/work/notifications"];
  expect(create.mock.calls).toEqual([
    ["/work/shop", "Mine", projects, false],
    ["/work/shop", "Mine", projects, true],
  ]);
  expect(trust.mock.calls).toEqual(projects.map((path) => [path, "current", false]));
});

it("reaches all choices by keyboard and returns to the location on Escape", async () => {
  vi.spyOn(commands, "workspaceCreate").mockResolvedValue(existing());
  const user = userEvent.setup();
  const question = await createOverExisting();
  const button = (name: string) => within(question).getByRole("button", { name });
  expect(button("Open Existing")).toHaveFocus();
  const visited = new Set<Element | null>();
  for (let i = 0; i < 5; i++) {
    // oxlint-disable-next-line no-await-in-loop -- each Tab starts at the previous focus
    await user.tab();
    visited.add(document.activeElement);
  }
  expect(visited.has(button("Replace"))).toBe(true);
  expect(visited.has(button("Cancel"))).toBe(true);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.getByLabelText("Workspace location")).toHaveFocus());
});

it("returns to the filled form when the question is cancelled", async () => {
  vi.spyOn(commands, "workspaceCreate").mockResolvedValue(existing());
  fireEvent.click(within(await createOverExisting()).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
  expect(screen.getByLabelText("Workspace name")).toHaveValue("Mine");
  expect(screen.getByLabelText("Workspace location")).toHaveValue("/work/shop");
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(openProjectWithPolicy).not.toHaveBeenCalled();
});

it.each(["focused", "current"] as const)("shows the window of an open workspace (%s)", async (kind) => {
  vi.spyOn(commands, "workspaceCreate").mockResolvedValue(existing(true, []));
  const show = vi
    .spyOn(commands, "windowOpenProject")
    .mockResolvedValue({ status: "ok", data: kind === "focused" ? { kind, label: "project-2" } : { kind } });
  const question = await createOverExisting();
  expect(question).toHaveTextContent('/work/shop already contains the workspace "Shop". It has no projects.');
  expect(question).toHaveTextContent("It is open in a window. To change its projects, use Manage Workspace there.");
  expect(within(question).queryByRole("button", { name: "Replace" })).not.toBeInTheDocument();
  fireEvent.click(within(question).getByRole("button", { name: "Open Existing" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(show).toHaveBeenCalledWith("/work/shop", false, [], false, null, null);
  // Closed while the question was shown: it opens like any other project.
  expect(openProjectWithPolicy).toHaveBeenCalledTimes(kind === "focused" ? 0 : 1);
});

it("counts the projects of the existing workspace it does not name", async () => {
  const projects = ["a", "b", "c", "d", "e", "f", "g"].map((name) => `/work/${name}`);
  vi.spyOn(commands, "workspaceCreate").mockResolvedValue(existing(false, projects));
  expect(await createOverExisting()).toHaveTextContent("with these projects: a, b, c, d, e and 2 more.");
});

it("proposes a free folder next to the project and keeps a location typed meanwhile", async () => {
  useProject.setState({
    project: { root: "/work/frontend", name: "frontend", trusted: true, isGit: false, settings: {} },
    settings: {},
  } as never);
  let answer!: (result: { status: "ok"; data: string }) => void;
  const free = vi
    .mocked(commands.scaffoldFreeName)
    .mockResolvedValueOnce({ status: "ok", data: "workspace1" })
    .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  showWorkspaceDialog("create");
  render(<WorkspaceDialogHost />);
  await waitFor(() => expect(screen.getByLabelText("Workspace location")).toHaveValue("/work/workspace1"));
  expect(free).toHaveBeenCalledWith("/work", "workspace");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  act(() => showWorkspaceDialog("create"));
  fireEvent.change(screen.getByLabelText("Workspace location"), { target: { value: "/work/mine" } });
  await act(async () => answer({ status: "ok", data: "workspace1" }));
  expect(screen.getByLabelText("Workspace location")).toHaveValue("/work/mine");
});
