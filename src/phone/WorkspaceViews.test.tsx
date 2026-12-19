import { useState, type ComponentProps } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useFormFactor } from "@/platform/formFactor";
import { projectAt } from "./catalog";
import { ConnectionDetailView, ConnectionsView, ProjectRow, WorkspaceHome, WorkspacePicker } from "./WorkspaceViews";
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

function makeProps(overrides: Partial<ComponentProps<typeof WorkspaceHome>> = {}) {
  return {
    hosts: [desktop, server],
    workspaces: [studio, orbit, via],
    selectedHostId: null as string | null,
    onSelectHost: vi.fn(),
    onOpen: vi.fn(),
    onClose: vi.fn(),
    onRemove: vi.fn(),
    onAllow: vi.fn(),
    onConnect: vi.fn(),
    onRefreshHost: vi.fn(),
    onFolder: vi.fn(),
    onConnections: vi.fn(),
    ...overrides,
  };
}

function StatefulHome(overrides: Partial<ComponentProps<typeof WorkspaceHome>> = {}) {
  const [selectedHostId, setSelectedHostId] = useState<string | null>(overrides.selectedHostId ?? null);
  const props = makeProps({
    ...overrides,
    selectedHostId,
    onSelectHost: (id) => {
      setSelectedHostId(id);
      overrides.onSelectHost?.(id);
    },
  });
  return <WorkspaceHome {...props} />;
}

beforeEach(() => {
  useFormFactor.setState({ formFactor: "phone", touch: true });
});
afterEach(() => {
  useFormFactor.setState({ formFactor: "desktop", touch: false });
  vi.restoreAllMocks();
});

it("shows flat Projects with host filter pills and disambiguates same-named hosts", () => {
  const other = { ...desktop, id: "8765432190" };
  const onConnect = vi.fn();
  const onFolder = vi.fn();
  render(<StatefulHome hosts={[desktop, other, server]} workspaces={[]} onConnect={onConnect} onFolder={onFolder} />);
  expect(screen.queryByRole("navigation", { name: "OpenIDEA" })).toBeNull();
  expect(screen.getByRole("heading", { name: "Projects" })).toBeVisible();
  expect(onConnect).not.toHaveBeenCalled();

  const otherPill = screen.getByRole("tab", { name: "Studio · 87654321" });
  fireEvent.click(otherPill);
  expect(otherPill).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("button", { name: "Open Folder" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  expect(onConnect).toHaveBeenCalledExactlyOnceWith(other);
  fireEvent.click(screen.getByRole("button", { name: "Open Folder" }));
  expect(onFolder).toHaveBeenCalledExactlyOnceWith(other);
});

it("shows local, bridged remote, and direct projects cleanly and scopes when filtering by host", () => {
  const viaP2p: Workspace = {
    ...studio,
    key: "thinkpad-app",
    hostName: "ThinkPad",
    via: desktop.name,
    transport: "iroh",
    path: "iroh://thinkpad/work/app",
    displayPath: "/work/app",
    open: false,
  };
  const onOpen = vi.fn();
  const onAllow = vi.fn();
  const onFolder = vi.fn();
  render(
    <StatefulHome workspaces={[studio, orbit, via, viaP2p]} onOpen={onOpen} onAllow={onAllow} onFolder={onFolder} />,
  );

  const localRow = screen.getByRole("button", { name: /Open app on Studio/ });
  const bridgedRow = screen.getByRole("button", { name: /Open app on Lab via Studio/ });
  const bridgedP2pRow = screen.getByRole("button", { name: /Open app on ThinkPad via Studio/ });
  const directRow = screen.getByRole("button", { name: /Open app on Orbit/ });

  expect(localRow.querySelector("[data-remote-hops]")).toBeNull();
  expect(localRow.querySelector("[data-remote-hop]")).toBeNull();
  expect(directRow.querySelector("[data-remote-hops]")).toBeNull();
  expect(directRow.querySelector("[data-remote-hop]")).toBeNull();
  expect(bridgedRow.querySelector('[data-remote-hops="iroh->ssh"]')).not.toBeNull();
  expect(bridgedRow.querySelector("[data-remote-hop]")).not.toBeNull();
  expect(bridgedP2pRow.querySelector('[data-remote-hops="iroh->iroh"]')).not.toBeNull();
  expect(bridgedP2pRow.querySelector("[data-remote-hop]")).not.toBeNull();

  fireEvent.click(bridgedRow);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(via);

  fireEvent.click(screen.getByRole("button", { name: /Actions for app on Lab via Studio/ }));
  expect(screen.queryByRole("menuitem", { name: "Pin" })).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "Connect without Studio" }));
  expect(onAllow).toHaveBeenCalledExactlyOnceWith(via);

  // Scoping to Studio hides Orbit's projects and exposes Open Folder directly.
  fireEvent.click(screen.getByRole("tab", { name: "Studio" }));
  expect(screen.queryByRole("button", { name: /Open app on Orbit/ })).toBeNull();
  expect(screen.getByRole("button", { name: /Open app on Lab via Studio/ })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Open Folder" }));
  expect(onFolder).toHaveBeenCalledExactlyOnceWith(desktop);
});

