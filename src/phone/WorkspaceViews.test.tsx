import { useState, type ComponentProps } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useFormFactor } from "@/platform/formFactor";
import { projectAt } from "./catalog";
import { ProjectRow, WorkspaceHome, WorkspacePicker } from "./WorkspaceViews";
import type { PhoneHost, Workspace } from "@/platform/phoneWorkspace";

const desktop: PhoneHost = { id: "0123456789", name: "Studio", transport: "iroh", host: false };
const server: PhoneHost = { id: "9876543210", name: "Orbit", transport: "ssh", host: true };
const studio: Workspace = {
  key: "studio-app",
  hostId: desktop.id,
  hostName: desktop.name,
  name: "app",
  displayPath: "~/app",
  path: "/users/dev/app",
  branch: "main",
  openedAtMs: null,
  transport: "iroh",
  pinned: false,
  open: true,
  synced: Date.now(),
};
const orbit: Workspace = {
  ...studio,
  key: "orbit-app",
  hostName: server.name,
  hostId: server.id,
  pinned: true,
  transport: "ssh",
};
const via: Workspace = {
  ...studio,
  key: "lab-app",
  hostName: "Lab",
  via: desktop.name,
  transport: "ssh",
  path: "ssh://lab/work/app",
  displayPath: "/work/app",
  open: false,
};

function home(overrides: Partial<ComponentProps<typeof WorkspaceHome>> = {}) {
  const props = {
    hosts: [desktop, server],
    workspaces: [studio, orbit, via],
    resume: studio,
    pending: (key?: string) => (key === undefined ? 3 : key === orbit.key ? 2 : 0),
    inbox: <div>Inbox content</div>,
    onOpen: vi.fn(),
    onPin: vi.fn(),
    onRemove: vi.fn(),
    onAdd: vi.fn(),
    onConnect: vi.fn(),
    onForget: vi.fn(),
    onRename: vi.fn(),
    onAlerts: vi.fn(),
    onAllow: vi.fn(),
    onFolder: vi.fn(),
    ...overrides,
  };
  render(<WorkspaceHome {...props} />);
  return props;
}

beforeEach(() => {
  useFormFactor.setState({ formFactor: "phone", touch: true });
});
afterEach(() => {
  useFormFactor.setState({ formFactor: "desktop", touch: false });
  vi.restoreAllMocks();
});

