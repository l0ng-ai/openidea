import { beforeEach, expect, it } from "vitest";
import type { AgentQueued } from "@/bindings";
import { emptyDraft } from "./composerModel";
import {
  cancelQueuedEdit,
  flushComposerDrafts,
  loadSavedComposerDrafts,
  loadSavedStashes,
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
