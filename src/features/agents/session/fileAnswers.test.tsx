/** Rollback… and Keep or Accept… in the file headers of a task's Changes tab (#11595). */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentAcceptOutcome,
  AgentChange,
  AgentCommit,
  AgentReviewFile,
  AgentReviewKeep,
  AgentTask,
  KnownText,
} from "@/bindings";
import type { CombinedDiffHandle, CombinedDiffItem } from "@/features/vcs/CombinedDiff";
import { useProject } from "@/platform/project";
import { provideEditorService } from "@/workbench/contributions";

/** What accepting is told was shown: versions by path, and the text of the first. */
type Shown = { versions: Record<string, string>; text?: string };

const mocks = vi.hoisted(() => ({
  changes: [] as AgentChange[],
  turn: null as AgentChange[] | null,
  commits: [] as AgentCommit[],
  recorded: [] as object[],
  /** Path → text and stamp; a missing file has no entry. */
  disk: new Map<string, { text: string; time: number }>(),
  /** What the diffs show, when it isn't what is on disk. */
  shown: new Map<string, string | null | undefined>(),
  stamps: true,
  /** Holds back the next reads of the lists. */
  reading: null as Promise<void> | null,
  reveal: vi.fn<(key: string) => void>(),
  confirm: vi.fn(async () => true),
  rollback: vi.fn<(paths: string[]) => void>(),
  keep: vi.fn<(targets: AgentReviewKeep[]) => string[]>(),
  hunks: vi.fn<(path: string) => object>(),
  /** What an earlier commit or turn changed too: a diff against `HEAD` or the last turn leaves that out. */
  earlier: [] as string[],
  /** What there is to accept, when it isn't what is listed: relative paths. */
  net: null as string[] | null,
  /** Relative path → text in the local checkout. */
  checkout: new Map<string, string>(),
  accept: vi.fn<(paths: string[] | null, shown?: Shown) => Promise<AgentAcceptOutcome>>(),
  saveAll: vi.fn(async () => {}),
  notify: vi.fn<(notice: { title: string; body?: string }) => void>(),
}));

vi.mock("@/features/vcs/CombinedDiff", async () => {
  const React = await import("react");
  return {
    CombinedDiffView: (props: {
      items: CombinedDiffItem[];
      files?: { content: React.ReactNode };
      toolbarStart?: React.ReactNode;
      toolbarEnd?: React.ReactNode;
      fileActions?: (key: string) => React.ReactNode;
      folded: ReadonlySet<string>;
      handle?: React.Ref<CombinedDiffHandle>;
    }) => {
      React.useImperativeHandle(props.handle, () => ({
        reveal: mocks.reveal,
        shownText: (key) => {
          const path = key.slice(key.lastIndexOf(":") + 1);
          return mocks.shown.has(path) ? mocks.shown.get(path) : (mocks.disk.get(path)?.text ?? "");
        },
      }));
      return (
        <div data-combined-scroll tabIndex={-1}>
          {props.toolbarStart}
          {props.toolbarEnd}
          {props.files?.content}
          {props.items.map(({ key }) => (
            <section key={key} aria-label={key} data-folded={props.folded.has(key)}>
              {props.fileActions?.(key)}
            </section>
          ))}
        </div>
      );
    },
  };
});
vi.mock("@/workbench/messages", () => ({ confirm: mocks.confirm }));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<object>()),
  notifications: () => ({ notify: mocks.notify }),
}));
/** The host's side of accepting, as `worktree.rs` does it. */
const toAccept = () => mocks.net ?? mocks.changes.map((c) => c.relPath);
const inTask = (path: string) => mocks.disk.get(`/repo/${path}`)?.text;
const version = (path: string) => (inTask(path) === undefined ? "" : `bytes of ${inTask(path)}`);
/** Each row with what accepting it copies, unless it shows a file that is gone, or one that is back. */
const marked = (rows: readonly AgentChange[], whole = (path: string) => !mocks.earlier.includes(path)) =>
  rows.map((row): AgentChange => {
    const now = version(row.relPath);
    if (!toAccept().includes(row.relPath) || (now === "") !== (row.kind === "deleted")) return { ...row };
    const accepted = inTask(row.relPath) === mocks.checkout.get(row.relPath);
    return { ...row, accept: { version: now, accepted, whole: whole(row.relPath) } };
  });
const copy = async (paths: string[] | null, shown?: Shown) => {
  const outcome: AgentAcceptOutcome = { accepted: [], skipped: [] };
  const seen = (path: string) =>
    shown?.text !== undefined && path === paths![0]
      ? shown.text === inTask(path)
      : !shown || shown.versions[path] === version(path);
  for (const path of paths ?? toAccept()) {
    if (!toAccept().includes(path)) outcome.skipped.push({ path, reason: "no longer has a change" });
    else if (!seen(path)) outcome.skipped.push({ path, reason: "no longer the same" });
    else if (mocks.checkout.get(path) === "mine") outcome.skipped.push({ path, reason: "has its own changes" });
    else {
      outcome.accepted.push(path);
      if (inTask(path) === undefined) mocks.checkout.delete(path);
      else mocks.checkout.set(path, inTask(path)!);
    }
  }
  return outcome;
};

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok", data });
  return {
    ...real,
    call: async (answer: Promise<{ data: unknown }>) => (await answer).data,
    onIdeEvent: () => () => {},
    commands: {
      ...real.commands,
      agentChanges: async (_: string, view: string | null) => {
        await mocks.reading;
        return ok(view === "lastTurn" ? marked(mocks.turn ?? mocks.changes) : marked(mocks.changes, () => true));
      },
      agentGroupedChanges: () =>
        ok({
          uncommitted: marked(mocks.changes),
          commits: mocks.commits.map((commit) => ({ ...commit, files: marked(commit.files, () => false) })),
        }),
      agentRecordedChanges: () => ok(mocks.recorded),
      agentBaseText: () => ok(""),
      vcsBranchInfo: () => ok({ head: "main" }),
      agentRollbackChanges: (_: string, paths: string[]) => {
        mocks.rollback(paths);
        return ok(null);
      },
      agentAcceptChanges: async (
        _: string,
        paths: string[] | null,
        versions: Record<string, string> | null,
        text: KnownText | null,
      ) => ok(await mocks.accept(paths, versions ? { versions, text: text?.text } : undefined)),
      agentSwapAcceptedChanges: async () => ok(await mocks.accept(null)),
      agentUnacceptChanges: async () => {
        mocks.checkout = new Map(toAccept().map((path) => [path, "base"]));
        return ok({ accepted: [], skipped: [] });
      },
      vcsOpenExternalLog: () => ok(null),
      agentReviewKeep: async (targets: AgentReviewKeep[]) => ok(mocks.keep(targets)),
      agentReviewHunks: async (path: string) => ok(mocks.hunks(path)),
      fsProbe: (path: string) => {
        const text = mocks.disk.get(path)?.text;
        if (text === undefined) return Promise.reject(new Error("No such file"));
        return ok({ binary: text.includes("\0") });
      },
      fsStamps: async (paths: string[]) => {
        if (!mocks.stamps) throw new Error("no such command");
        return ok(paths.map((p) => (mocks.disk.has(p) ? `${mocks.disk.get(p)!.time}` : null)));
      },
      fsReadTexts: (paths: string[]) => ok(paths.map((p) => mocks.disk.get(p)?.text ?? null)),
      fsDiffTexts: (files: { path: string; text: string }[]) =>
        ok(
          files.map(({ path, text }) => {
            const now = mocks.disk.get(path)?.text;
            if (now === undefined) return { kind: "unread" };
            if (now.includes("\0") || now === "too large to compare") return { kind: "noText" };
            return { kind: "changes", changes: now === text ? [] : [{ from: 0, to: text.length, insert: now }] };
          }),
        ),
    },
  };
});

