/** With several repositories, Amend asks before one repository's message rewrites the last commit of another. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ commit: vi.fn(), log: vi.fn(), saveAll: vi.fn(), notify: vi.fn() }));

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
      vcsCommit: mocks.commit,
      vcsLog: mocks.log,
      vcsConfigGet: async () => "configured",
    },
  };
});
vi.mock("../ops", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ops")>()),
  saveAll: mocks.saveAll,
}));
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  refreshNow: async () => {},
}));
vi.mock("../DiffEditor", () => ({ DiffEditor: () => <div /> }));

import type { FileStatus, Settings } from "@/bindings";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { provideNotificationService } from "@/workbench/contributions";
import { MessagesHost } from "@/workbench/messages";
import { commitChanges, checkCommitChanges } from "../changeOps";
import { initialChangelists, useChangelists } from "../changelists";
import { showCommitDialog } from "../CommitDialog";
import { installDraftRevision } from "../commitSelection";
import { flushDraft, installCommitMessages, setAmend, useCommit } from "../commitStore";
import { CommitToolWindow } from "../CommitView";
import { VcsDialogHost } from "../dialogs";
import { useVcs } from "../store";

const API = "/p/api/a.ts";
const API2 = "/p/api/a2.ts";
const WEB = "/p/web/b.ts";
const file = (path: string): FileStatus => ({
  path,
  relPath: path.slice(path.indexOf("/", 3) + 1),
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
});

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
const include = async (...paths: string[]) => {
  act(() =>
    useCommit.setState({
      checks: new Map([API, API2, WEB].map((path) => [path, paths.includes(path) ? "all" : "none"])),
    }),
  );
  await settle();
};
const type = async (message: string) => {
  act(() => useCommit.setState({ message }));
  await settle();
};
const toggleAmend = async () => {
  fireEvent.click(screen.getByRole("checkbox", { name: "Amend" }));
  await settle();
};
const amendCommit = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Amend Commit" }));
  await settle();
  await waitFor(() => expect(useCommit.getState().operation).toBeNull());
  await settle();
};
const message = () => useCommit.getState().message;
/** Each commit made: its repository, the message and whether it amended. */
const commits = () =>
  mocks.commit.mock.calls.map(([root, text, options]) => [root, text, (options as { amend: boolean }).amend]);
const warnings = () => mocks.notify.mock.calls.filter(([n]) => n.level === "warning").map(([n]) => n.title);
const question = () => screen.queryByRole("dialog", { name: "Commit Message from Another Repository" });
/** Presses Amend Commit, which asks first; returns what it says. */
const ask = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Amend Commit" }));
  await waitFor(() => expect(question()).toBeInTheDocument());
  return question()!.textContent;
};
const answer = async (button: "Amend Anyway" | "Cancel") => {
  fireEvent.click(within(question()!).getByRole("button", { name: button }));
  await settle();
  await waitFor(() => expect(useCommit.getState().operation).toBeNull());
  await settle();
};
const CHANGED = "The repository for the amend target has changed.";

let dispose: Array<() => void>;

beforeEach(() => {
  localStorage.clear();
  mocks.commit.mockReset().mockResolvedValue("c1");
  mocks.log.mockReset().mockImplementation(async (root: string) => [{ id: root, message: `HEAD of ${root}\n` }]);
  mocks.saveAll.mockReset().mockResolvedValue(undefined);
  mocks.notify.mockReset();
  provideNotificationService({ notify: mocks.notify } as never);
  useProject.setState({ settings: null, project: null });
  useVcs.setState({
    available: true,
    root: "/p",
    repo: "/p/api",
    roots: ["/p/api", "/p/web"],
    kinds: { "/p/api": "git", "/p/web": "git" },
    status: [file(API), file(API2), file(WEB)],
    branch: null,
    operations: {},
    heads: {},
  });
  useChangelists.setState({ root: "/p", loaded: true, state: initialChangelists() });
  useCommit.setState({
    message: "my draft",
    amend: false,
    checks: new Map(),
    dialogList: null,
    checkResult: null,
    operation: null,
  });
  dispose = [installCommitMessages(), installDraftRevision()];
});

afterEach(() => {
  dispose.forEach((off) => off());
  cleanup();
  flushDraft();
  useCommit.setState({
    message: "",
    amend: false,
    checks: new Map(),
    excludedStagedRepos: new Set(),
    groupByRepo: useCommit.getInitialState().groupByRepo,
  });
  useVcs.setState({ roots: [], root: null, repo: null, status: [], kinds: {} });
  useProject.setState({ settings: null });
});

