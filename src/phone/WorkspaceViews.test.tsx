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
  pinned: false,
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
    onOpen: vi.fn(),
    onClose: vi.fn(),
    onRemove: vi.fn(),
    onAllow: vi.fn(),
    onFolder: vi.fn(),
    onConnections: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  useFormFactor.setState({ formFactor: "phone", touch: true });
});
afterEach(() => {
  useFormFactor.setState({ formFactor: "desktop", touch: false });
  vi.restoreAllMocks();
});

it("mirrors Desktop ProjectPopup with Open… host chooser and disambiguates same-named hosts", () => {
  const other = { ...desktop, id: "8765432190" };
  const onFolder = vi.fn();
  const onConnections = vi.fn();
  render(
    <WorkspaceHome
      {...makeProps({
        hosts: [desktop, other, server],
        workspaces: [],
        onFolder,
        onConnections,
      })}
    />,
  );
  expect(screen.queryByRole("navigation", { name: "OpenIDEA" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Open…" }));
  const chooser = within(screen.getByRole("dialog", { name: "Open Project" }));
  fireEvent.click(chooser.getByRole("button", { name: /Studio · 87654321/ }));
  expect(onFolder).toHaveBeenCalledExactlyOnceWith(other);

  fireEvent.click(screen.getByRole("button", { name: /Connections…/ }));
  expect(onConnections).toHaveBeenCalledOnce();
});

it("opens folder browser directly without chooser when only one host is saved", () => {
  const onFolder = vi.fn();
  render(<WorkspaceHome {...makeProps({ hosts: [desktop], workspaces: [studio], onFolder })} />);
  fireEvent.click(screen.getByRole("button", { name: "Open…" }));
  expect(onFolder).toHaveBeenCalledExactlyOnceWith(desktop);
});

it("shows local, bridged remote, and direct projects cleanly and offers direct upgrade", () => {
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
  render(<WorkspaceHome {...makeProps({ workspaces: [studio, orbit, via, viaP2p], onOpen, onAllow })} />);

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
});

it("searches projects across hosts by project or host name", () => {
  const many = Array.from({ length: 6 }, (_, i) => ({
    ...studio,
    key: `studio-p${i}`,
    name: `service-${i}`,
    path: `/users/dev/service-${i}`,
    displayPath: `~/service-${i}`,
    open: false,
    openedAtMs: 100 - i,
  }));
  render(<WorkspaceHome {...makeProps({ hosts: [desktop, server], workspaces: [...many, orbit, via] })} />);
  const search = screen.getByRole("textbox", { name: "Search projects" });
  fireEvent.change(search, { target: { value: "Lab" } });
  expect(screen.getByRole("button", { name: /Open app on Lab via Studio/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: /Open app on Orbit/ })).toBeNull();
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

it("shows checkout paths when two projects on the same host share a name in WorkspacePicker", () => {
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
  const search = screen.getByRole("textbox", { name: "Search projects" });
  search.focus();
  await user.keyboard("{ArrowDown}");
  expect(document.activeElement).toHaveAttribute("data-workspace-row", "");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", { name: "Switch Project" })).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("filters projects with 1-tap host chips without hiding Connections or Open", () => {
  render(<WorkspaceHome {...makeProps({ hosts: [desktop, server], workspaces: [studio, orbit, via] })} />);
  const chips = within(screen.getByRole("group", { name: "Filter hosts" }));
  fireEvent.click(chips.getByRole("button", { name: "Orbit" }));
  expect(screen.getByRole("button", { name: /Open app on Orbit/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: /Open app on Studio/ })).toBeNull();
  expect(screen.getByRole("button", { name: /Connections…/ })).toBeVisible();
  fireEvent.click(chips.getByRole("button", { name: "All" }));
  expect(screen.getByRole("button", { name: /Open app on Studio/ })).toBeVisible();
});

it("deduplicates bridged and direct P2P routes, hiding desktop downgrade while offering direct upgrade", () => {
  const peerId = "ab".repeat(32);
  const directPeer: PhoneHost = { id: peerId, name: "Orbit", transport: "iroh", host: true };
  const directCopy = projectAt(directPeer, "/work/checkout-api");
  const bridgedCopy: Workspace = {
    ...projectAt({ ...desktop, connected: true }, `iroh://${peerId}/work/checkout-api`),
    hostName: "Orbit",
    open: true,
  };
  const onOpen = vi.fn();
  const onClose = vi.fn();
  const onRemove = vi.fn();
  const { unmount } = render(
    <WorkspaceHome
      {...makeProps({
        hosts: [{ ...desktop, connected: true }, directPeer],
        workspaces: [bridgedCopy, directCopy],
        onOpen,
        onClose,
        onRemove,
      })}
    />,
  );

  expect(screen.getAllByRole("button", { name: /Open checkout-api/ })).toHaveLength(1);
  expect(screen.queryByText(/Orbit \(2\)/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Actions for checkout-api on Orbit/ }));
  expect(screen.queryByRole("menuitem", { name: /Route via/ })).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "Close Project" }));
  expect(onClose).toHaveBeenCalledExactlyOnceWith(bridgedCopy);
  fireEvent.click(screen.getByRole("button", { name: /Actions for checkout-api on Orbit/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove from Recent Projects" }));
  expect(onRemove).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ hostId: peerId, path: "/work/checkout-api" }),
    [bridgedCopy],
  );
  unmount();

  // When the bridged route is active, offer upgrading to the saved direct P2P route.
  render(
    <WorkspaceHome
      {...makeProps({
        hosts: [{ ...desktop, connected: true }, directPeer],
        workspaces: [bridgedCopy, directCopy],
        current: bridgedCopy,
        onOpen,
      })}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Actions for checkout-api on Orbit via Studio/ }));
  expect(screen.queryByRole("menuitem", { name: /Connect without/ })).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "Open directly on Orbit" }));
  expect(onOpen).toHaveBeenCalledWith(directCopy);
});
