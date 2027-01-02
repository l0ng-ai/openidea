import { beforeEach, expect, it, vi } from "vitest";
import type { AgentQueued } from "@/bindings";
import { emptyDraft } from "./composerModel";
import {
  cancelQueuedEdit,
  flushComposerDrafts,
  loadSavedComposerDrafts,
  loadSavedStashes,
  saveQueuedEditDrafts,
  updateComposer,
  useAgents,
} from "./store";

const ID = "queued-edit-recovery-test";

const original: AgentQueued = { id: "queued", prompt: { text: "Verify refunds", files: [], images: [] } };

const editWithDraft = () => {
  const stashed = { ...emptyDraft(), text: "Update our release checklist" };
  useAgents.setState({ queuedEdits: new Map([[ID, { original, stashed }]]) });
  return stashed;
};

const reload = () => {
  useAgents.setState({
    queuedEdits: new Map(),
    composers: loadSavedComposerDrafts(),
    stashes: loadSavedStashes(),
  });
};

beforeEach(() => {
  localStorage.clear();
  useAgents.setState({
    tasks: new Map(),
    composers: new Map(),
    queuedEdits: new Map(),
    stashes: [],
  });
});

it("moves the preserved draft into Stashed Prompts when a reload interrupts a queued edit", () => {
  editWithDraft();
  updateComposer(ID, { text: "Verify refunds and rounding" });
  flushComposerDrafts();
  reload();
  expect(useAgents.getState().composers.get(ID)?.text).toBe("Verify refunds and rounding");
  expect(useAgents.getState().queuedEdits.has(ID)).toBe(false);
  expect(useAgents.getState().stashes.map((s) => s.text)).toEqual(["Update our release checklist"]);
});

it("recovers each preserved draft once and never duplicates it across loads", () => {
  editWithDraft();
  reload();
  const ids = useAgents.getState().stashes.map((s) => s.id);
  expect(ids).toHaveLength(1);
  reload();
  expect(useAgents.getState().stashes.map((s) => s.id)).toEqual(ids);
});

it("keeps the draft recovered from an earlier edit of the same task", () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
  try {
    editWithDraft();
    reload();
    vi.setSystemTime(2_000);
    useAgents.setState({
      queuedEdits: new Map([[ID, { original, stashed: { ...emptyDraft(), text: "Update the changelog" } }]]),
    });
    reload();
  } finally {
    vi.useRealTimers();
  }
  expect(useAgents.getState().stashes.map((s) => s.text)).toEqual([
    "Update the changelog",
    "Update our release checklist",
  ]);
});

it("recovers the preserved drafts of every task with an interrupted edit", () => {
  const other: AgentQueued = { id: "other", prompt: { text: "Deploy the staging label", files: [], images: [] } };
  useAgents.setState({
    queuedEdits: new Map([
      [ID, { original, stashed: { ...emptyDraft(), text: "Update our release checklist" } }],
      ["B", { original: other, stashed: { ...emptyDraft(), text: "Watch the deploy logs" } }],
    ]),
  });
  reload();
  expect(useAgents.getState().stashes.map((s) => s.text)).toEqual([
    "Update our release checklist",
    "Watch the deploy logs",
  ]);
});

it("keeps nothing to recover when the interrupted edit had no draft behind it", () => {
  useAgents.setState({ queuedEdits: new Map([[ID, { original, stashed: null }]]) });
  reload();
  expect(useAgents.getState().stashes).toEqual([]);
});

it("leaves nothing to recover once the queued edit ended before the reload", async () => {
  editWithDraft();
  await cancelQueuedEdit(ID);
  expect(useAgents.getState().composers.get(ID)?.text).toBe("Update our release checklist");
  reload();
  expect(useAgents.getState().stashes).toEqual([]);
});

it("keeps preserved drafts from another window and recovers all of them on reload", () => {
  saveQueuedEditDrafts(new Map([["other-task", { ...emptyDraft(), text: "Keep the other tab's draft" }]]));
  editWithDraft();
  reload();
  expect(useAgents.getState().stashes.map((s) => s.text)).toEqual([
    "Keep the other tab's draft",
    "Update our release checklist",
  ]);
});

it("retries recovering a preserved draft if saving to Stashed Prompts fails once", () => {
  editWithDraft();
  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new Error("Storage unavailable");
  });
  try {
    expect(loadSavedStashes().map((s) => s.text)).toEqual(["Update our release checklist"]);
  } finally {
    setItem.mockRestore();
  }
  expect(loadSavedStashes().map((s) => s.text)).toEqual(["Update our release checklist"]);
});
