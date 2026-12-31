import type { Branch } from "@/bindings";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showBranchesPopup, useBranchesPopup } from "../branchesPopupState";
import { BranchesPopupHost } from "../BranchesPopup";
import { useVcs } from "../store";

const repoBranches = vi.hoisted(() => new Map<string, Branch[]>());
const checkout = vi.hoisted(() => vi.fn());

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsBranches: async (root: string) => ({ status: "ok", data: repoBranches.get(root) ?? [] }),
      vcsTags: async () => ({ status: "ok", data: [] }),
      vcsCheckout: checkout,
    },
  };
});

const initialVcs = useVcs.getState();

afterEach(() => {
  useBranchesPopup.setState({ open: false });
  useVcs.setState(initialVcs);
  repoBranches.clear();
  localStorage.clear();
});

it("opens Git Branches without a mounted toolbar widget", () => {
  render(<BranchesPopupHost />);
  act(showBranchesPopup);
  expect(screen.getByRole("dialog", { name: "Git Branches" })).toBeInTheDocument();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(useBranchesPopup.getState().open).toBe(false);
});

it("opens Git Branches at the size it was last resized to", () => {
  localStorage.setItem("openidea.vcs.branchesPopup.size", JSON.stringify({ w: 520, h: 600 }));
  render(<BranchesPopupHost />);
  act(showBranchesPopup);
  const popup = screen.getByRole("dialog", { name: "Git Branches" });
  expect([popup.style.width, popup.style.height]).toEqual(["520px", "600px"]);
  popup.getBoundingClientRect = () => new DOMRect(0, 0, 520, 600);
  fireEvent.pointerDown(screen.getByRole("separator", { name: "Resize" }), { button: 0, clientX: 0, clientY: 0 });
  fireEvent.pointerMove(window, { buttons: 1, clientX: 40, clientY: -100 });
  fireEvent.pointerUp(window);
  expect(JSON.parse(localStorage.getItem("openidea.vcs.branchesPopup.size")!)).toEqual({ w: 560, h: 500 });
});

it("keeps the groups the user expanded per project across sessions", async () => {
  const { useProject } = await import("@/platform/project");
  const branch = (name: string, remote: boolean, current = false) => ({
    name,
    current,
    remote,
    upstream: null,
    ahead: 0,
    behind: 0,
    lastCommitMs: null,
    commit: "1111111",
  });
  useProject.setState({ project: { root: "/work/app" } as never });
  useVcs.setState({
    available: true,
    root: "/work/app",
    repo: "/work/app",
    roots: ["/work/app"],
    branchesLoaded: true,
    branches: [branch("main", false, true), branch("origin/main", true), branch("origin/release", true)],
  });
  // A previous session expanded Remote, which is collapsed by default.
  localStorage.setItem(
    "openidea.vcs.branchesPopup.expanded:/work/app",
    JSON.stringify({ single: [["group:remote", true]], multi: [] }),
  );
  render(<BranchesPopupHost />);
  act(showBranchesPopup);
  const remote = screen.getByText("Remote").closest("[aria-expanded]")!;
  expect(remote).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("release")).toBeInTheDocument();

  fireEvent.click(screen.getByText("Local"));
  expect(screen.getByText("Local").closest("[aria-expanded]")).toHaveAttribute("aria-expanded", "false");
  expect(JSON.parse(localStorage.getItem("openidea.vcs.branchesPopup.expanded:/work/app")!)).toEqual({
    single: [
      ["group:remote", true],
      ["group:local", false],
    ],
    multi: [],
  });
});

it("shows common branch totals and pending remote changes from another repository", async () => {
  const a = "/work/app";
  const b = "/work/app/service";
  const trackedTip = { tracking: { remote: "origin", branch: "main" }, commit: "base" };
  const branch: Branch = {
    name: "main",
    remote: false,
    current: true,
    upstream: "origin/main",
    ahead: 30,
    behind: 3,
    lastCommitMs: null,
    commit: "local",
    trackedTip,
    outgoing: { count: 4, remote: "fork", branch: "review", reference: "refs/remotes/fork/review" },
  };
  repoBranches.set(a, [branch]);
  repoBranches.set(b, [{ ...branch, behind: 0, outgoing: { ...branch.outgoing!, count: 2 } }]);
  useVcs.setState({
    available: true,
    root: a,
    repo: a,
    roots: [a, b],
    heads: {
      [a]: { head: "main", headCommit: "local" },
      [b]: { head: "main", headCommit: "local" },
    },
    unfetched: new Map([[b, new Map([["main", { branch: "main", trackedTip, advertisedCommit: "remote-change" }]])]]),
  });
  render(<BranchesPopupHost />);
  act(showBranchesPopup);
  const list = screen.getByRole("listbox", { name: "Repositories and branches" });
  expect(await within(list).findByLabelText("6 outgoing commits in 2 repositories")).toHaveTextContent("6");
  expect(within(list).getByTitle(/3 incoming commits\s+Remote changes available to fetch/)).toHaveTextContent("3");
});

