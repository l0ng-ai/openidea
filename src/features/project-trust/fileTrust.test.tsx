import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorBanners } from "@/editor/core/view/Banner";
import { executeAction, registerActions } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { OverlayHost } from "@/workbench/OverlayHost";
import { activateFileTrust } from "./fileTrust";

const trusted = new Set<string>();
const status = vi.fn(async (path: string) => trusted.has(path));
const set = vi.fn(async (..._args: [path: string, trusted: boolean, folder: boolean]) => ({
  status: "ok",
  data: null,
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      fileTrustStatus: (path: string) => status(path),
      fileTrustSet: (...args: [string, boolean, boolean]) => set(...args),
    },
  };
});

const PAGE = "/x/site/page.html";
const NOTICE = "Restricted Mode: language features and formatting are off for this file.";
let disposers: Array<() => void>;
beforeEach(() => {
  trusted.clear();
  status.mockClear();
  set.mockClear();
  useProject.setState({ project: null, lightEdit: true });
  setContext("lightEdit", true);
  disposers = [activateFileTrust()];
});
afterEach(() => {
  disposers.forEach((d) => d());
  setContext("lightEdit", false);
  useProject.setState({ lightEdit: false });
});

function show(path = PAGE) {
  render(
    <>
      <EditorBanners path={path} />
      <OverlayHost />
    </>,
  );
}
const changed = () => act(() => emitLocalIdeEvent({ type: "fileTrustChanged" }));

it("asks before trusting the file, with the safe choice focused", async () => {
  show();
  expect(await screen.findByText(NOTICE)).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Trust File…" }));
  const stay = await screen.findByRole("button", { name: "Stay in Restricted Mode" });
  await waitFor(() => expect(stay).toHaveFocus());
  fireEvent.click(stay);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(set).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Trust File…" }));
  fireEvent.click(await screen.findByRole("button", { name: "Trust File" }));
  await waitFor(() => expect(set).toHaveBeenCalledWith(PAGE, true, false));
  trusted.add(PAGE);
  changed();
  await waitFor(() => expect(screen.queryByText(NOTICE)).toBeNull());
  trusted.delete(PAGE);
  changed();
  expect(await screen.findByText(NOTICE)).toBeInTheDocument();
});

it("trusts the whole folder when that is checked, and forgets the check afterwards", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Trust File…" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: /Trust all files and projects in/ }));
  expect(screen.queryByRole("button", { name: "Trust File" })).toBeNull();
  expect(screen.getByText(/^Projects in this folder, now and later, will open trusted/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Trust Folder" }));
  await waitFor(() => expect(set).toHaveBeenCalledWith(PAGE, true, true));
  fireEvent.click(screen.getByRole("button", { name: "Trust File…" }));
  expect(await screen.findByRole("checkbox", { name: /Trust all files and projects in/ })).not.toBeChecked();
});

it("opens the folder of the banner's own file as a project", async () => {
  const open = vi.fn();
  disposers.push(registerActions([{ id: "lightEdit.openProject", title: "Open", run: ({ arg }) => open(arg) }]));
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Open as Project" }));
  expect(open).toHaveBeenCalledWith(PAGE);
});

it("shows no banner for trusted files, unsaved buffers and project windows", async () => {
  trusted.add(PAGE);
  show();
  await waitFor(() => expect(status).toHaveBeenCalledWith(PAGE));
  expect(screen.queryByText(NOTICE)).toBeNull();
  status.mockClear();
  show("untitled:Untitled-1");
  act(() => useProject.setState({ lightEdit: false }));
  show("/x/site/other.html");
  expect(status).not.toHaveBeenCalled();
  expect(screen.queryByText(NOTICE)).toBeNull();
});

it("takes the trust back from settings", async () => {
  await executeAction("lightEdit.revokeFileTrust", PAGE);
  expect(set).toHaveBeenCalledWith(PAGE, false, false);
});
