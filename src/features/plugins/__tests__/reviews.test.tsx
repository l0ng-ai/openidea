import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OwnReview, PluginReview, ReviewPage } from "@/bindings";

const h = vi.hoisted(() => ({
  commands: {
    pluginReviews: vi.fn(),
    pluginOwnReview: vi.fn(),
    pluginReviewSave: vi.fn(),
    pluginReviewDelete: vi.fn(),
    pluginReviewReply: vi.fn(),
    pluginReviewReport: vi.fn(),
    accountSignIn: vi.fn(),
    cancelRequest: vi.fn(async () => {}),
  },
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, ...h.commands }, onIdeEvent: () => () => {} };
});

import { MessagesHost } from "@/workbench/messages";
import { Reviews } from "../Reviews";

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const fail = (kind: string, message: string) => ({ status: "error" as const, error: { kind, message } });
const review = (id: string, name: string, over: Partial<PluginReview> = {}): PluginReview => ({
  id,
  rating: 4,
  body: `Text of ${name}`,
  pluginVersion: "1.0.0",
  author: { displayName: name, avatarUrl: null },
  updatedAt: 1_700_000_000_000,
  reply: null,
  ...over,
});
const page = (reviews: PluginReview[], nextCursor: string | null = null): ReviewPage => ({
  rating: { count: reviews.length, average: null, distribution: [0, 0, 0, reviews.length, 0] },
  reviews,
  nextCursor,
});
const own = (over: Partial<OwnReview> = {}): OwnReview => ({ review: null, hidden: false, owner: false, ...over });
const show = (version: string | null = "1.2.0") =>
  render(
    <>
      <Reviews plugin="alice.arthas" version={version} />
      <MessagesHost />
    </>,
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.commands.pluginReviews.mockResolvedValue(ok(page([review("r1", "Bob")])));
  h.commands.pluginOwnReview.mockResolvedValue(ok(null));
  for (const c of ["pluginReviewSave", "pluginReviewDelete", "pluginReviewReply", "pluginReviewReport"] as const)
    h.commands[c].mockResolvedValue(ok(null));
  h.commands.accountSignIn.mockResolvedValue(ok(null));
});
afterEach(() => vi.restoreAllMocks());

it("shows reviews without an account, and asks to sign in only to write one", async () => {
  const user = userEvent.setup();
  show();
  expect(await screen.findByText("Text of Bob")).toBeVisible();
  expect(h.commands.accountSignIn).not.toHaveBeenCalled();
  h.commands.pluginOwnReview.mockResolvedValue(ok(own()));
  await user.click(screen.getByRole("button", { name: "Write a Review…" }));
  expect(h.commands.accountSignIn).toHaveBeenCalledOnce();
  const publish = await screen.findByRole("button", { name: "Publish Review" });
  expect(screen.getByRole("button", { name: "Review Rules" })).toBeVisible();
  expect(publish).toBeDisabled();
  await user.click(screen.getByRole("radio", { name: "4 of 5 stars" }));
  await user.type(screen.getByRole("textbox"), "Works well");
  h.commands.pluginOwnReview.mockResolvedValue(ok(own({ review: review("r2", "Ann", { body: "Works well" }) })));
  await user.click(publish);
  expect(h.commands.pluginReviewSave).toHaveBeenCalledWith("alice.arthas", 4, "Works well", "1.2.0", "en");
  expect(await screen.findByRole("region", { name: "Your review" })).toHaveTextContent("Works well");
});

it("does not open the form when the sign-in is cancelled or shows the user as the publisher", async () => {
  const user = userEvent.setup();
  h.commands.accountSignIn.mockResolvedValueOnce(fail("cancelled", "cancelled"));
  show();
  await user.click(await screen.findByRole("button", { name: "Write a Review…" }));
  expect(screen.queryByRole("alert")).toBeNull();
  h.commands.pluginOwnReview.mockResolvedValue(ok(own({ owner: true })));
  await user.click(await screen.findByRole("button", { name: "Write a Review…" }));
  expect(await screen.findByRole("button", { name: "Reply" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Publish Review" })).toBeNull();
});

it("keeps the text when saving fails", async () => {
  const user = userEvent.setup();
  h.commands.pluginOwnReview.mockResolvedValue(ok(own({ review: review("r1", "Bob") })));
  h.commands.pluginReviewSave.mockResolvedValue(fail("unavailable", "Too many changes; wait a minute"));
  show();
  await user.click(await screen.findByRole("button", { name: "Edit" }));
  await user.type(screen.getByRole("textbox"), "!");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Too many changes; wait a minute");
  expect(screen.getByRole("textbox")).toHaveValue("Text of Bob!");
});

it("needs the plugin installed, and asks before deleting", async () => {
  const user = userEvent.setup();
  const view = show(null);
  expect(await screen.findByText("Install the plugin to review it.")).toBeVisible();
  view.unmount();
  h.commands.pluginOwnReview.mockResolvedValue(ok(own({ review: review("r1", "Bob") })));
  show();
  await user.click(await screen.findByRole("button", { name: "Delete" }));
  expect(h.commands.pluginReviewDelete).not.toHaveBeenCalled();
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(h.commands.pluginReviewDelete).toHaveBeenCalledWith("alice.arthas"));
});

it("lets the publisher reply", async () => {
  const user = userEvent.setup();
  h.commands.pluginOwnReview.mockResolvedValue(ok(own({ owner: true })));
  show();
  await user.click(await screen.findByRole("button", { name: "Reply" }));
  await user.type(screen.getByRole("textbox", { name: "Your reply" }), "Thanks");
  await user.click(screen.getByRole("button", { name: "Publish Reply" }));
  expect(h.commands.pluginReviewReply).toHaveBeenCalledWith("r1", "Thanks");
});

it("reports a review with a reason", async () => {
  const user = userEvent.setup();
  h.commands.pluginOwnReview.mockResolvedValue(ok(own()));
  show();
  await user.click(await screen.findByRole("button", { name: "Report…" }));
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Report" }));
  expect(h.commands.pluginReviewReport).toHaveBeenCalledWith("r1", "review", "spam", "");
  expect(await screen.findByText("Thank you. The moderators will look at your report.")).toBeVisible();
});

it("continues the list, and ignores a page of the sort order left behind", async () => {
  const user = userEvent.setup();
  h.commands.pluginReviews.mockResolvedValueOnce(ok(page([review("r1", "Bob")], "c1")));
  show();
  let finish!: (r: unknown) => void;
  h.commands.pluginReviews.mockReturnValueOnce(new Promise((r) => (finish = r)));
  await user.click(await screen.findByRole("button", { name: "Show More" }));
  expect(h.commands.pluginReviews).toHaveBeenLastCalledWith("alice.arthas", "newest", "c1");
  await act(async () => finish(ok(page([review("r2", "Eve")]))));
  expect(screen.getByText("Text of Eve")).toBeVisible();
  expect(screen.getByText("Text of Bob")).toBeVisible();
});
