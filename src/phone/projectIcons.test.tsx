import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "@/platform/phoneWorkspace";
import { ProjectAvatar } from "@/workbench/ProjectBadge";
import { setProjectIconSource } from "@/workbench/projectIcon";
import { phoneIconSource } from "./projectIcons";
import { invokeOn, type PhoneSession } from "./route";
import { badgeLocation } from "./WorkspaceViews";

vi.mock("./route", async (original) => ({
  ...(await original<typeof import("./route")>()),
  invokeOn: vi.fn(),
}));

const icon = "data:image/svg+xml;base64,PHN2Zy8+";
const workspace = (name: string, path: string, more: Partial<Workspace> = {}): Workspace => ({
  key: name,
  hostId: "studio",
  hostName: "Studio",
  name,
  path,
  displayPath: path,
  branch: null,
  openedAtMs: null,
  transport: "iroh",
  pinned: false,
  open: false,
  synced: 0,
  ...more,
});
const session = (connection: number, view?: number): PhoneSession => ({
  id: "studio",
  desktop: "Studio",
  connection,
  view,
  transport: "iroh",
  host: false,
  commands: ["fs_read_image"],
  home: "/",
  os: "windows",
});
const missing = { kind: "notFound", message: "missing", data: null };

let sessions: Map<string, PhoneSession>;
let live: Map<string, { session: PhoneSession }>;

/** Shows the badges of `list`; the computer holds an icon at each of `files`. */
function show(list: Workspace[], files: string[]) {
  vi.mocked(invokeOn).mockImplementation(async (_session, _cmd, args) => {
    if (files.includes((args as { path: string }).path)) return icon;
    throw missing;
  });
  setProjectIconSource((root) => phoneIconSource(root, list, sessions, live));
  const badges = () => (
    <>
      {list.map((w) => (
        <div key={w.key} data-testid={w.name}>
          <ProjectAvatar name={w.name} root={badgeLocation(w)} />
        </div>
      ))}
    </>
  );
  const view = render(badges());
  return { ...view, update: () => view.rerender(badges()) };
}
const shown = (name: string) => screen.getByTestId(name).querySelector("img")?.getAttribute("src") ?? null;

beforeEach(() => {
  localStorage.clear();
  sessions = new Map([["studio", session(1)]]);
  live = new Map();
});
afterEach(() => {
  setProjectIconSource(() => null);
  vi.clearAllMocks();
});

it.each([
  ["windows", "C:\\code\\windows", "C:\\code\\windows\\.idea\\icon.svg"],
  ["unix", "/code/unix", "/code/unix/.idea/icon.svg"],
])("shows the icon of a project that is not open on a %s computer", async (name, path, file) => {
  show([workspace(name, path)], [file]);
  await waitFor(() => expect(shown(name)).toBe(icon));
  expect(
    vi.mocked(invokeOn).mock.calls.every(([s, cmd]) => s === sessions.get("studio") && cmd === "fs_read_image"),
  ).toBe(true);
});

it("reads a project on another host only through the window that has it open", async () => {
  const lab = workspace("lab", "wsl://Ubuntu/work/lab", { via: "Studio" });
  const view = show([lab], ["/work/lab/.idea/icon.svg"]);
  await act(async () => {});
  expect(invokeOn).not.toHaveBeenCalled();

  const open = session(1, 4);
  live.set(lab.key, { session: open });
  view.update();
  await waitFor(() => expect(shown("lab")).toBe(icon));
  expect(vi.mocked(invokeOn).mock.calls.every(([s]) => s === open)).toBe(true);
});

it("keeps the icon while the computer is away", async () => {
  const view = show([workspace("away", "/code/away")], ["/code/away/.idea/icon.svg"]);
  await waitFor(() => expect(shown("away")).toBe(icon));
  sessions.clear();
  view.update();
  expect(shown("away")).toBe(icon);
});

it("reads an icon a lost connection failed on again after reconnecting, and not before", async () => {
  const view = show([workspace("lost", "/code/lost")], []);
  vi.mocked(invokeOn).mockReset().mockRejectedValue({ kind: "unavailable", message: "Connection lost", data: null });
  await waitFor(() => expect(invokeOn).toHaveBeenCalled());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const calls = vi.mocked(invokeOn).mock.calls.length;
  view.update();
  await act(async () => {});
  expect(invokeOn).toHaveBeenCalledTimes(calls);

  vi.mocked(invokeOn).mockReset().mockResolvedValue(icon);
  sessions.set("studio", session(2));
  view.update();
  await waitFor(() => expect(shown("lost")).toBe(icon));
});

it("keeps the initials when the server cannot read images", async () => {
  sessions.set("studio", { ...session(1), commands: [] });
  show([workspace("old", "/code/old")], ["/code/old/.idea/icon.svg"]);
  await act(async () => {});
  expect(shown("old")).toBeNull();
  expect(invokeOn).not.toHaveBeenCalled();
});
