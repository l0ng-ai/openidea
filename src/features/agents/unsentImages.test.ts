import { afterEach, expect, it } from "vitest";
import type { AgentImage } from "@/bindings";
import { imageLabel } from "./composerImages";
import { emptyDraft } from "./composerModel";
import { deleteStashedPrompt, hasUnsentImages, stashComposerDraft, updateComposer, useAgents } from "./store";

const image: AgentImage = { inlineNumber: 1, name: null, mimeType: "image/png", data: "png" };

afterEach(() => useAgents.setState({ composers: new Map(), stashes: [], queuedEdits: new Map() }));

it("reports composer images, which storage omits, until they are removed", () => {
  expect(hasUnsentImages()).toBe(false);
  updateComposer("home", { text: "look " + imageLabel(1), images: [image] });
  expect(hasUnsentImages()).toBe(true);
  // Deleting the placeholder drops the image.
  updateComposer("home", { text: "look " });
  expect(hasUnsentImages()).toBe(false);

  updateComposer("edit:task:3", { text: imageLabel(1), images: [image] });
  expect(hasUnsentImages()).toBe(true);
  updateComposer("edit:task:3", emptyDraft());
  expect(hasUnsentImages()).toBe(false);
});

it("reports images kept in a stash or behind a queued edit", () => {
  updateComposer("home", { text: imageLabel(1), images: [image] });
  const stash = stashComposerDraft("home");
  expect(stash).not.toBeNull();
  expect(useAgents.getState().composers.get("home")?.images).toEqual([]);
  expect(hasUnsentImages()).toBe(true);
  deleteStashedPrompt(stash!.id);
  expect(hasUnsentImages()).toBe(false);

  const original = { id: "q1", prompt: { text: "queued", files: [], images: [] } };
  useAgents.setState({
    queuedEdits: new Map([["task", { original, stashed: { ...emptyDraft(), text: imageLabel(1), images: [image] } }]]),
  });
  expect(hasUnsentImages()).toBe(true);

  // Cancelling the edit re-queues the original message with its images.
  useAgents.setState({
    queuedEdits: new Map([
      ["task", { original: { ...original, prompt: { ...original.prompt, images: [image] } }, stashed: null }],
    ]),
  });
  expect(hasUnsentImages()).toBe(true);
});