it("opens Git Branches from the status bar's Git Branch widget, anchored to it", async () => {
  const { BranchWidget, StatusBranchWidget } = await import("../BranchWidget");
  useVcs.setState({
    available: true,
    root: "/work/app",
    repo: "/work/app",
    roots: ["/work/app"],
    heads: { "/work/app": { head: "feature/login", headCommit: "abc" } },
    branch: { head: "feature/login", headCommit: "abc", upstream: null, ahead: 0, behind: 0 } as never,
  });
  render(
    <>
      <BranchWidget />
      <StatusBranchWidget />
      <BranchesPopupHost />
    </>,
  );
  const [toolbar, status] = screen.getAllByRole("button", { name: /feature\/login/ });
  expect(toolbar).toHaveAttribute("data-branches-widget", "toolbar");
  expect(status).toHaveAttribute("data-branches-widget", "status");
  fireEvent.click(status!);
  expect(screen.getByRole("dialog", { name: "Git Branches" })).toBeInTheDocument();
  expect(status).toHaveAttribute("aria-expanded", "true");
  expect(toolbar).toHaveAttribute("aria-expanded", "false");
  // VCS › Branches… opens it from the toolbar widget again.
  act(() => useBranchesPopup.setState({ open: false }));
  act(showBranchesPopup);
  expect(toolbar).toHaveAttribute("aria-expanded", "true");
  expect(status).toHaveAttribute("aria-expanded", "false");
});

it("shows repository names as written in Chinese", async () => {
  const { _resetI18nForTests, setLocale, tx } = await import("@/platform/i18n");
  await setLocale("zh");
  try {
    // Precondition: the zh catalog translates these words, so a translated label would differ.
    expect(tx("dev")).not.toBe("dev");
    expect(tx("test")).not.toBe("test");
    const branch = (name: string): Branch =>
      ({ name, remote: false, current: false, upstream: null, ahead: 0, behind: 0, lastCommitMs: null }) as Branch;
    repoBranches.set("/work/dev", [branch("only-dev")]);
    repoBranches.set("/work/test", [branch("only-test")]);
    useVcs.setState({
      available: true,
      root: "/work",
      repo: "/work/dev",
      roots: ["/work/dev", "/work/test"],
      heads: { "/work/dev": { head: "main", headCommit: "a" }, "/work/test": { head: "main", headCommit: "b" } },
    });
    render(<BranchesPopupHost />);
    act(showBranchesPopup);
    // Typing a query lists matching branches under a header per repository.
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "only" } });
    const list = screen.getByRole("listbox");
    const headers = () => [...list.querySelectorAll('span[class*="section"]')].map((e) => e.textContent);
    await waitFor(() => expect(headers()).toHaveLength(2));
    expect(headers()).toEqual(["dev", "test"]);
  } finally {
    _resetI18nForTests();
  }
});

it("lists only the current repository's recent branches", async () => {
  const { checkoutBranch } = await import("../branchOps");
  const { useProject } = await import("@/platform/project");
  const a = "/work/a";
  const b = "/work/b";
  const branch = (name: string, current = false): Branch => ({
    name,
    current,
    remote: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    lastCommitMs: null,
  });
  repoBranches.set(a, [branch("main", true), branch("develop")]);
  repoBranches.set(b, [branch("develop", true), branch("feature")]);
  // Repositories on different branches without synchronized branch operations list the current one's branches.
  useProject.setState({
    project: { root: "/work" } as never,
    settings: { vcs: { git: { syncBranchOperations: false } } } as never,
  });
  useVcs.setState({
    root: "/work",
    repo: a,
    roots: [a, b],
    branchesLoaded: true,
    branches: repoBranches.get(a)!,
    heads: { [a]: { head: "main", headCommit: "1" }, [b]: { head: "feature", headCommit: "2" } },
  });
  checkout.mockImplementation(async (root: string, ref: string) => {
    const s = useVcs.getState();
    useVcs.setState({ heads: { ...s.heads, [root]: { head: ref.replace("refs/heads/", ""), headCommit: "3" } } });
    return { status: "ok", data: { kind: "done" } };
  });
  // Checking develop out in b leaves a's recent branches empty.
  await checkoutBranch(branch("develop"), b);
  render(<BranchesPopupHost />);
  act(showBranchesPopup);
  const list = screen.getByRole("listbox", { name: "Repositories and branches" });
  await within(list).findByText("Local Branches in a");
  expect(within(list).queryByText("Recent Branches in a")).toBeNull();
});

