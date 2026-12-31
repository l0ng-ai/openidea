/** Rollback… and Keep in the file headers of a local task's Changes tab (#11595). */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentChange, AgentReviewFile, AgentReviewKeep, AgentTask } from "@/bindings";
import type { CombinedDiffHandle, CombinedDiffItem } from "@/features/vcs/CombinedDiff";
import { useProject } from "@/platform/project";
import { provideEditorService } from "@/workbench/contributions";

const mocks = vi.hoisted(() => ({
  changes: [] as AgentChange[],
  turn: null as AgentChange[] | null,
  recorded: [] as object[],
  /** Path → text and stamp; a missing file has no entry. */
  disk: new Map<string, { text: string; time: number }>(),
  /** What the diffs show, when it isn't what is on disk. */
  shown: new Map<string, string | null | undefined>(),
  stamps: true,
  reveal: vi.fn<(key: string) => void>(),
  confirm: vi.fn(async () => true),
  rollback: vi.fn<(paths: string[]) => void>(),
  keep: vi.fn<(targets: AgentReviewKeep[]) => string[]>(),
  hunks: vi.fn<(path: string) => object>(),
  notify: vi.fn<(notice: { title: string }) => void>(),
}));

vi.mock("@/features/vcs/CombinedDiff", async () => {
  const React = await import("react");
  return {
    CombinedDiffView: (props: {
      items: CombinedDiffItem[];
      files?: { content: React.ReactNode };
      toolbarStart?: React.ReactNode;
      fileActions?: (key: string) => React.ReactNode;
      folded: ReadonlySet<string>;
      handle?: React.Ref<CombinedDiffHandle>;
    }) => {
      React.useImperativeHandle(props.handle, () => ({
        reveal: mocks.reveal,
        shownText: (key) => (mocks.shown.has(key) ? mocks.shown.get(key) : (mocks.disk.get(key)?.text ?? "")),
      }));
      return (
        <div data-combined-scroll tabIndex={-1}>
          {props.toolbarStart}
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
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok", data });
  return {
    ...real,
    call: async (answer: Promise<{ data: unknown }>) => (await answer).data,
    onIdeEvent: () => () => {},
    commands: {
      ...real.commands,
      agentChanges: (_: string, view: string | null) =>
        ok([...(view === "lastTurn" ? (mocks.turn ?? mocks.changes) : mocks.changes)]),
      agentGroupedChanges: () => ok({ uncommitted: [...mocks.changes], commits: [] }),
      agentRecordedChanges: () => ok(mocks.recorded),
      agentBaseText: () => ok(""),
      vcsBranchInfo: () => ok({ head: "main" }),
      agentRollbackChanges: (_: string, paths: string[]) => {
        mocks.rollback(paths);
        return ok(null);
      },
      agentReviewKeep: async (targets: AgentReviewKeep[]) => ok(mocks.keep(targets)),
      agentReviewHunks: async (path: string) => ok(mocks.hunks(path)),
      fsProbe: (path: string) => {
        const text = mocks.disk.get(path)?.text ?? "";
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
import { refreshChanges, useAgents } from "../store";
import { ChangesTab } from "./ChangesTab";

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
const turn = async (edit: () => void) => {
  setTask({ status: "running" });
  edit();
  await refresh();
  setTask({ status: "ready" });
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
  mocks.turn = null;
  mocks.recorded = [];
  mocks.shown.clear();
  mocks.disk.clear();
  mocks.changes = NAMES.map((name) => change(name));
  NAMES.forEach((name) => write(name, `${name} by the agent`));
  provideEditorService({ openFile: vi.fn(), openInput: vi.fn(), closeInput: vi.fn() } as never);
  useProject.setState({ project: { name: "repo", root: "/repo", trusted: true, isGit: true } as never });
  setChangesOptions({ scope: "task", groupByCommit: true });
  resetReview();
  reviewEdits(false);
  useAgents.setState({ loaded: true, changes: new Map(), turnChanges: new Map(), entries: new Map() });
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

  it("is there for local tasks only", async () => {
    await open({ isolation: "worktree", branch: "agent/x", cwd: "/repo/.wt" });
    expect(screen.queryByRole("button", { name: "Keep" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Rollback…" })).toBeNull();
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