it("searches projects across hosts and within a selected host", () => {
  const many = Array.from({ length: 6 }, (_, i) => ({
    ...studio,
    key: `studio-p${i}`,
    name: `service-${i}`,
    path: `/users/dev/service-${i}`,
    displayPath: `~/service-${i}`,
    open: false,
    openedAtMs: 100 - i,
  }));
  render(<StatefulHome hosts={[desktop, server]} workspaces={[...many, orbit, via]} />);
  const search = screen.getByRole("textbox", { name: "Search projects or hosts" });
  fireEvent.change(search, { target: { value: "Lab" } });
  expect(screen.getByRole("button", { name: /Open app on Lab via Studio/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: /Open app on Orbit/ })).toBeNull();

  fireEvent.change(search, { target: { value: "" } });
  fireEvent.click(screen.getByRole("tab", { name: "Orbit" }));
  expect(screen.getByRole("textbox", { name: "Search on Orbit" })).toBeVisible();
  expect(screen.queryByRole("button", { name: /service-0/ })).toBeNull();
  expect(screen.getByRole("button", { name: /Open app on Orbit/ })).toBeVisible();
});

it("renders ConnectionsView grouped into Paired Computers and Direct Connections", () => {
  const onSelect = vi.fn();
  const onAdd = vi.fn();
  const onBack = vi.fn();
  render(
    <ConnectionsView
      hosts={[{ ...desktop, connected: true, relayed: false, rttMs: 12 }, server]}
      workspaces={[studio, orbit]}
      onBack={onBack}
      onAdd={onAdd}
      onSelect={onSelect}
    />,
  );
  expect(screen.getByText("Paired Computers")).toBeVisible();
  expect(screen.getByText("Direct Connections")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /Studio.*Direct · 12 ms/ }));
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: desktop.id }));
  fireEvent.click(screen.getByRole("button", { name: "Add Connection" }));
  expect(onAdd).toHaveBeenCalledOnce();
});

it("shows connection status, direct upgrade, rename, and delete in ConnectionDetailView", () => {
  const peer = { ...desktop, connected: true, relayed: true, rttMs: 19 };
  const onRename = vi.fn();
  const onForget = vi.fn();
  const onAllow = vi.fn();
  const onConnect = vi.fn();
  const { rerender } = render(
    <ConnectionDetailView
      host={peer}
      hosts={[peer]}
      projects={[studio, via]}
      onBack={vi.fn()}
      onConnect={onConnect}
      onRename={onRename}
      onAllow={onAllow}
      onForget={onForget}
    />,
  );
  expect(screen.getByText("Relay · 19 ms")).toBeVisible();
  expect(screen.getByText("Lab")).toBeVisible();
  expect(screen.getByText("SSH")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Connect directly to Lab" }));
  expect(onAllow).toHaveBeenCalledExactlyOnceWith(via);

  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  fireEvent(window, new Event("offline"));
  rerender(
    <ConnectionDetailView
      host={peer}
      hosts={[peer]}
      projects={[studio, via]}
      onBack={vi.fn()}
      onConnect={onConnect}
      onRename={onRename}
      onAllow={onAllow}
      onForget={onForget}
    />,
  );
  expect(screen.getByText("Saved connection")).toBeVisible();
  expect(screen.queryByText(/19 ms/)).toBeNull();

  fireEvent.change(screen.getByLabelText("Display name on this phone"), { target: { value: " Office " } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(onRename).toHaveBeenCalledExactlyOnceWith(peer, "Office");

  fireEvent.click(screen.getByRole("button", { name: "Delete Connection…" }));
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

it("marks a closed Previous copy as recent and disambiguates matching host and project names in WorkspacePicker", () => {
  const previous = { ...orbit, hostName: studio.hostName };
  const recent = { ...previous, open: false };
  const onOpen = vi.fn();
  render(
    <WorkspacePicker
      {...makeProps({
        hosts: [desktop, { ...server, name: desktop.name }],
        workspaces: [studio, recent],
        current: studio,
        previous,
        onOpen,
      })}
      onDismiss={vi.fn()}
    />,
  );
  const dialog = within(screen.getByRole("dialog", { name: "Switch Project" }));
  expect(dialog.getByText("Open Projects")).toBeVisible();
  expect(dialog.getByText("Recent Projects")).toBeVisible();
  const button = dialog.getByRole("button", { name: /Open app on .*Previous/ });
  expect(button).toBeVisible();
  fireEvent.click(button);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(recent);
});

it("shows the checkout path when two projects on the same host share a name", () => {
  const a = { ...projectAt(desktop, "/work/a/app"), open: true };
  const b = { ...projectAt(desktop, "/work/b/app"), open: false };
  render(
    <WorkspacePicker
      {...makeProps({
        hosts: [desktop],
        workspaces: [a, b],
        current: a,
      })}
      onDismiss={vi.fn()}
    />,
  );
  const dialog = within(screen.getByRole("dialog", { name: "Switch Project" }));
  expect(dialog.getByText("/work/a/app")).toBeVisible();
  expect(dialog.getByText("/work/b/app")).toBeVisible();
});

it("supports keyboard row navigation and returns focus to the trigger when WorkspacePicker closes", async () => {
  const user = userEvent.setup();
  const many = Array.from({ length: 5 }, (_, i) => ({
    ...studio,
    key: `p${i}`,
    name: `proj-${i}`,
    path: `/work/proj-${i}`,
    displayPath: `~/proj-${i}`,
    open: i === 0,
  }));
  function Harness() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Open Switcher
        </button>
        {open && (
          <WorkspacePicker
            {...makeProps({
              hosts: [desktop],
              workspaces: many,
              current: many[0]!,
              previous: many[1]!,
            })}
            onDismiss={() => setOpen(false)}
          />
        )}
      </>
    );
  }
  render(<Harness />);
  const trigger = screen.getByRole("button", { name: "Open Switcher" });
  await user.click(trigger);
  const search = screen.getByRole("textbox", { name: "Search projects or hosts" });
  search.focus();
  await user.keyboard("{ArrowDown}");
  expect(document.activeElement).toHaveAttribute("data-workspace-row", "");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", { name: "Switch Project" })).toBeNull();
  expect(document.activeElement).toBe(trigger);
});