describe("the Commit tool window", () => {
  beforeEach(async () => {
    render(
      <>
        <CommitToolWindow />
        <MessagesHost />
      </>,
    );
    await include(API);
  });

  describe.each(["HEAD of /p/api", "edited"])("with the message %j, for another repository", (text) => {
    beforeEach(async () => {
      await toggleAmend();
      await type(text);
      await include(WEB);
    });

    it("asks first, and commits nothing when cancelled", async () => {
      const said = await ask();
      expect(said).toContain("loaded from api");
      expect(said).toContain("replaces the last commit message in web");
      await answer("Cancel");
      expect(commits()).toEqual([]);
      expect(useCommit.getState()).toMatchObject({ amend: true, message: text });
    });

    it("amends once the user goes on", async () => {
      await ask();
      await answer("Amend Anyway");
      expect(commits()).toEqual([["/p/web", text, true]]);
    });

    it("asks again after that commit failed, but not for the repository the message is from", async () => {
      mocks.commit.mockRejectedValueOnce(new Error("hook failed"));
      await ask();
      await answer("Amend Anyway");
      await ask();
      await answer("Cancel");
      mocks.commit.mockClear();
      await include(API);
      await amendCommit();
      expect(commits()).toEqual([["/p/api", text, true]]);
    });
  });

  it("loads the other repository's message when Amend is selected again, as the question says", async () => {
    await toggleAmend();
    await include(WEB);
    await toggleAmend();
    expect(message()).toBe("my draft");
    await toggleAmend();
    await amendCommit();
    expect(commits()).toEqual([["/p/web", "HEAD of /p/web", true]]);
  });

  it("asks when a repository is added to the one the message is from", async () => {
    await toggleAmend();
    await include(API, WEB);
    expect(await ask()).toContain("replaces the last commit message in web, api");
    await answer("Cancel");
    expect(commits()).toEqual([]);
  });

  it("asks when the message of one of the repositories could not be read", async () => {
    await include(API, WEB);
    mocks.log.mockRejectedValueOnce(new Error("unavailable"));
    await toggleAmend();
    expect(await ask()).toContain("loaded from api");
    await answer("Cancel");
    expect(commits()).toEqual([]);
  });

  it("cannot commit while Amend reads the message", async () => {
    const api = deferred<unknown>();
    mocks.log.mockReturnValueOnce(api.promise);
    await toggleAmend();
    expect(screen.getByRole("button", { name: "Amend Commit" })).toBeDisabled();
    await act(async () => api.resolve([{ id: "a", message: "HEAD of /p/api" }]));
    await amendCommit();
    expect(commits()).toEqual([["/p/api", "HEAD of /p/api", true]]);
  });

  it("can commit again when Amend is cleared while it reads the message", async () => {
    mocks.log.mockReturnValueOnce(new Promise(() => {}));
    await toggleAmend();
    await toggleAmend();
    fireEvent.click(screen.getByRole("button", { name: "Commit" }));
    await settle();
    expect(commits()).toEqual([["/p/api", "my draft", false]]);
  });

  it("commits when an excluded file goes away during the question", async () => {
    await toggleAmend();
    await include(WEB);
    await ask();
    act(() => {
      useVcs.setState({ status: [file(API), file(WEB)] });
      useCommit.setState((s) => ({ checks: new Map([...s.checks].filter(([path]) => path !== API2)) }));
    });
    await answer("Amend Anyway");
    expect(commits()).toEqual([["/p/web", "HEAD of /p/api", true]]);
  });

  it("commits nothing, and says so, when the asked repository is no longer the one to amend", async () => {
    await toggleAmend();
    await include(WEB);
    await ask();
    act(() => useVcs.setState({ status: [file(API), file(API2)] }));
    await answer("Amend Anyway");
    expect(commits()).toEqual([]);
    expect(warnings()).toEqual([CHANGED]);
  });

  it("commits nothing, and says so, when Amend ended during the question", async () => {
    await toggleAmend();
    await include(WEB);
    await ask();
    await act(() => setAmend(false));
    await answer("Amend Anyway");
    expect(commits()).toEqual([]);
    expect(warnings()).toEqual([CHANGED]);
  });

  it("commits nothing, and says so, when the refresh adds a repository", async () => {
    act(() => useVcs.setState({ status: [file(API)] }));
    act(() => useCommit.setState({ checks: new Map() }));
    await toggleAmend();
    mocks.saveAll.mockImplementationOnce(async () => useVcs.setState({ status: [file(API), file(WEB)] }));
    await amendCommit();
    expect(commits()).toEqual([]);
    expect(warnings()).toEqual([CHANGED]);
  });

  describe("as before", () => {
    afterEach(() => {
      expect(question()).toBeNull();
      expect(warnings()).toEqual([]);
    });

    it.each(["HEAD of /p/api", "edited"])("keeps %j for other files of the same repository", async (text) => {
      await toggleAmend();
      await type(text);
      await include(API2);
      await include();
      await include(API, API2);
      await amendCommit();
      expect(commits()).toEqual([["/p/api", text, true]]);
    });

    it("amends the first repository after its files were excluded and included again", async () => {
      await toggleAmend();
      mocks.log.mockRejectedValue(new Error("unavailable"));
      await include(WEB);
      await type("HEAD of /p/api!");
      await include(API);
      await type("HEAD of /p/api");
      await amendCommit();
      expect(commits()).toEqual([["/p/api", "HEAD of /p/api", true]]);
    });

    it("amends both repositories with their joined messages, also after one was excluded for a while", async () => {
      await include(API, WEB);
      await toggleAmend();
      mocks.log.mockRejectedValue(new Error("unavailable"));
      await include(API);
      await include(API, WEB);
      await amendCommit();
      const joined = "HEAD of /p/web\nHEAD of /p/api";
      expect(commits()).toEqual([
        ["/p/web", joined, true],
        ["/p/api", joined, true],
      ]);
    });

    it("keeps the other repository's own message when the field was cleared", async () => {
      await toggleAmend();
      await type(" ");
      await include(WEB);
      await amendCommit();
      expect(commits()).toEqual([["/p/web", "", true]]);
    });

    it("amends with the typed message when Amend was checked before any file", async () => {
      await include();
      await toggleAmend();
      await include(WEB);
      await amendCommit();
      expect(commits()).toEqual([["/p/web", "my draft", true]]);
    });

    it("amends with the typed message when there was no message to load", async () => {
      mocks.log.mockResolvedValueOnce([]);
      await toggleAmend();
      await include(WEB);
      await amendCommit();
      expect(commits()).toEqual([["/p/web", "my draft", true]]);
    });

    it.each([[WEB], [API, WEB]])(
      "amends with the typed message when the last commit has an empty one (%#)",
      async (...paths) => {
        mocks.log.mockResolvedValueOnce([{ id: "a", message: "" }]);
        await toggleAmend();
        await include(...paths);
        await amendCommit();
        expect(new Set(commits().map(([, text]) => text))).toEqual(new Set(["my draft"]));
        expect(commits()).toHaveLength(paths.length);
      },
    );

    it("amends both repositories when only one of their last commits has a message", async () => {
      await include(API, WEB);
      mocks.log.mockResolvedValueOnce([{ id: "w", message: "" }]);
      await toggleAmend();
      await amendCommit();
      expect(commits()).toEqual([
        ["/p/web", "HEAD of /p/api", true],
        ["/p/api", "HEAD of /p/api", true],
      ]);
    });

    it("runs the commit checks while Amend reads the message", async () => {
      mocks.log.mockReturnValueOnce(new Promise(() => {}));
      await toggleAmend();
      await act(() => checkCommitChanges());
      expect(mocks.saveAll).toHaveBeenCalledTimes(1);
    });

    it("adds a Subversion working copy, whose last commit is not amended", async () => {
      act(() => useVcs.setState({ kinds: { "/p/api": "git", "/p/web": "subversion" } }));
      await toggleAmend();
      await include(API, WEB);
      await amendCommit();
      expect(commits()).toEqual([
        ["/p/web", "HEAD of /p/api", false],
        ["/p/api", "HEAD of /p/api", true],
      ]);
    });
  });
});