import { CHANGES_KIND, changesKey } from "../model";
import { setChangesOptions } from "../changesOptions";
import { closeAnswers } from "../review/answers";
import { keepFiles } from "../review/keep";
import { forgetAnswered, receiveReview, resetReview, useReview } from "../review/store";
import { acceptChanges, refreshChanges, swapAcceptedChanges, unacceptChanges, useAgents } from "../store";
import { acceptTaskFile, ChangesTab } from "./ChangesTab";

const NAMES = ["a.ts", "b.ts", "c.ts"];
const at = (name: string) => `/repo/${name}`;
const change = (name: string, kind: AgentChange["kind"] = "modified"): AgentChange => ({
  path: at(name),
  relPath: name,
  kind,
  added: 1,
  removed: 1,
  oldPath: null,
  repo: null,
});
const queued = (name: string, revision = 1): AgentReviewFile => ({
  path: at(name),
  revision,
  hunks: 1,
  newFile: false,
  pending: false,
  unconfirmed: false,
});
const task = (patch: Partial<AgentTask> = {}) =>
  ({
    id: "t",
    projectRoot: "/repo",
    title: "Task",
    provider: "claude",
    status: "ready",
    isolation: "local",
    cwd: "/repo",
    branch: null,
    base: "main",
    baseCommit: "1",
    expiredCheckpoints: null,
    background: [],
    ...patch,
  }) as unknown as AgentTask;

const setTask = (patch: Partial<AgentTask>) => act(() => useAgents.setState({ tasks: new Map([["t", task(patch)]]) }));
const reviewEdits = (on: boolean) =>
  act(() => useProject.setState({ settings: { agents: { reviewEdits: on } } as never }));
let time = 0;
const write = (name: string, text: string) => mocks.disk.set(at(name), { text, time: ++time });
const refresh = async () => {
  await act(async () => {
    await refreshChanges("t");
    await new Promise((done) => setTimeout(done, 5));
  });
};
/** A turn of the agent, during which `edit` runs. */
const turn = async (edit: () => void, patch: Partial<AgentTask> = {}) => {
  setTask({ ...patch, status: "running" });
  edit();
  await refresh();
  setTask({ ...patch, status: "ready" });
  await refresh();
};

const header = (name: string) => within(screen.getByRole("region", { name: at(name) }));
const button = (name: string, label: string) => header(name).queryByRole("button", { name: label });
const isKept = (name: string) => screen.getByRole("region", { name: at(name) }).dataset.folded === "true";
const keep = async (name: string) => {
  fireEvent.click(button(name, "Keep")!);
  await waitFor(() => expect(isKept(name)).toBe(true));
};
const open = async (patch: Partial<AgentTask> = {}) => {
  setTask(patch);
  const tab = render(<ChangesTab input={{ kind: CHANGES_KIND, key: changesKey("t"), data: { task: "t" } }} />);
  await waitFor(() => expect(screen.getAllByRole("region").length).toBeGreaterThan(mocks.changes.length));
  return tab;
};

beforeEach(() => {
  vi.clearAllMocks();
  closeAnswers("t");
  mocks.confirm.mockResolvedValue(true);
  mocks.keep.mockReturnValue([]);
  mocks.hunks.mockImplementation((path) => ({
    path,
    revision: 1,
    pending: false,
    text: mocks.disk.get(path)?.text,
    exact: true,
    hunks: [],
  }));
  mocks.stamps = true;
  mocks.reading = null;
  mocks.turn = null;
  mocks.recorded = [];
  mocks.commits = [];
  mocks.net = null;
  mocks.earlier = [];
  mocks.checkout = new Map(NAMES.map((name) => [name, "base"]));
  mocks.accept.mockReset().mockImplementation(copy);
  mocks.shown.clear();
  mocks.disk.clear();
  mocks.changes = NAMES.map((name) => change(name));
  NAMES.forEach((name) => write(name, `${name} by the agent`));
  provideEditorService({
    openFile: vi.fn(),
    openInput: vi.fn(),
    closeInput: vi.fn(),
    saveAll: mocks.saveAll,
  } as never);
  useProject.setState({ project: { name: "repo", root: "/repo", trusted: true, isGit: true } as never });
  setChangesOptions({ scope: "task", groupByCommit: true });
  resetReview();
  reviewEdits(false);
  useAgents.setState({
    loaded: true,
    changes: new Map(),
    turnChanges: new Map(),
    groupedChanges: new Map(),
    copies: [],
    entries: new Map(),
  });
});
afterEach(cleanup);

