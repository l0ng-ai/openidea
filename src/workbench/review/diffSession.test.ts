import { afterEach, expect, it, vi } from "vitest";
import type { DiffReview, DiffReviewAction } from "@/bindings";
import { clearDiffReviews, closeDiffReview, diffReviewSession, registerDiffReview } from "./diffSession";

const initial: DiffReview = { canComment: true, threads: [] };
const action: DiffReviewAction = { kind: "comment", side: "left", start: 0, end: 0, body: "Hi" };
afterEach(clearDiffReviews);

it("shares updates across tabs and releases the session exactly once", async () => {
  const close = vi.fn(async () => {});
  const updated = { canComment: false, threads: [] };
  const context = registerDiffReview("first", initial, async () => updated, close);
  const first = diffReviewSession(context)!;
  const second = diffReviewSession({ ...context })!;
  const refresh = vi.fn();
  second.subscribe(refresh);
  await first.submit(action);
  expect(second.current()).toBe(updated);
  expect(refresh).toHaveBeenCalledOnce();
  closeDiffReview(context);
  closeDiffReview(context);
  expect(close).toHaveBeenCalledOnce();
  expect(diffReviewSession(context)).toBeUndefined();
});

it("drops late replies and never routes old actions to the next project", async () => {
  const close = vi.fn(async () => {});
  const send = vi.fn(async () => ({ canComment: false, threads: [] }));
  const context = registerDiffReview("old", initial, send, close);
  const old = diffReviewSession(context)!;
  const refresh = vi.fn();
  old.subscribe(refresh);
  const response = old.submit(action);
  clearDiffReviews();
  closeDiffReview(context);
  await expect(response).rejects.toThrow("The open project has changed");
  await expect(old.submit(action)).rejects.toThrow("The open project has changed");
  expect(send).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(old.current()).toBe(initial);
});

it("registering an open session again shows the new snapshot and keeps its drafts and listeners", () => {
  const close = vi.fn(async () => {});
  const context = registerDiffReview("reopened", initial, async () => initial, close);
  const open = diffReviewSession(context)!;
  open.addDraft("left", { start: 0, end: 0 });
  open.reply("one").setState({ text: "Unsent reply" });
  const refresh = vi.fn();
  open.subscribe(refresh);
  const thread = {
    id: "one",
    side: "left" as const,
    start: 0,
    end: 0,
    resolved: false,
    canReply: true,
    canResolve: true,
    comments: [{ author: "Ann Example", body: "Why?", date: "Today" }],
  };
  const next = { canComment: true, threads: [thread] };
  expect(registerDiffReview("reopened", next, async () => next, close)).toEqual(context);
  expect(diffReviewSession(context)).toBe(open);
  expect(open.current()).toBe(next);
  expect(refresh).toHaveBeenCalledOnce();
  expect(open.drafts.size).toBe(1);
  expect(open.hasReply("one")).toBe(true);
  expect(close).not.toHaveBeenCalled();
});