describe("Ctrl+C on the branches popup", () => {
  const copyBranch = (name: string, current = false): Branch => ({
    name,
    current,
    remote: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    lastCommitMs: null,
    commit: "1111111",
  });
  const writeText = vi.fn(async (_text: string) => undefined);

  beforeEach(() => {
    writeText.mockClear();
    vi.stubGlobal("navigator", { clipboard: { writeText }, userAgent: navigator.userAgent });
    const branches = [copyBranch("main", true), copyBranch("develop")];
    repoBranches.set("/work/app", branches);
    useVcs.setState({
      available: true,
      root: "/work/app",
      repo: "/work/app",
      roots: ["/work/app"],
      branchesLoaded: true,
      branches,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("copies the hovered branch name and prevents the browser copy", async () => {
    render(<BranchesPopupHost />);
    act(showBranchesPopup);
    const list = screen.getByRole("listbox", { name: "Branches" });
    const row = within(list).getByText("develop").closest('[role="option"]')!;
    fireEvent.pointerMove(row, { clientX: 10, clientY: 10 });
    const search = screen.getByRole("textbox");
    expect(fireEvent.keyDown(search, { key: "c", metaKey: true })).toBe(false);
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith("develop"));
  });

  it("copies the keyboard-active branch row", async () => {
    render(<BranchesPopupHost />);
    act(showBranchesPopup);
    const search = screen.getByRole("textbox");
    fireEvent.change(search, { target: { value: "develop" } });
    fireEvent.keyDown(search, { key: "c", metaKey: true });
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith("develop"));
  });

  it("leaves Ctrl+C to copy selected search text", () => {
    render(<BranchesPopupHost />);
    act(showBranchesPopup);
    const search = screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "dev" } });
    search.setSelectionRange(0, 3);
    expect(fireEvent.keyDown(search, { key: "c", metaKey: true })).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("does not copy from a non-branch row", () => {
    render(<BranchesPopupHost />);
    act(showBranchesPopup);
    const list = screen.getByRole("listbox", { name: "Branches" });
    const group = within(list).getByText("Local").closest('[role="option"]')!;
    fireEvent.pointerMove(group, { clientX: 10, clientY: 10 });
    expect(fireEvent.keyDown(screen.getByRole("textbox"), { key: "c", metaKey: true })).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
  });
});

it("filters a branch's actions as an action name is typed (#11955)", async () => {
  const { useProject } = await import("@/platform/project");
  const branch = (name: string, current = false): Branch => ({
    name,
    current,
    remote: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    lastCommitMs: null,
  });
  repoBranches.set("/work/app", [branch("main", true), branch("develop")]);
  useProject.setState({ project: { root: "/work/app" } as never });
  useVcs.setState({
    available: true,
    root: "/work/app",
    repo: "/work/app",
    roots: ["/work/app"],
    branchesLoaded: true,
    branches: repoBranches.get("/work/app")!,
  });
  render(<BranchesPopupHost />);
  act(showBranchesPopup);
  fireEvent.click(within(screen.getByRole("listbox", { name: "Branches" })).getByText("develop"));
  const checkoutRow = await screen.findByRole("menuitem", { name: "Checkout" });
  expect(checkoutRow).toHaveFocus();
  const menu = checkoutRow.closest<HTMLElement>('[role="menu"]')!;
  for (const key of "ren") {
    fireEvent.keyDown(document.activeElement!, { key });
  }
  expect(
    within(menu)
      .getAllByRole("menuitem")
      .map((row) => row.textContent),
  ).toEqual(["Rename…"]);
  expect(within(menu).getByRole("menuitem", { name: "Rename…" })).toHaveFocus();
  // Escape clears the query and leaves the actions open.
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(within(menu).getAllByRole("menuitem").length).toBeGreaterThan(1);
  expect(useBranchesPopup.getState().open).toBe(true);
});
