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
    pending: (key?: string) => (key === undefined ? 3 : key === orbit.key ? 2 : 0),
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

it("shows Hosts directly with no bottom tab bar and never guesses which same-named peer to connect to", () => {
  const other = { ...desktop, id: "8765432190" };
  const { onConnect } = home({ hosts: [desktop, other, server], workspaces: [] });
  expect(screen.queryByRole("navigation", { name: "OpenIDEA" })).toBeNull();
  expect(screen.getByText("Paired Computers")).toBeVisible();
  expect(screen.getByText("Direct Connections")).toBeVisible();
  expect(onConnect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Connect to Studio · 87654321/ }));
  expect(onConnect).toHaveBeenCalledExactlyOnceWith(other);
});

it("offers projects for a live desktop and Connect for a disconnected host", () => {
  const peer = { ...desktop, connected: true };
  const { onConnect } = home({
    hosts: [peer, server],
    workspaces: [],
  });
  expect(screen.getByRole("button", { name: "Connect to Orbit" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Projects on Studio" }));
  expect(onConnect).toHaveBeenCalledExactlyOnceWith(peer);
});

it("shows saved local, bridged remote and direct projects inline under collapsible hosts", () => {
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
  const { onConnect, onOpen, onAllow } = home({ workspaces: [studio, orbit, via, viaP2p] });
  const localRow = screen.getByRole("button", { name: /Open app on Studio/ });
  const bridgedRow = screen.getByRole("button", { name: /Open app on Lab via Studio/ });
  const bridgedP2pRow = screen.getByRole("button", { name: /Open app on ThinkPad via Studio/ });
  const directRow = screen.getByRole("button", { name: /Open app on Orbit/ });
  expect(localRow).toHaveTextContent("Local");
  expect(bridgedRow).toHaveTextContent("SSH · Lab");
  expect(bridgedP2pRow).toHaveTextContent("P2P · ThinkPad");
  expect(directRow).toHaveTextContent("Direct");

  // 1-hop rows show a single corner badge without a bridged hop icon;
  // 2-hop bridged rows show a connected twin-badge chain (P2P -> target) plus the hop icon.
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
  expect(onConnect).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: /Actions for app on Lab via Studio/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Connect without Studio" }));
  expect(onAllow).toHaveBeenCalledExactlyOnceWith(via);

  const studioHeader = screen.getByRole("button", { name: "Collapse projects on Studio" });
  expect(studioHeader).toHaveAttribute("aria-expanded", "true");
  expect(studioHeader).toHaveTextContent("2");
  fireEvent.click(studioHeader);
  expect(screen.queryByRole("button", { name: /Open app on Lab via Studio/ })).toBeNull();
  expect(screen.getByRole("button", { name: /Open app on Orbit/ })).toBeVisible();
  expect(onConnect).not.toHaveBeenCalled();

  const collapsedHeader = screen.getByRole("button", { name: "Expand projects on Studio" });
  expect(collapsedHeader).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(collapsedHeader);
  expect(screen.getByRole("button", { name: /Open app on Lab via Studio/ })).toBeVisible();
  expect(onConnect).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Host details for Studio" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /Projects/ }));
  expect(onConnect).toHaveBeenCalledExactlyOnceWith(desktop);
});

it("searches inline projects across hosts, lets users fold search results, and caps long lists", () => {
  const many = Array.from({ length: 7 }, (_, i) => ({
    ...studio,
    key: `studio-p${i}`,
    name: `service-${i}`,
    path: `/users/dev/service-${i}`,
    displayPath: `~/service-${i}`,
    open: false,
    openedAtMs: 100 - i,
  }));
  home({ hosts: [desktop, server], workspaces: [...many, orbit, via] });
  expect(screen.getByRole("button", { name: /Open service-0 on Studio/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: /Open service-5 on Studio/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show 3 more" }));
  expect(screen.getByRole("button", { name: /Open app on Lab via Studio/ })).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "Collapse projects on Studio" }));
  const search = screen.getByRole("textbox", { name: "Search projects or hosts" });
  fireEvent.change(search, { target: { value: "Lab" } });
  expect(screen.getByRole("button", { name: /Open app on Lab via Studio/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: /Open app on Orbit/ })).toBeNull();

  // Tapping the host header during search folds its matches without clearing the search;
  // updating the query re-expands matching hosts automatically.
  fireEvent.click(screen.getByRole("button", { name: "Collapse projects on Studio" }));
  expect(screen.queryByRole("button", { name: /Open app on Lab via Studio/ })).toBeNull();
  fireEvent.change(search, { target: { value: "service" } });
  expect(screen.getByRole("button", { name: /Open service-0 on Studio/ })).toBeVisible();
});

it("anchors scroll position back to the host top when collapsing a scrolled-past connection", () => {
  home();
  const header = screen.getByRole("button", { name: "Collapse projects on Studio" });
  const item = header.closest("[data-workspace-row]")!.parentElement!.parentElement!.parentElement!;
  const list = item.parentElement!.parentElement!;
  list.scrollTop = 640;
  vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 393, 700));
  vi.spyOn(item, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -420, 393, 900));

  fireEvent.click(header);

  expect(screen.queryByRole("button", { name: /Open app on Lab via Studio/ })).toBeNull();
  expect(list.scrollTop).toBe(120);
});

it("shows both hops, offers direct access to the right remote, and can rename or forget the first hop offline", () => {
  const peer = { ...desktop, connected: true, relayed: true, rttMs: 19 };
  const { onRename, onForget, onAllow, onConnect } = home({
    hosts: [peer],
    workspaces: [studio, via],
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
  const directRow = sheet.getByRole("button", { name: /Open app on Studio/ });
  expect(directRow.querySelector("[data-remote-hops]")).toBeNull();
  expect(directRow.querySelector("[data-remote-hop]")).toBeNull();
  expect(sheet.getByText("/work/app")).toBeVisible();
  expect(sheet.getByText("/other/app")).toBeVisible();
  fireEvent.change(sheet.getByRole("textbox", { name: "Search projects" }), {
    target: { value: "Remote Server (2)" },
  });
  expect(sheet.queryByText("/work/app")).toBeNull();
  const row = sheet.getByRole("button", { name: /Open app on Remote Server \(2\) via Studio/ });
  expect(row).toHaveTextContent("SSH · Remote Server (2)");
  expect(row.querySelector('[data-remote-hops="iroh->ssh"]')).not.toBeNull();
  expect(row.querySelector("[data-remote-hop]")).not.toBeNull();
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
  const search = screen.getByRole("textbox");
  await user.type(search, "Orbit /users/dev");
  expect(screen.queryByText("Current")).toBeNull();
  await user.keyboard("{ArrowDown}");
  expect(screen.getByRole("button", { name: /Open app on Orbit.*Previous/ })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(orbit);
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(trigger).toHaveFocus();
});