it("starts on Hosts with saved peers but no projects and never guesses which same-named peer to connect to", () => {
  const other = { ...desktop, id: "8765432190" };
  const { onConnect } = home({ hosts: [desktop, other, server], workspaces: [], resume: undefined });
  expect(screen.getByRole("button", { name: "Hosts" })).toHaveAttribute("aria-current", "page");
  expect(screen.getByText("Paired Computers")).toBeVisible();
  expect(screen.getByText("Direct Connections")).toBeVisible();
  expect(onConnect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Connect", description: /Studio · 87654321/ }));
  expect(onConnect).toHaveBeenCalledExactlyOnceWith(other);
});

it("offers projects for a live desktop and Connect for a disconnected host", () => {
  const peer = { ...desktop, connected: true };
  const { onConnect } = home({
    hosts: [peer, server],
    workspaces: [],
    resume: undefined,
  });
  expect(screen.getByRole("button", { name: "Connect" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Projects", description: /Studio/ }));
  expect(onConnect).toHaveBeenCalledExactlyOnceWith(peer);
});

it("keeps Resume, project actions, pending decisions and the Inbox count scoped to the correct copy", () => {
  const { onOpen, onPin, onRemove } = home();
  expect(onOpen).not.toHaveBeenCalled();
  expect(screen.getAllByText("app")).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(studio);
  fireEvent.click(screen.getByRole("button", { name: "2 need you" }));
  expect(onOpen).toHaveBeenLastCalledWith(orbit, "pending");
  fireEvent.click(screen.getByRole("button", { name: "Actions for app on Orbit" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Unpin" }));
  expect(onPin).toHaveBeenCalledExactlyOnceWith(orbit);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "LAB /work" } });
  expect(screen.getAllByText("app")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Actions for app on Lab via Studio" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove from Recent Projects" }));
  expect(onRemove).toHaveBeenCalledExactlyOnceWith(via);
  fireEvent.click(screen.getByRole("button", { name: "Inbox, 3 need input" }));
  expect(screen.getByText("Inbox content")).toBeVisible();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("asks which host to browse and expands only matching projects without connecting", () => {
  const { onConnect, onOpen, onFolder } = home();
  fireEvent.click(screen.getByRole("button", { name: "Open Folder" }));
  expect(onFolder).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("menuitem", { name: "Orbit" }));
  expect(onFolder).toHaveBeenCalledExactlyOnceWith(server);
  fireEvent.click(screen.getByRole("button", { name: "Hosts" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "/work/app" } });
  const studioGroup = screen.getByRole("button", { name: /Studio/, expanded: true });
  fireEvent.click(studioGroup);
  expect(screen.queryByText("app")).toBeNull();
  fireEvent.click(studioGroup);
  fireEvent.click(screen.getByRole("button", { name: /Open app on Lab via Studio/ }));
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(via);
  expect(onConnect).not.toHaveBeenCalled();
});

it("shows both hops, offers direct access to the right remote, and can rename or forget the first hop offline", () => {
  const peer = { ...desktop, connected: true, relayed: true, rttMs: 19 };
  const { onRename, onForget, onAllow, onConnect } = home({
    hosts: [peer],
    workspaces: [studio, via],
    initialTab: "hosts",
  });
  const details = () => fireEvent.click(screen.getByRole("button", { name: "Host details for Studio" }));
  details();
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("Relay · 19 ms")).toBeVisible();
  expect(dialog.getByText("Lab")).toBeVisible();
  expect(dialog.getByText("SSH")).toBeVisible();
  fireEvent.click(dialog.getByRole("button", { name: /Connect without Studio/ }));
  expect(onAllow).toHaveBeenCalledExactlyOnceWith(via);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  fireEvent(window, new Event("offline"));
  details();
  expect(screen.getByText("Saved connection")).toBeVisible();
  expect(screen.queryByText(/19 ms/)).toBeNull();
  fireEvent.change(screen.getByLabelText("Display name on this phone"), { target: { value: " Office " } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(onRename).toHaveBeenCalledExactlyOnceWith(peer, "Office");
  details();
  fireEvent.click(screen.getByRole("button", { name: "Forget on This Phone…" }));
  expect(onForget).toHaveBeenCalledExactlyOnceWith(peer);
  expect(onConnect).not.toHaveBeenCalled();
});

it("does not make a missing project openable, but leaves local removal available", () => {
  const onRemove = vi.fn();
  const onOpen = vi.fn();
  render(<ProjectRow workspace={{ ...studio, missing: true }} onOpen={onOpen} onRemove={onRemove} />);
  expect(screen.getByRole("button", { name: /Open app on Studio.*Unavailable/ })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: /Actions for app/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove from Recent Projects" }));
  expect(onOpen).not.toHaveBeenCalled();
  expect(onRemove).toHaveBeenCalledOnce();
});

it("marks a closed Previous copy as recent and disambiguates matching host and project names", () => {
  const previous = { ...orbit, hostName: studio.hostName };
  const recent = { ...previous, open: false };
  const onSelect = vi.fn();
  render(
    <WorkspacePicker
      workspaces={[studio, recent]}
      current={studio}
      previous={previous}
      onSelect={onSelect}
      onHome={vi.fn()}
      onCloseProject={vi.fn()}
      onDismiss={vi.fn()}
    />,
  );
  const group = screen.getByText("Recent Projects").closest("section")!;
  fireEvent.click(within(group).getByRole("button", { name: /Studio · 98765432.*Previous/ }));
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(recent);
});

it("distinguishes unnamed destinations and only shows paths for same-named checkouts on the same one", () => {
  const first = projectAt(desktop, "ssh://ssh-mxph1hzy-1/work/app");
  const copy = projectAt(desktop, "ssh://ssh-mxph1hzy-1/other/app");
  const second = projectAt(desktop, "ssh://ssh-mxph1hzy-2/work/app");
  const onSelect = vi.fn();
  render(
    <WorkspacePicker
      workspaces={[second, first, copy]}
      current={studio}
      onSelect={onSelect}
      onHome={vi.fn()}
      onCloseProject={vi.fn()}
      onDismiss={vi.fn()}
    />,
  );
  const sheet = within(screen.getByRole("dialog"));
  expect(sheet.getByText("/work/app")).toBeVisible();
  expect(sheet.getByText("/other/app")).toBeVisible();
  fireEvent.click(sheet.getByRole("button", { name: "All Hosts" }));
  expect(screen.getByRole("menu")).not.toHaveTextContent("ssh-mxph1hzy");
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "SSH · Remote Server (2)" }));
  expect(sheet.queryByText("/work/app")).toBeNull();
  const row = sheet.getByRole("button", { name: /Open app on Remote Server \(2\) via Studio/ });
  expect(row).toHaveTextContent("SSH · Remote Server (2)");
  fireEvent.click(row);
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(second);
});

it("filters the switch sheet by host and path, selects Previous by keyboard, and returns focus on Escape", async () => {
  const user = userEvent.setup();
  const onSelect = vi.fn();
  function App() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Switch
        </button>
        {open && (
          <WorkspacePicker
            workspaces={[studio, via, orbit]}
            current={studio}
            previous={orbit}
            onSelect={onSelect}
            onHome={vi.fn()}
            onCloseProject={vi.fn()}
            onDismiss={() => setOpen(false)}
          />
        )}
      </>
    );
  }
  render(<App />);
  const trigger = screen.getByRole("button", { name: "Switch" });
  await user.click(trigger);
  expect(screen.getByRole("dialog", { name: "Switch Project" })).toHaveFocus();
  expect(screen.getByRole("button", { name: /Open app on Studio.*Current/ })).toHaveAttribute("aria-current", "true");
  expect(screen.getByText("Recent Projects")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "All Hosts" }));
  expect(screen.getByRole("menuitemcheckbox", { name: "SSH · Lab" })).toBeVisible();
  await user.click(screen.getByRole("menuitemcheckbox", { name: "SSH · Orbit" }));
  expect(screen.getByRole("button", { name: "SSH · Orbit" })).toHaveFocus();
  expect(screen.queryByText("Current")).toBeNull();
  const search = screen.getByRole("textbox");
  await user.type(search, "/users/dev");
  await user.keyboard("{ArrowDown}");
  expect(screen.getByRole("button", { name: /Open app on Orbit.*Previous/ })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(orbit);
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(trigger).toHaveFocus();
});