describe("Keep in a file's header", () => {
  it("folds the file, goes to the next unanswered one and can be undone", async () => {
    await open();
    await keep("b.ts");
    await waitFor(() => expect(button("c.ts", "Keep")).toHaveFocus());
    expect(mocks.reveal).toHaveBeenLastCalledWith(at("c.ts"));
    expect(screen.getByLabelText("Kept")).toBeVisible();
    await keep("c.ts");
    // Round to the one skipped above, and past the kept ones.
    await waitFor(() => expect(button("a.ts", "Keep")).toHaveFocus());
    await keep("a.ts");
    await waitFor(() => expect(document.activeElement).toHaveAttribute("data-combined-scroll"));

    fireEvent.click(button("b.ts", "Undo Keep")!);
    expect(isKept("b.ts")).toBe(false);
    expect(isKept("a.ts")).toBe(true);
    await waitFor(() => expect(button("b.ts", "Keep")).toHaveFocus());
    expect(mocks.keep).not.toHaveBeenCalled();
    expect(mocks.rollback).not.toHaveBeenCalled();
  });

  it("shares answers between splits and keeps them when the tab is hidden", async () => {
    const first = await open();
    await keep("a.ts");
    first.unmount();
    const left = await open();
    expect(isKept("a.ts")).toBe(true);
    await open();
    const headers = await waitFor(() => {
      const panes = screen.getAllByRole("region", { name: at("a.ts") });
      expect(panes).toHaveLength(2);
      return panes;
    });
    fireEvent.click(within(headers[1]!).getByRole("button", { name: "Undo Keep" }));
    expect(headers[0]).toHaveAttribute("data-folded", "false");
    left.unmount();
    expect(isKept("a.ts")).toBe(false);
  });

  it("notices a rewrite while the tab is hidden", async () => {
    const tab = await open();
    await keep("a.ts");
    await keep("b.ts");
    tab.unmount();
    await turn(() => write("a.ts", "again"));
    await open();
    await waitFor(() => expect(NAMES.map(isKept)).toEqual([false, true, false]));
  });

  it("ignores the repeats of a held Enter", async () => {
    await open();
    const enter = (repeat: boolean) => fireEvent.keyDown(button("a.ts", "Keep")!, { key: "Enter", repeat });
    // `false`: the default action, the click, was prevented.
    expect(enter(false)).toBe(true);
    expect(enter(true)).toBe(false);
    expect(fireEvent.keyDown(button("a.ts", "Keep")!, { key: "Tab", repeat: true })).toBe(true);
    await keep("a.ts");
    expect(fireEvent.keyDown(button("a.ts", "Undo Keep")!, { key: "Enter", repeat: true })).toBe(false);
  });

  it("keeps only what is on screen at the click", async () => {
    await open();
    // Folded, or still loading: shown first.
    mocks.shown.set(at("a.ts"), undefined);
    fireEvent.click(button("a.ts", "Keep")!);
    await act(async () => {});
    expect(isKept("a.ts")).toBe(false);
    expect(mocks.reveal).toHaveBeenCalledWith(at("a.ts"));
    // The file has moved on, the diff not yet.
    mocks.shown.set(at("a.ts"), "older");
    fireEvent.click(button("a.ts", "Keep")!);
    await waitFor(() => expect(mocks.notify).toHaveBeenCalledTimes(1));
    expect(isKept("a.ts")).toBe(false);
    mocks.shown.clear();
    await keep("a.ts");
  });

  it("takes a double click for one answer", async () => {
    await open();
    await keep("a.ts");
    fireEvent.click(button("b.ts", "Keep")!, { detail: 2 });
    await refresh();
    expect(isKept("b.ts")).toBe(false);
  });

  it("leaves the focus where the user went meanwhile", async () => {
    await open();
    reviewEdits(true);
    act(() => receiveReview(NAMES.map((name) => queued(name))));
    let answer!: () => void;
    const slow = new Promise<string[]>((done) => (answer = () => done([])));
    mocks.keep.mockReturnValue(slow as never);
    fireEvent.click(button("a.ts", "Keep")!);
    const elsewhere = document.body.appendChild(document.createElement("input"));
    elsewhere.focus();
    await act(async () => answer());
    act(() => receiveReview([queued("b.ts"), queued("c.ts")]));
    expect(isKept("a.ts")).toBe(true);
    expect(elsewhere).toHaveFocus();
    expect(mocks.reveal).not.toHaveBeenCalled();
    elsewhere.remove();
  });

  it("isn't there for a worktree made outside the IDE, and neither is Accept…", async () => {
    await open({ branch: "agent/x", cwd: "/elsewhere/wt" });
    expect(screen.queryByRole("button", { name: /^(Keep|Accept…|Rollback…)$/ })).toBeNull();
  });

  it("counts in Whole Task and Last Turn alike", async () => {
    await open();
    await keep("a.ts");
    mocks.turn = [change("a.ts"), change("c.ts")];
    fireEvent.click(screen.getByRole("tab", { name: "Last Turn" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: at("b.ts") })).toBeNull());
    expect(isKept("a.ts")).toBe(true);
    await keep("c.ts");
    fireEvent.click(screen.getByRole("tab", { name: "Whole Task" }));
    await waitFor(() => expect(button("b.ts", "Keep")).not.toBeNull());
    expect(NAMES.map(isKept)).toEqual([true, false, true]);
  });
});

describe("a kept file", () => {
  it("goes back to unanswered when the agent edits it again", async () => {
    await open();
    await keep("a.ts");
    await keep("b.ts");
    await turn(() => write("a.ts", "again"));
    expect(NAMES.map(isKept)).toEqual([false, true, false]);
    expect(button("a.ts", "Keep")).not.toBeNull();
  });

  it("goes back on a host without stamps too", async () => {
    mocks.stamps = false;
    await open();
    await keep("a.ts");
    await keep("b.ts");
    await turn(() => write("a.ts", "again"));
    expect(NAMES.map(isKept)).toEqual([false, true, false]);
  });

  it("goes back when what was deleted is made again, or a binary file is written", async () => {
    mocks.changes = [change("a.ts", "deleted"), change("b.ts"), change("c.ts")];
    mocks.disk.delete(at("a.ts"));
    write("b.ts", "\0one");
    mocks.shown.set(at("b.ts"), null);
    await open();
    await keep("a.ts");
    await keep("b.ts");
    await refresh();
    await turn(() => {});
    expect(NAMES.map(isKept)).toEqual([true, true, false]);
    await turn(() => {
      mocks.changes = NAMES.map((name) => change(name));
      write("a.ts", "back");
      write("b.ts", "\0two");
    });
    expect(NAMES.map(isKept)).toEqual([false, false, false]);
  });

  it("stays kept when it is empty and only touched", async () => {
    write("a.ts", "");
    await open();
    await keep("a.ts");
    await turn(() => write("a.ts", ""));
    expect(isKept("a.ts")).toBe(true);
    await turn(() => write("a.ts", "filled"));
    expect(isKept("a.ts")).toBe(false);
  });

  it("goes back when the agent's edit shows only after the file or the list was gone for a moment", async () => {
    await open();
    await keep("a.ts");
    await keep("b.ts");
    const { changes } = mocks;
    setTask({ status: "running" });
    mocks.disk.delete(at("a.ts"));
    await refresh();
    mocks.changes = [];
    await refresh();
    // The turn is over by the time they can be compared.
    setTask({ status: "ready" });
    await refresh();
    write("a.ts", "again");
    write("b.ts", "again");
    mocks.changes = changes;
    await refresh();
    expect(NAMES.map(isKept)).toEqual([false, false, false]);
  });

  it("stays kept while nothing of the agent's changed in it", async () => {
    await open();
    await keep("a.ts");
    // Read during a turn: touched only, missing for a moment, out of the list for a moment.
    await turn(() => write("a.ts", "a.ts by the agent"));
    const file = mocks.disk.get(at("a.ts"))!;
    await turn(() => mocks.disk.delete(at("a.ts")));
    mocks.disk.set(at("a.ts"), file);
    const { changes } = mocks;
    mocks.changes = [];
    await refresh();
    mocks.changes = changes;
    await refresh();
    expect(isKept("a.ts")).toBe(true);
    // The user's own edit, and then a turn that leaves the file alone.
    write("a.ts", "mine");
    await refresh();
    await turn(() => write("b.ts", "again"));
    expect(isKept("a.ts")).toBe(true);
  });
});

