import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Commit } from "@/bindings";
import { SyncCommitsPopupHost } from "../SyncCommitsPopup";
import { showSyncCommits, useSyncCommits } from "../syncCommitsState";
import { useVcs } from "../store";

const vcsLog = vi.hoisted(() => vi.fn());

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsLog: vcsLog,
      vcsCommitFiles: () => ok([]),
    },
  };
});

const commit = (id: string): Commit => ({
  id,
  shortId: id.slice(0, 7),
  parents: [],
  author: "Ada",
  email: "ada@example.com",
  committer: "Ada",
  committerEmail: "ada@example.com",
  timeMs: 1_700_000_000_000,
  summary: `Commit ${id.slice(0, 4)}`,
  message: `Commit ${id.slice(0, 4)}`,
  messageTruncated: false,
  refs: [],
  commitTimeMs: 1_700_000_000_000,
});

const REPO = "/work/app";
const SOURCE = {
  repo: REPO,
  branch: { branch: "feature/login", upstream: "origin/feature/login", ahead: 1, behind: 2 },
};

const initialVcs = useVcs.getState();

afterEach(() => {
  useSyncCommits.setState({ source: null });
  useVcs.setState(initialVcs);
  localStorage.clear();
  vcsLog.mockReset();
  vi.restoreAllMocks();
});

function reopen(source: typeof SOURCE) {
  useSyncCommits.setState({ source: null });
  act(() => showSyncCommits(source));
  return screen.getByRole("dialog", { name: "Incoming and outgoing commits" });
}

async function openPopup() {
  // jsdom has a zero-sized window, in which every popup overflows and flips.
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1024);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(768);
  useVcs.setState({ available: true, root: REPO, repo: REPO, roots: [REPO] });
  render(<SyncCommitsPopupHost />);
  act(() => showSyncCommits(SOURCE));
  const popup = screen.getByRole("dialog", { name: "Incoming and outgoing commits" });
  await waitFor(() => expect(screen.getAllByText(/Commit/).length).toBeGreaterThan(0));
  return popup;
}

it("resizes by its corner and keeps the size for the next open", async () => {
  vcsLog.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: [commit("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")] }),
  );
  const first = await openPopup();
  expect(first.hasAttribute("data-resized")).toBe(false);
  first.getBoundingClientRect = () => new DOMRect(0, 0, 560, 360);
  fireEvent.pointerDown(screen.getByRole("separator", { name: "Resize" }), { button: 0, clientX: 560, clientY: 360 });
  fireEvent.pointerMove(window, { buttons: 1, clientX: 600, clientY: 440 });
  fireEvent.pointerUp(window);
  expect(first.getAttribute("data-resized")).toBe("");
  expect(JSON.parse(localStorage.getItem("openidea.vcs.syncCommitsPopup.size")!)).toEqual({ w: 600, h: 440 });

  const second = reopen(SOURCE);
  expect([second.style.width, second.style.height]).toEqual(["600px", "440px"]);
  expect(second.hasAttribute("data-resized")).toBe(true);
});

it("opens at the size it was last resized to", async () => {
  vcsLog.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: [commit("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")] }),
  );
  localStorage.setItem("openidea.vcs.syncCommitsPopup.size", JSON.stringify({ w: 640, h: 420 }));
  const popup = await openPopup();
  expect([popup.style.width, popup.style.height]).toEqual(["640px", "420px"]);
  expect(popup.hasAttribute("data-resized")).toBe(true);
});

it("lists the incoming and outgoing commits of the branch", async () => {
  vcsLog.mockImplementation((_repo: string, args: { range: string }) => {
    const incoming = args.range.startsWith("feature/login..");
    return Promise.resolve({
      status: "ok",
      data: incoming
        ? [commit("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"), commit("cccccccccccccccccccccccccccccccccccccccc")]
        : [commit("dddddddddddddddddddddddddddddddddddddddd")],
    });
  });
  await openPopup();
  expect(vcsLog).toHaveBeenCalledTimes(2);
  expect(screen.getByText("bbbbbbb")).toBeInTheDocument();
  expect(screen.getByText("ddddddd")).toBeInTheDocument();
});
