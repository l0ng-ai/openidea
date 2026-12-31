import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commands, emitLocalIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { registerUrlHandler } from "@/platform/openUrl";
import { DEFAULT_SETTINGS } from "@/features/settings/model/schema";
import { useProject } from "@/platform/project";
import { listenForUrlRequests, UrlApiConfirmHost } from "./UrlApiConfirm";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      webUrlApiConfirm: vi.fn(),
      webUrlApiOffer: vi.fn(),
      webUrlApiResult: vi.fn(),
    },
  };
});

const root = "/work/demo";
const url = "https://codeup.aliyun.com/example/team/demo/change/42";
const link = url + "?view=files#diff";
const label = "demo.codeup · open-link";
const probe = { type: "urlApiProbe", id: 7, root, url } as const;
const prompt = () =>
  emitLocalIdeEvent({
    type: "urlApiConfirm",
    id: 7,
    url: link,
    choices: [
      [root, label],
      ["/work/other", label],
    ],
  });
let stop: () => void;
let dispose: () => void;
const open = vi.fn(async () => true);
const revalidate = vi.fn(async () => true);

beforeEach(() => {
  vi.mocked(commands.webUrlApiConfirm).mockResolvedValue({ status: "ok", data: null });
  vi.mocked(commands.webUrlApiOffer).mockResolvedValue({ status: "ok", data: null });
  vi.mocked(commands.webUrlApiResult).mockResolvedValue({ status: "ok", data: null });
  useProject.setState({ project: { root, trusted: true } as ProjectInfo, settings: structuredClone(DEFAULT_SETTINGS) });
  dispose = registerUrlHandler({ id: "codeup", hosts: ["codeup.aliyun.com"], external: { label, revalidate }, open });
  stop = listenForUrlRequests();
});
afterEach(() => {
  cleanup();
  stop();
  dispose();
  useProject.setState(useProject.getInitialState());
  vi.resetAllMocks();
});

it("shows the full destination and sends exactly the chosen project and handler index", () => {
  render(<UrlApiConfirmHost />);
  act(prompt);
  expect(screen.getByText(link)).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.getByText(label)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Project and link handler" }));
  fireEvent.click(screen.getByRole("option", { name: /other/ }));
  expect(commands.webUrlApiConfirm).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  expect(commands.webUrlApiConfirm).toHaveBeenCalledExactlyOnceWith(7, 1);
  expect(open).not.toHaveBeenCalled();
});

it("defaults to cancel and supports Escape without a project picker for one match", () => {
  render(<UrlApiConfirmHost />);
  act(() =>
    emitLocalIdeEvent({
      type: "urlApiConfirm",
      id: 8,
      url: link,
      choices: [[root, label]],
    }),
  );
  expect(screen.queryByRole("button", { name: "Project and link handler" })).toBeNull();
  const cancel = screen.getByRole("button", { name: "Cancel" });
  expect(document.activeElement).toBe(cancel);
  fireEvent.keyDown(cancel, { key: "Escape" });
  expect(commands.webUrlApiConfirm).toHaveBeenCalledExactlyOnceWith(8, null);
});

it("cancels on dismissal or project switch and ignores expired prompts", () => {
  render(<UrlApiConfirmHost />);
  act(prompt);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(commands.webUrlApiConfirm).toHaveBeenCalledExactlyOnceWith(7, null);
  act(prompt);
  act(() => emitLocalIdeEvent({ type: "urlApiConfirmDone", id: 7 }));
  expect(screen.queryByText(link)).toBeNull();
  act(prompt);
  act(() => useProject.setState({ opening: true }));
  expect(commands.webUrlApiConfirm).toHaveBeenCalledTimes(2);
  expect(commands.webUrlApiConfirm).toHaveBeenLastCalledWith(7, null);
  expect(open).not.toHaveBeenCalled();
});

it("only dispatches in the selected project and never forwards a probe to the plugin", async () => {
  emitLocalIdeEvent({ ...probe, root: "/work/other" });
  expect(commands.webUrlApiOffer).toHaveBeenCalledWith(7, []);
  emitLocalIdeEvent(probe);
  expect(commands.webUrlApiOffer).toHaveBeenCalledWith(7, [label]);
  expect(open).not.toHaveBeenCalled();
  vi.mocked(commands.webUrlApiOffer).mockResolvedValueOnce({ status: "ok", data: [0, link, Date.now() + 5000] });
  emitLocalIdeEvent(probe);
  await waitFor(() => expect(commands.webUrlApiResult).toHaveBeenCalledExactlyOnceWith(7, true));
  expect(open).toHaveBeenCalledExactlyOnceWith(link, expect.any(AbortSignal));
});

it.each(["project", "setting"])("rejects a %s change during the live grant check", async (change) => {
  vi.mocked(commands.webUrlApiOffer).mockResolvedValueOnce({ status: "ok", data: [0, link, Date.now() + 5000] });
  revalidate.mockImplementationOnce(async () => {
    if (change === "project") useProject.setState({ project: null });
    else {
      const settings = structuredClone(DEFAULT_SETTINGS);
      settings.debugger.allowExternalLinks = false;
      useProject.setState({ settings });
      useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS) });
    }
    return true;
  });
  emitLocalIdeEvent(probe);
  await waitFor(() => expect(commands.webUrlApiResult).toHaveBeenCalledExactlyOnceWith(7, false));
  expect(open).not.toHaveBeenCalled();
});

it("does not start a command after the request timed out while the window slept", async () => {
  vi.mocked(commands.webUrlApiOffer).mockResolvedValueOnce({ status: "ok", data: [0, link, Date.now() - 1] });
  emitLocalIdeEvent(probe);
  await waitFor(() => expect(commands.webUrlApiResult).toHaveBeenCalledExactlyOnceWith(7, false));
  expect(open).not.toHaveBeenCalled();
});

// Hold the probe open until the host gets an answer, as the desktop does.
function navigate(id: number) {
  vi.mocked(commands.webUrlApiOffer).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        vi.mocked(commands.webUrlApiConfirm).mockImplementationOnce(async (_, choice) => {
          resolve({ status: "ok", data: choice === null ? null : [choice, url, Date.now() + 5000] });
          return { status: "ok", data: null };
        });
      }),
  );
  act(() => {
    emitLocalIdeEvent({ ...probe, id });
    emitLocalIdeEvent({ type: "urlApiConfirm", id, url, choices: [[root, label]] });
  });
}

it("requires a new decision even for the same URL in the same window", async () => {
  render(<UrlApiConfirmHost />);
  navigate(1);
  expect(screen.queryByRole("checkbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  await waitFor(() => expect(commands.webUrlApiResult).toHaveBeenCalledExactlyOnceWith(1, true));

  navigate(2);
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  expect(commands.webUrlApiConfirm).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(commands.webUrlApiConfirm).toHaveBeenLastCalledWith(2, null);
  expect(open).toHaveBeenCalledTimes(1);
});

it("cancels pending links when disabled and asks again after re-enabling", () => {
  render(<UrlApiConfirmHost />);
  navigate(1);
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.debugger.allowExternalLinks = false;
  act(() => useProject.setState({ settings }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(commands.webUrlApiConfirm).toHaveBeenLastCalledWith(1, null);
  act(() => emitLocalIdeEvent(probe));
  expect(commands.webUrlApiOffer).toHaveBeenLastCalledWith(7, []);
  act(() => useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS) }));
  navigate(2);
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  expect(open).not.toHaveBeenCalled();
});