describe("with the editor's review queue", () => {
  const keepFile = (name: string, revision = 1) =>
    act(async () => keepFiles([{ path: at(name), revision, hunk: null }]));

  beforeEach(() => {
    reviewEdits(true);
    act(() => receiveReview(NAMES.map((name) => queued(name))));
    mocks.keep.mockImplementation((targets) => {
      const gone = new Set(targets.map((t) => t.path));
      queueMicrotask(() =>
        act(() => receiveReview([...useReview.getState().files.values()].filter((f) => !gone.has(f.path)))),
      );
      return [];
    });
  });

  it("keeps through it, as Keep File does, and offers no Undo Keep", async () => {
    await open();
    await keep("a.ts");
    expect(mocks.keep.mock.calls).toEqual([[[{ path: at("a.ts"), revision: 1, hunk: null }]]]);
    await waitFor(() => expect(button("b.ts", "Keep")).toHaveFocus());
    expect(header("a.ts").getByText("Kept")).toBeVisible();
    expect(button("a.ts", "Undo Keep")).toBeNull();
    // Nor once the setting is off: it would undo this side alone.
    reviewEdits(false);
    expect(button("a.ts", "Undo Keep")).toBeNull();
  });

  it("offers no Undo Keep for a file the queue doesn't hold", async () => {
    act(() => resetReview());
    await open();
    await keep("a.ts");
    expect(mocks.keep).not.toHaveBeenCalled();
    expect(button("a.ts", "Undo Keep")).toBeNull();
    reviewEdits(false);
    expect(button("a.ts", "Undo Keep")).not.toBeNull();
  });

  it("reveals a collapsed queued diff before allowing a new answer", async () => {
    await open();
    mocks.shown.set(at("a.ts"), undefined);
    fireEvent.click(button("a.ts", "Keep")!);
    await act(async () => {});
    expect(mocks.keep).not.toHaveBeenCalled();
    expect(isKept("a.ts")).toBe(false);
    expect(mocks.reveal).toHaveBeenCalledWith(at("a.ts"));
    mocks.shown.clear();
    await keep("a.ts");
  });

  it("does not take a queued file's deletion for Keep", async () => {
    await open();
    await turn(() => {
      mocks.disk.delete(at("a.ts"));
      act(() => receiveReview([queued("b.ts"), queued("c.ts")]));
      mocks.changes[0] = change("a.ts", "deleted");
    });
    expect(isKept("a.ts")).toBe(false);
    await keep("a.ts");
  });

  it("remembers an editor answer while Changes is hidden across another turn", async () => {
    const tab = await open();
    tab.unmount();
    await keepFile("a.ts");
    act(() => forgetAnswered());
    await turn(() => write("b.ts", "again"));
    await open();
    expect(isKept("a.ts")).toBe(true);
  });

  it("has no text to keep for a file shown as a picture", async () => {
    await open();
    mocks.shown.set(at("a.ts"), null);
    fireEvent.click(button("a.ts", "Keep")!);
    await waitFor(() => expect(mocks.notify).toHaveBeenCalledTimes(1));
    expect(mocks.keep).not.toHaveBeenCalled();
    expect(isKept("a.ts")).toBe(false);
  });

  it("refuses when the file changed since it was shown", async () => {
    await open();
    // The queue knows of a text the diff doesn't show yet.
    mocks.shown.set(at("a.ts"), "older");
    fireEvent.click(button("a.ts", "Keep")!);
    await waitFor(() => expect(mocks.notify).toHaveBeenCalledTimes(1));
    expect(mocks.keep).not.toHaveBeenCalled();
    // It moves on as the answer arrives: the queue itself refuses.
    mocks.shown.clear();
    mocks.keep.mockReturnValue([at("a.ts")]);
    fireEvent.click(button("a.ts", "Keep")!);
    await waitFor(() => expect(mocks.notify).toHaveBeenCalledTimes(2));
    expect(mocks.notify.mock.lastCall![0].title).toBe("This change is no longer the same; review it again");
    expect(isKept("a.ts")).toBe(false);
    expect(mocks.reveal).not.toHaveBeenCalled();
  });

  it("answers for the text it kept, not for one written meanwhile", async () => {
    await open({ status: "running" });
    mocks.keep.mockImplementation(() => {
      write("a.ts", "rewritten before the queue could tell");
      act(() => receiveReview([queued("b.ts"), queued("c.ts")]));
      return [];
    });
    fireEvent.click(button("a.ts", "Keep")!);
    await act(async () => {});
    await refresh();
    expect(isKept("a.ts")).toBe(false);
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("is unanswered when the queue has the file again before the answer is back", async () => {
    await open();
    mocks.keep.mockImplementation(() => {
      act(() => receiveReview([queued("b.ts"), queued("c.ts")]));
      act(() => receiveReview([queued("a.ts", 2), queued("b.ts"), queued("c.ts")]));
      return [];
    });
    fireEvent.click(button("a.ts", "Keep")!);
    await refresh();
    expect(isKept("a.ts")).toBe(false);
  });

  it("counts Keep All, and Keep of a file's last single change only", async () => {
    const one = { start: 0, lines: 1 };
    const keepOne = (name: string) => act(async () => keepFiles([{ path: at(name), revision: 1, hunk: one }]));
    act(() => receiveReview([{ ...queued("a.ts"), hunks: 2 }, queued("b.ts"), queued("c.ts")]));
    await open();
    await keepOne("a.ts");
    await keepOne("b.ts");
    expect(NAMES.map(isKept)).toEqual([false, true, false]);
    act(() => receiveReview([queued("a.ts"), queued("c.ts")]));
    // One of them is refused, and then undone.
    mocks.keep.mockReturnValueOnce([at("c.ts")]);
    await act(async () => keepFiles(["a.ts", "c.ts"].map((name) => ({ path: at(name), revision: 1, hunk: null }))));
    act(() => receiveReview([]));
    expect(NAMES.map(isKept)).toEqual([true, true, false]);
  });

  it("shows an answer given in the editor, before the tab was opened or after", async () => {
    await keepFile("a.ts");
    await open();
    expect(NAMES.map(isKept)).toEqual([true, false, false]);
    await keepFile("b.ts");
    await waitFor(() => expect(NAMES.map(isKept)).toEqual([true, true, false]));
    // Nobody pressed anything here: the view stays put.
    expect(mocks.reveal).not.toHaveBeenCalled();
  });

  it("goes back to unanswered as the queue has the file again", async () => {
    await open();
    await keep("a.ts");
    act(() => receiveReview([queued("a.ts", 2), queued("b.ts"), queued("c.ts")]));
    expect(isKept("a.ts")).toBe(false);
    expect(button("a.ts", "Keep")).not.toBeNull();
  });

  it("stays kept once the second edit is answered too", async () => {
    await open();
    await keep("a.ts");
    await turn(() => {
      write("a.ts", "again");
      act(() => receiveReview([queued("a.ts", 2), queued("b.ts"), queued("c.ts")]));
    });
    await keepFile("a.ts", 2);
    await waitFor(() => expect(isKept("a.ts")).toBe(true));
    await turn(() => write("b.ts", "again"));
    expect(isKept("a.ts")).toBe(true);
  });

  it("is the queue's answer once given there, whatever was kept here before", async () => {
    act(() => resetReview());
    reviewEdits(false);
    await open();
    await keep("a.ts");
    expect(button("a.ts", "Undo Keep")).not.toBeNull();
    // Waiting again and answered in the editor before the list is read.
    act(() => receiveReview([queued("a.ts"), queued("b.ts")]));
    expect(isKept("a.ts")).toBe(false);
    await keepFile("a.ts");
    await waitFor(() => expect(isKept("a.ts")).toBe(true));
    expect(button("a.ts", "Undo Keep")).toBeNull();
  });

  it("follows the agent's edits after the setting is turned off", async () => {
    await open();
    await keep("a.ts");
    reviewEdits(false);
    await refresh();
    act(() => forgetAnswered());
    expect(isKept("a.ts")).toBe(true);
    await turn(() => write("a.ts", "again"));
    expect(isKept("a.ts")).toBe(false);
  });
});

describe("Rollback… in a file's header", () => {
  it("asks first, rolls back that file alone and goes to the next", async () => {
    await open();
    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(button("a.ts", "Rollback…")!);
    await act(async () => {});
    expect(mocks.rollback).not.toHaveBeenCalled();

    mocks.rollback.mockImplementation((paths) => {
      mocks.changes = mocks.changes.filter((c) => !paths.includes(c.relPath));
    });
    fireEvent.click(button("a.ts", "Rollback…")!);
    await waitFor(() => expect(screen.queryByRole("region", { name: at("a.ts") })).toBeNull());
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
    expect(mocks.rollback.mock.calls).toEqual([[["a.ts"]]]);
    await waitFor(() => expect(button("b.ts", "Keep")).toHaveFocus());
  });

  it("goes to the next also when the file moves to the recorded edits, which renames the others", async () => {
    await open();
    mocks.rollback.mockImplementation(() => {
      mocks.changes = mocks.changes.slice(1);
      mocks.recorded = [{ path: at("a.ts"), relPath: "a.ts", added: 1, removed: 1, hasBefore: false }];
    });
    fireEvent.click(button("a.ts", "Rollback…")!);
    const next = await screen.findByRole("region", { name: `uncommitted:${at("b.ts")}` });
    await waitFor(() => expect(within(next).getByRole("button", { name: "Keep" })).toHaveFocus());
    expect(mocks.reveal).toHaveBeenLastCalledWith(`uncommitted:${at("b.ts")}`);
  });

  it("waits while the agent works, Keep doesn't", async () => {
    await open({ status: "running" });
    expect(button("a.ts", "Rollback…")).toBeDisabled();
    expect(button("a.ts", "Keep")).toBeEnabled();
  });

  it("is off once the checkpoint expired", async () => {
    await open({ expiredCheckpoints: { baseline: true, turns: 1 } });
    expect(button("a.ts", "Rollback…")).toBeDisabled();
  });
});

describe("answers and disk versions", () => {
  it("does not turn an editor Undo into Keep for an earlier, unanswered edit", async () => {
    await open();
    reviewEdits(true);
    await turn(() => {
      write("a.ts", "a.ts, second edit");
      act(() => receiveReview([queued("a.ts")]));
    });
    write("a.ts", "a.ts by the agent");
    act(() => receiveReview([]));
    await refresh();
    expect(isKept("a.ts")).toBe(false);
  });

  it("checks a kept binary against the first rewrite without an intervening refresh", async () => {
    write("a.ts", "\0one");
    mocks.shown.set(at("a.ts"), null);
    await open();
    await keep("a.ts");
    await turn(() => write("a.ts", "\0two"));
    expect(isKept("a.ts")).toBe(false);
  });

  it("leaves a kept binary file or picture alone while only others change", async () => {
    write("a.ts", "\0one");
    const names = ["a.ts", "b.svg", "c.ts"];
    mocks.changes[1] = change("b.svg");
    write("b.svg", "<svg/>");
    write("c.ts", "too large to compare");
    mocks.shown.set(at("a.ts"), null).set(at("b.svg"), null).set(at("c.ts"), "too large to compare");
    await open();
    await keep("a.ts");
    await keep("b.svg");
    await keep("c.ts");
    await turn(() => {});
    expect(names.map(isKept)).toEqual([true, true, true]);
    await turn(() => write("c.ts", "again"));
    expect(names.map(isKept)).toEqual([true, true, false]);
    // The user's own, while no agent works.
    write("a.ts", "\0mine");
    await refresh();
    await turn(() => write("c.ts", "once more"));
    expect(isKept("a.ts")).toBe(true);
    await turn(() => write("b.svg", "<svg></svg>"));
    expect(names.map(isKept)).toEqual([true, false, false]);
  });

  it("does not keep a file replaced by a different kind since it was shown", async () => {
    write("a.ts", "\0binary now");
    mocks.shown.set(at("a.ts"), "was text").set(at("b.ts"), null);
    await open();
    fireEvent.click(button("a.ts", "Keep")!);
    await waitFor(() => expect(mocks.notify).toHaveBeenCalledTimes(1));
    fireEvent.click(button("b.ts", "Keep")!);
    await waitFor(() => expect(mocks.notify).toHaveBeenCalledTimes(2));
    expect(NAMES.map(isKept)).toEqual([false, false, false]);
  });

  it("refuses a deletion that is back, and a binary file that is gone", async () => {
    mocks.changes = [change("a.ts", "deleted"), change("b.ts"), change("c.ts")];
    mocks.shown.set(at("a.ts"), "").set(at("b.ts"), null);
    mocks.disk.delete(at("b.ts"));
    await open();
    fireEvent.click(button("a.ts", "Keep")!);
    await waitFor(() => expect(mocks.notify).toHaveBeenCalledTimes(1));
    fireEvent.click(button("b.ts", "Keep")!);
    await waitFor(() => expect(mocks.notify).toHaveBeenCalledTimes(2));
    expect(NAMES.map(isKept)).toEqual([false, false, false]);
  });

  it("does not accept a vanished text file before the deletion is shown", async () => {
    await open();
    mocks.shown.set(at("a.ts"), mocks.disk.get(at("a.ts"))!.text);
    mocks.disk.delete(at("a.ts"));
    fireEvent.click(button("a.ts", "Keep")!);
    await act(async () => {});
    expect(isKept("a.ts")).toBe(false);
    expect(mocks.notify).toHaveBeenCalledOnce();
  });
});

describe("Accept… in a worktree task's file header", () => {
  const worktree = { isolation: "worktree", branch: "agent/x", cwd: "/repo/.wt" } as const;
  const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 8))));
  const region = (key: string) => screen.getByRole("region", { name: key.replace(/(?=[^:]*$)/, "/repo/") });
  /** What a file's header offers; "accepted" only when it is folded and says so. */
  const head = (key: string) => {
    const labels = [...region(key).querySelectorAll("button")].map((b) =>
      b.disabled ? `(${b.textContent})` : b.textContent,
    );
    const accepted = within(region(key)).queryByText("Accepted");
    expect(!!accepted).toBe(region(key).dataset.folded === "true");
    return accepted
      ? "accepted"
      : (within(region(key)).queryByText("Copying…")?.textContent.trim() ?? labels.join(" "));
  };
  const heads = () => NAMES.map((name) => head(name));
  const waits = "Rollback… Accept…";
  const press = async (key: string) => {
    fireEvent.click(within(region(key)).getByRole("button", { name: "Accept…" }));
    await settle();
  };
  const all = () => heads().map((label) => label === "accepted");
  const notices = () => mocks.notify.mock.calls.map(([{ title, body }]) => [title, body]);
  const acceptAll = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Accept All Changes…" }));
    await settle();
  };
  const lastTurn = async (...rows: AgentChange[]) => {
    mocks.turn = rows;
    fireEvent.click(screen.getByRole("tab", { name: "Last Turn" }));
    await settle();
  };
  /** Copies that end when told: the first begun is `ends[0]`. */
  const slowly = () => {
    const ends: (() => void)[] = [];
    mocks.accept.mockImplementation(async (paths, shown) => {
      await new Promise<void>((resolve) => ends.push(resolve));
      return copy(paths, shown);
    });
    return async (n: number) => {
      await act(async () => ends[n]!());
      await settle();
    };
  };
  const cannot = "Cannot accept the changes";

  beforeEach(() => setChangesOptions({ groupByCommit: false }));
  // Saving would write over newer files, or ask where to put an untitled one.
  afterEach(() => expect(mocks.saveAll).not.toHaveBeenCalled());

  it("asks, copies that file alone, folds it, checks it off and goes to the next", async () => {
    await open(worktree);
    expect(heads()).toEqual([waits, waits, waits]);
    await press("a.ts");
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(Object.fromEntries(mocks.checkout)).toEqual({ "a.ts": "a.ts by the agent", "b.ts": "base", "c.ts": "base" });
    expect(all()).toEqual([true, false, false]);
    expect(screen.getByRole("img", { name: "Accepted" })).toBeVisible();
    await waitFor(() => expect(button("b.ts", "Accept…")).toHaveFocus());
    expect(mocks.reveal).toHaveBeenLastCalledWith(at("b.ts"));
    // The list shows it: no message for each of them.
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(button("b.ts", "Accept…")!, { key: "Enter", repeat: true })).toBe(false);
  });

  it("copies nothing when cancelled, folded, or not the text the diff showed at the click", async () => {
    await open(worktree);
    mocks.confirm.mockResolvedValueOnce(false);
    await press("a.ts");
    mocks.shown.set(at("a.ts"), undefined);
    await press("a.ts");
    expect(mocks.reveal).toHaveBeenLastCalledWith(at("a.ts"));
    expect(mocks.confirm).toHaveBeenCalledOnce();
    mocks.shown.clear();
    // It is written while the question is open, and the diff has caught up by the answer.
    mocks.confirm.mockImplementationOnce(async () => {
      write("a.ts", "newer");
      return true;
    });
    await press("a.ts");
    expect(notices()).toEqual([[cannot, "a.ts: no longer the same"]]);
    expect(mocks.checkout.get("a.ts")).toBe("base");
    expect(all()).toEqual([false, false, false]);
    // Its buttons were away meanwhile.
    expect(button("a.ts", "Accept…")).toHaveFocus();
    await press("a.ts");
    expect(all()).toEqual([true, false, false]);
  });

  it.each([
    ["is older than the list", "older"],
    ["couldn't be read", null],
  ])("copies nothing of a text while its diff %s", async (_, shown) => {
    await open(worktree);
    mocks.shown.set(at("a.ts"), shown);
    await press("a.ts");
    expect(notices()).toEqual([[cannot, "a.ts: no longer the same"]]);
    expect(mocks.checkout.get("a.ts")).toBe("base");
  });

  it.each([
    ["a binary file rewritten since", waits, () => write("a.ts", "\0two, never shown")],
    ["a binary file gone since", "Rollback…", () => mocks.disk.delete(at("a.ts"))],
  ])("copies nothing of %s", async (_, after, edit) => {
    write("a.ts", "\0one");
    mocks.shown.set(at("a.ts"), null);
    await open(worktree);
    edit();
    await press("a.ts");
    expect(notices()).toEqual([[cannot, expect.stringMatching(/no longer the same|No such file/)]]);
    expect(mocks.checkout.get("a.ts")).toBe("base");
    // The list was read again.
    expect(head("a.ts")).toBe(after);
  });

  it("copies nothing of a deletion that is back", async () => {
    mocks.changes[0] = change("a.ts", "deleted");
    mocks.disk.delete(at("a.ts"));
    await open(worktree);
    write("a.ts", "never shown");
    await press("a.ts");
    expect(notices()).toEqual([[cannot, "a.ts: no longer the same"]]);
    expect(mocks.checkout.get("a.ts")).toBe("base");
    // The row that still says deleted offers nothing.
    expect(head("a.ts")).toBe("Rollback…");
  });

  it("says why a file wasn't accepted, and lets it be tried again", async () => {
    await open(worktree);
    mocks.checkout.set("a.ts", "mine");
    await press("a.ts");
    mocks.accept.mockRejectedValueOnce(new Error("the agent is working"));
    await press("a.ts");
    mocks.net = ["b.ts", "c.ts"];
    await press("a.ts");
    expect(notices()).toEqual([
      [cannot, "a.ts: has its own changes"],
      [cannot, "the agent is working"],
      [cannot, "a.ts: no longer has a change"],
    ]);
    expect(heads()).toEqual(["Rollback…", waits, waits]);
    expect(mocks.reveal).not.toHaveBeenCalled();
  });

  it.each([
    ["the agent changes it", () => write("a.ts", "again")],
    ["it is changed back in the checkout", () => mocks.checkout.set("a.ts", "base")],
  ])("asks again once %s, in every view", async (_, edit) => {
    setChangesOptions({ groupByCommit: true });
    await open(worktree);
    await press("uncommitted:a.ts");
    await press("uncommitted:b.ts");
    await turn(edit, worktree);
    expect(NAMES.map((name) => head(`uncommitted:${name}`))).toEqual([waits, "accepted", waits]);
    await lastTurn(change("a.ts"), change("b.ts"));
    expect([head("a.ts"), head("b.ts")]).toEqual([waits, "accepted"]);
  });

  it("asks again for a file deleted after it was accepted", async () => {
    await open(worktree);
    await press("a.ts");
    await turn(() => {
      mocks.disk.delete(at("a.ts"));
      mocks.changes[0] = change("a.ts", "deleted");
    }, worktree);
    expect(all()).toEqual([false, false, false]);
    await press("a.ts");
    expect(all()).toEqual([true, false, false]);
    expect(mocks.checkout.has("a.ts")).toBe(false);
  });

  const commit = { id: "1", shortId: "1", summary: "", message: "", timeMs: 1, parent: "0" };

  it("isn't on a diff that leaves out what an earlier commit or turn changed", async () => {
    setChangesOptions({ groupByCommit: true });
    mocks.earlier = ["b.ts"];
    mocks.commits = [{ ...commit, files: [change("b.ts")] }];
    await open(worktree);
    const labels = () => ["uncommitted:a.ts", "uncommitted:b.ts", "uncommitted:c.ts", "commit:1:b.ts"].map(head);
    expect(labels()).toEqual([waits, "Rollback…", waits, ""]);
    await press("uncommitted:a.ts");
    await waitFor(() =>
      expect(within(region("uncommitted:c.ts")).getByRole("button", { name: "Accept…" })).toHaveFocus(),
    );
    await lastTurn(change("a.ts"), change("b.ts"));
    expect([head("a.ts"), head("b.ts")]).toEqual(["accepted", "Rollback…"]);
    // The list of everything since the start shows all of it.
    act(() => setChangesOptions({ groupByCommit: false }));
    fireEvent.click(screen.getByRole("tab", { name: "Whole Task" }));
    await refresh();
    expect(heads()).toEqual(["accepted", waits, waits]);
  });

  it("checks off the files of commits that are in the checkout", async () => {
    setChangesOptions({ groupByCommit: true });
    mocks.earlier = ["a.ts"];
    mocks.commits = [
      { ...commit, id: "2", files: [change("a.ts"), change("d.ts")] },
      { ...commit, files: [change("d.ts", "deleted")] },
    ];
    mocks.net = ["a.ts", "b.ts", "c.ts", "d.ts"];
    write("d.ts", "d.ts by the agent");
    await open(worktree);
    const labels = () => ["uncommitted:a.ts", "commit:2:a.ts", "commit:2:d.ts", "commit:1:d.ts"].map(head);
    expect(labels()).toEqual(["Rollback…", "", "", ""]);
    await act(async () => void (await acceptTaskFile({ id: "t" }, ["a.ts"])));
    expect(labels()).toEqual(["accepted", "accepted", "", ""]);
    await act(async () => void (await acceptChanges("t", null)));
    // A commit's row that shows a file gone doesn't show the one there is.
    expect(labels()).toEqual(["accepted", "accepted", "accepted", ""]);
    for (const shut of screen.getAllByRole("treeitem", { expanded: false }))
      fireEvent.mouseDown(shut.querySelector("[data-tree-toggle]")!);
    const checked = screen.getAllByRole("treeitem").flatMap((row) => {
      const name = /[a-d]\.ts/.exec(row.textContent)?.[0];
      return name && within(row).queryByRole("img", { name: "Accepted" }) ? [name] : [];
    });
    expect(checked).toEqual(["a.ts", "b.ts", "c.ts", "a.ts", "d.ts"]);
  });

  it("copies from the chat what is there at the click", async () => {
    await open(worktree);
    act(() => setChangesOptions({ groupByCommit: true }));
    await refresh();
    // The list kept for the chat isn't read again for this view.
    await turn(() => write("a.ts", "again"), worktree);
    await act(async () => void (await acceptTaskFile({ id: "t" }, "a.ts")));
    expect(notices()).toEqual([["Changes accepted", undefined]]);
    expect(mocks.checkout.get("a.ts")).toBe("again");
    mocks.confirm.mockClear();
    mocks.reading = Promise.reject(new Error("the host is gone"));
    await act(async () => void (await acceptTaskFile({ id: "t" }, "b.ts")));
    expect(notices().slice(1)).toEqual([[cannot, "the host is gone"]]);
    expect(mocks.confirm).not.toHaveBeenCalled();
    mocks.reading = null;
  });

  it("names the old name of a rename as gone, unless it has a row of its own", async () => {
    mocks.changes = [change("a.ts"), { ...change("b.ts"), oldPath: "a.ts" }, { ...change("c.ts"), oldPath: "old.ts" }];
    await open(worktree);
    await press("c.ts");
    await acceptAll();
    const named = mocks.accept.mock.calls.map(([, shown]) => shown!.versions);
    const c = { "old.ts": "", "c.ts": version("c.ts") };
    expect(named).toEqual([c, { ...c, "a.ts": version("a.ts"), "b.ts": version("b.ts") }]);
  });

  it("isn't on commits, nor on a file that is as the task found it", async () => {
    setChangesOptions({ groupByCommit: true });
    mocks.commits = [{ ...commit, files: [change("d.ts")] }];
    mocks.net = ["a.ts", "c.ts", "d.ts"];
    await open(worktree);
    const labels = ["uncommitted:a.ts", "uncommitted:b.ts", "uncommitted:c.ts", "commit:1:d.ts"].map(head);
    expect(labels).toEqual([waits, "Rollback…", waits, ""]);
    // On to the next one there is.
    await press("uncommitted:a.ts");
    await waitFor(() =>
      expect(within(region("uncommitted:c.ts")).getByRole("button", { name: "Accept…" })).toHaveFocus(),
    );
    await press("uncommitted:c.ts");
    await waitFor(() => expect(document.activeElement).toHaveAttribute("data-combined-scroll"));
  });

  it("copies with Accept All the files it asked about, as they were then", async () => {
    await open(worktree);
    mocks.confirm.mockImplementationOnce(async () => {
      write("c.ts", "written while it asks");
      mocks.changes.push(change("d.ts"));
      write("d.ts", "new, not asked about");
      return true;
    });
    mocks.checkout.set("b.ts", "mine");
    // And one edited as soon as its copy is made.
    mocks.accept.mockImplementationOnce(async (paths, shown) => {
      const outcome = await copy(paths, shown);
      write("a.ts", "edited after its copy");
      return outcome;
    });
    await acceptAll();
    expect(mocks.accept.mock.calls[0]![0]).toEqual(NAMES);
    expect(Object.fromEntries(mocks.checkout)).toEqual({ "a.ts": "a.ts by the agent", "b.ts": "mine", "c.ts": "base" });
    expect(notices()).toEqual([
      ["Changes accepted, some files kept", "b.ts: has its own changes\nc.ts: no longer the same"],
    ]);
    expect([...all(), head("d.ts")]).toEqual([false, false, false, waits]);
  });

  it("has nothing for Accept All in a last turn that only put files back", async () => {
    await open(worktree);
    mocks.changes = [];
    await lastTurn(change("a.ts"));
    expect(head("a.ts")).toBe("Rollback…");
    await acceptAll();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(notices()).toEqual([["Nothing to apply", undefined]]);
  });

  it("names a few of many files left alone", async () => {
    mocks.changes = Array.from({ length: 1000 }, (_, i) => change(`f${i}.ts`));
    mocks.changes.forEach((c) => write(c.relPath, "x"));
    mocks.checkout = new Map(mocks.changes.map((c) => [c.relPath, "mine"]));
    setTask(worktree);
    await act(async () => void (await acceptTaskFile({ id: "t" }, null)));
    expect(notices()).toEqual([[cannot, "f0.ts, f1.ts, f2.ts, f3.ts, f4.ts … (+995): has its own changes"]]);
  });

  it("is the same answer from the chat or swapped in, and undone by Undo Accept", async () => {
    await open(worktree);
    await act(async () => void (await acceptTaskFile({ id: "t" }, "c.ts")));
    expect(all()).toEqual([false, false, true]);
    await act(async () => void (await unacceptChanges("t")));
    expect(all()).toEqual([false, false, false]);
    await act(async () => void (await swapAcceptedChanges("other", "t")));
    expect(all()).toEqual([true, true, true]);
  });

  it("shows a copy under way and offers nothing else until it ended", async () => {
    await open(worktree);
    const end = slowly();
    await press("a.ts");
    expect(heads()).toEqual(["Copying…", "(Rollback…) (Accept…)", "(Rollback…) (Accept…)"]);
    expect(screen.getByRole("button", { name: "Accept All Changes…" })).toBeDisabled();
    fireEvent.click(button("b.ts", "Accept…")!);
    expect(mocks.confirm).toHaveBeenCalledOnce();
    await end(0);
    expect(heads()).toEqual(["accepted", waits, waits]);
    await waitFor(() => expect(button("b.ts", "Accept…")).toHaveFocus());
  });

  it.each([
    [0, 1],
    [1, 0],
  ])("waits for both of two copies, whichever ends first (%i)", async (first, second) => {
    await open(worktree);
    const end = slowly();
    await press("a.ts");
    // From the chat, which has its own button.
    await act(async () => void acceptTaskFile({ id: "t" }, ["b.ts"]));
    await settle();
    await end(first);
    const running = heads().map((label) => label === "Copying…");
    expect(running).toEqual([first === 1, first === 0, false]);
    expect(head("c.ts")).toBe("(Rollback…) (Accept…)");
    await end(second);
    expect(heads()).toEqual(["accepted", "accepted", waits]);
  });

  it("gives the buttons back when only the list never comes", async () => {
    await open(worktree);
    let come!: () => void;
    vi.useFakeTimers();
    try {
      mocks.reading = new Promise((done) => (come = done));
      fireEvent.click(button("a.ts", "Accept…")!);
      await act(() => vi.advanceTimersByTimeAsync(9000));
      expect(head("a.ts")).toBe("Copying…");
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(heads()).toEqual([waits, waits, waits]);
    } finally {
      vi.useRealTimers();
      await act(async () => come());
    }
  });

  it("knows a file accepted while the tab was closed", async () => {
    const tab = await open(worktree);
    const end = slowly();
    await press("a.ts");
    tab.unmount();
    closeAnswers("t");
    await end(0);
    await open(worktree);
    await settle();
    expect(all()).toEqual([true, false, false]);
  });

  it("waits while the agent works", async () => {
    await open({ ...worktree, status: "running" });
    expect(head("a.ts")).toBe("(Rollback…) (Accept…)");
  });
});