it("asks when other repositories were staged since Amend was selected", async () => {
  useProject.setState({ settings: { vcs: { git: { stagingArea: true }, commit: { nonModal: true } } } as Settings });
  const staged = (path: string): FileStatus => ({ ...file(path), staged: "modified", unstaged: null });
  useVcs.setState({ status: [staged(API), file(WEB)] });
  render(
    <>
      <CommitToolWindow />
      <MessagesHost />
    </>,
  );
  await toggleAmend();
  act(() => useVcs.setState({ status: [file(API), staged(WEB)] }));
  await settle();
  await ask();
  await answer("Cancel");
  expect(commits()).toEqual([]);
});

it("says that nothing is selected once every staged repository is excluded", async () => {
  useProject.setState({ settings: { vcs: { git: { stagingArea: true }, commit: { nonModal: true } } } as Settings });
  useVcs.setState({ status: [API, WEB].map((path) => ({ ...file(path), staged: "modified", unstaged: null })) });
  useCommit.setState({ groupByRepo: true });
  render(
    <>
      <CommitToolWindow />
      <MessagesHost />
    </>,
  );
  await toggleAmend();
  act(() => useCommit.setState({ excludedStagedRepos: new Set(["/p/api", "/p/web"]) }));
  await act(async () => void commitChanges());
  await settle();
  expect(question()).toBeNull();
  expect(warnings()).toEqual(["No changes selected for commit"]);
});

it("asks in the Commit dialog after another changelist was chosen", async () => {
  const state = initialChangelists();
  state.lists.push({ id: "web", name: "Web", comment: "" });
  state.files = { "web/b.ts": "web" };
  useVcs.setState({ status: [API, API2, WEB].map((path) => ({ ...file(path), relPath: path.slice(3) })) });
  useChangelists.setState({ state });
  useProject.setState({ settings: { vcs: { commit: { nonModal: false } } } as Settings });
  render(
    <>
      <VcsDialogHost />
      <MessagesHost />
    </>,
  );
  act(() => showCommitDialog());
  await settle();
  const dialog = within(screen.getByRole("dialog", { name: "Commit Changes" }));
  await toggleAmend();
  fireEvent.click(dialog.getByRole("button", { name: "Changelist" }));
  fireEvent.click(screen.getByRole("option", { name: "Web" }));
  await settle();
  await ask();
  await answer("Cancel");
  expect(commits()).toEqual([]);
  await ask();
  await answer("Amend Anyway");
  expect(commits()).toEqual([["/p/web", "HEAD of /p/api", true]]);
});
