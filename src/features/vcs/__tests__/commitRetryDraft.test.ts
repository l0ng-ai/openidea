/** The draft of a commit that stopped at a later repository stays for the retry, whichever list is left. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const commit = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    call: (p: Promise<unknown>) => p,
    commands: {
      ...real.commands,
      vcsCommit: commit,
      vcsConfigGet: async () => "configured",
      vcsLog: async () => [{ id: "head", message: "Last commit\n" }],
    },
  };
});

const ask = vi.hoisted(() => vi.fn());
vi.mock("@/workbench/messages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/messages")>()),
  ask,
}));

import type { FileStatus } from "@/bindings";
import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import { commitChanges } from "../changeOps";
import { DEFAULT_LIST_ID, initialChangelists, useChangelists } from "../changelists";
import { installCommitMessages, savedDraft, setAmend, useCommit } from "../commitStore";
import { useVcs } from "../store";

const ROOTS = ["/p/payments", "/p/orders"];
const [payments, orders] = ROOTS.map((root): FileStatus => ({
  path: `${root}/f.txt`,
  relPath: "f.txt",
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
})) as [FileStatus, FileStatus];
const lists = initialChangelists();
lists.lists.push({ id: "feature", name: "Feature", comment: "" });
lists.files = { "payments/f.txt": DEFAULT_LIST_ID, "orders/f.txt": "feature" };

const draft = () => {
  const { message, messageChangelist, amend, author } = useCommit.getState();
  return { message, messageChangelist, amend, author };
};
const committed = () => commit.mock.calls.map(([root]) => root as string);
let ordersFails: boolean;
let dispose: () => void;

beforeEach(() => {
  localStorage.clear();
  ask.mockReset();
  ordersFails = true;
  commit.mockReset().mockImplementation(async (root: string) => {
    if (root === orders.path.replace("/f.txt", "") && ordersFails) throw new Error("hook");
    // The watcher reports the commit before the next repository's hook is done.
    useVcs.setState((s) => ({ status: s.status.filter((f) => !f.path.startsWith(`${root}/`)) }));
    return "c1";
  });
  provideNotificationService({ notify: vi.fn() } as never);
  useProject.setState({ settings: null, project: null });
  useVcs.setState({
    available: false,
    root: "/p",
    repo: "/p/orders",
    roots: ROOTS,
    kinds: { "/p/payments": "git", "/p/orders": "git" },
    status: [payments, orders],
    branch: null,
    operations: {},
    heads: {},
  });
  useChangelists.setState({ root: "/p", loaded: true, state: lists });
  useCommit.setState({
    message: "",
    messageChangelist: DEFAULT_LIST_ID,
    checks: new Map([payments, orders].map((f) => [f.path, "all"])),
    amend: false,
    author: "",
    authorDate: null,
    checkResult: null,
    operation: null,
    dialogList: null,
  });
  dispose = installCommitMessages();
});

afterEach(async () => {
  await setAmend(false);
  dispose();
  useVcs.setState({ root: null, repo: null, roots: [], kinds: {}, status: [] });
});

it("keeps the message and author until the retry is done", async () => {
  useCommit.setState({ message: "Fix it", author: "A <a@example.com>" });
  const before = draft();
  expect(await commitChanges()).toBeUndefined();
  expect(committed()).toEqual(ROOTS);
  expect(draft()).toEqual(before);
  useVcs.setState((s) => ({ status: [...s.status] }));
  expect(draft()).toEqual(before);

  ordersFails = false;
  expect(await commitChanges()).toHaveLength(1);
  expect(committed()).toEqual([...ROOTS, "/p/orders"]);
  expect(commit.mock.calls.at(-1)?.[1]).toBe("Fix it");
});

it("keeps Amend, and amends each repository once", async () => {
  await setAmend(true);
  useCommit.setState({ message: "Reworded" });
  await commitChanges();
  expect(draft()).toMatchObject({ message: "Reworded", amend: true });

  ordersFails = false;
  expect(await commitChanges()).toHaveLength(1);
  expect(committed()).toEqual([...ROOTS, "/p/orders"]);
  expect(commit.mock.calls.at(-1)?.[2].amend).toBe(true);
  // The message was loaded from both; the rest of the same commit asks nothing.
  expect(ask).not.toHaveBeenCalled();
  expect(useCommit.getState().amend).toBe(false);
});

it("asks before a retry amends a committed repository again", async () => {
  await setAmend(true);
  useCommit.setState({ message: "Reworded" });
  await commitChanges();
  ordersFails = false;
  // Changed and checked again since.
  useVcs.setState({ status: [payments, orders] });
  useCommit.setState((s) => ({ checks: new Map(s.checks).set(payments.path, "all") }));
  ask.mockResolvedValue({ button: "cancel" });
  expect(await commitChanges()).toBeUndefined();
  expect(ask).toHaveBeenCalledOnce();
  expect(committed()).toEqual(ROOTS);
});

it("follows the checked files again once those left to commit are unchecked", async () => {
  useCommit.setState({ message: "Fix it" });
  await commitChanges();
  const other: FileStatus = { ...orders, path: "/p/orders/g.txt", relPath: "g.txt" };
  useVcs.setState({ status: [orders, other] });
  useCommit.setState({
    checks: new Map([
      [orders.path, "none"],
      [other.path, "none"],
    ]),
  });
  useChangelists.setState({ state: { ...lists, files: { ...lists.files, "orders/g.txt": "feature" } } });
  useCommit.setState({
    checks: new Map([
      [orders.path, "none"],
      [other.path, "all"],
    ]),
  });
  expect(useCommit.getState().messageChangelist).toBe("feature");
  expect(savedDraft("/p", DEFAULT_LIST_ID)).toBe("Fix it");
});

it("commits the rest with the same message when only a Subversion repository is left", async () => {
  useVcs.setState({ kinds: { "/p/payments": "git", "/p/orders": "subversion" } });
  await setAmend(true);
  useCommit.setState({ message: "Reworded" });
  await commitChanges();
  expect(draft()).toMatchObject({ message: "Reworded", amend: false });

  ordersFails = false;
  expect(await commitChanges()).toHaveLength(1);
  expect(commit.mock.calls.at(-1)?.slice(0, 2)).toEqual(["/p/orders", "Reworded"]);
});
