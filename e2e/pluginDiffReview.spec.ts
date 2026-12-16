import type { DiffReview, DiffReviewAction } from "../src/bindings";
import { expect, test } from "./fixtures";

test("a plugin diff keeps failed comments and accepts replies and resolution on its own threads", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const backend = "/src/features/plugins/backend.ts";
    const runtime = "/src/features/plugins/runtimeUi.tsx";
    const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ backend);
    const { handleRuntimeEvent } = await import(/* @vite-ignore */ runtime);
    const review: DiffReview = { canComment: true, threads: [] };
    let first = true;
    setPluginsBackend({
      ...createMemoryPluginsBackend(),
      diffReviewAction: async (session: string, action: DiffReviewAction) => {
        if (session !== "sample") throw new Error("Wrong session");
        const comment = (body: string) => ({ author: "Reviewer", body, date: "Today" });
        if (action.kind === "comment") {
          const multiline = action.body === "Check both lines";
          if (
            action.side !== (multiline ? "left" : "right") ||
            action.start !== (multiline ? 0 : 1) ||
            action.end !== 1
          ) {
            throw new Error("Wrong location");
          }
          if (first) {
            first = false;
            throw new Error("Try again");
          }
          review.threads.push({
            id: multiline ? "draft:1" : "one",
            side: action.side,
            start: action.start,
            end: action.end,
            canReply: !multiline,
            canResolve: !multiline,
            resolved: false,
            comments: [comment(action.body)],
          });
          if (multiline) review.canComment = false;
        } else {
          const thread = review.threads.find((t) => t.id === action.thread);
          if (!thread) throw new Error("Unknown thread");
          if (action.kind === "reply") thread.comments.push(comment(action.body));
          else {
            thread.resolved = action.resolved;
            thread.canReply = !action.resolved;
          }
        }
        return structuredClone(review);
      },
    });
    handleRuntimeEvent({
      type: "openReviewDiff",
      pluginId: "test.review",
      session: "sample",
      path: "src/answer.ts",
      diff: {
        left: "// answer\nconst n = 1;",
        right: "// answer\nconst n = 2;",
        title: null,
        leftLabel: null,
        rightLabel: null,
      },
      review: structuredClone(review),
    });
  });
  const pane = page.locator(".cm-editor.cm-merge-b");
  await pane.locator(".cm-line").filter({ hasText: "const n = 2;" }).hover();
  await pane.locator('.cm-reviewControls[data-line="1"] .cm-reviewControl-add').click();
  const field = pane.getByRole("textbox", { name: "Add Review Comment" });
  await expect(field).toBeFocused();
  await field.pressSequentially("Why two?");
  const send = pane.getByRole("button", { name: "Add Review Comment", exact: true });
  await send.click();
  await expect(pane.getByText("Try again")).toBeVisible();
  await expect(field).toHaveText("Why two?");
  await send.click();
  const thread = pane.locator('[data-thread-inlay="one"]');
  await expect(thread.getByText("Why two?")).toBeVisible();
  await expect(field).toHaveCount(0);
  await pane.locator(".cm-reviewControl-toggle").click();
  await expect(thread).toHaveCount(0);
  await page.getByRole("button", { name: "Next Comment" }).click();
  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  await thread.getByRole("textbox", { name: "Reply" }).pressSequentially("Double count");
  await pane.locator(".cm-reviewControl-toggle").click();
  await expect(thread).toHaveCount(0);
  await page.getByRole("button", { name: "Next Comment" }).click();
  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(thread.getByRole("textbox", { name: "Reply" })).toHaveText("Double count");
  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(thread.getByText("Double count")).toBeVisible();
  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  await thread.getByRole("textbox", { name: "Reply" }).pressSequentially("Keep until unlocked");
  await pane.locator(".cm-reviewControl-toggle").click();
  await expect(thread).toHaveCount(0);
  await pane.locator(".cm-reviewControl-toggle").click();
  await thread.getByRole("button", { name: "Resolve", exact: true }).click();
  await expect(thread.getByText("Resolved", { exact: true })).toBeVisible();
  await thread.getByRole("button", { name: "Unresolve", exact: true }).click();
  await expect(thread.getByRole("button", { name: "Resolve", exact: true })).toBeVisible();
  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(thread.getByRole("textbox", { name: "Reply" })).toHaveText("Keep until unlocked");
  await page.setViewportSize({ width: 990, height: 740 });
  await page.evaluate(async () => {
    const theme = "/src/workbench/theme.ts";
    (await import(/* @vite-ignore */ theme)).previewTheme("dark");
  });
  await pane.locator(".cm-line").filter({ hasText: "// answer" }).hover();
  await pane.locator('.cm-reviewControls[data-line="0"] .cm-reviewControl-add').click();
  await field.pressSequentially("Unsent draft");
  const left = page.locator(".cm-editor.cm-merge-a");
  const line = left.locator(".cm-line").filter({ hasText: "const n = 1;" });
  await line.click();
  await page.keyboard.press("Meta+a");
  await line.click({ button: "right" });
  const multiline = page.getByRole("menuitem", { name: "Add Multiline Review Comment" });
  await expect(multiline).toBeEnabled();
  await multiline.click();
  await left.getByRole("textbox", { name: "Add Review Comment" }).pressSequentially("Check both lines");
  await left.getByRole("button", { name: "Add Review Comment", exact: true }).click();
  const readOnly = left.locator('[data-thread-inlay="draft:1"]');
  await expect(readOnly.getByText("Check both lines")).toBeVisible();
  await expect(readOnly.getByRole("button")).toHaveCount(0);
  await expect(field).toHaveText("Unsent draft");
  await expect(send).toBeDisabled();
  await line.hover();
  await expect(left.locator(".cm-reviewControl-add")).toHaveCount(0);
  await left.locator(".cm-reviewControl-toggle").click();
  await expect(readOnly).toHaveCount(0);
  await page.getByRole("button", { name: "Previous Comment" }).click();
  await expect(readOnly).toBeVisible();
});

test("a deleted file keeps its original side and line in the single-pane viewer", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backend = "/src/features/plugins/backend.ts";
    const runtime = "/src/features/plugins/runtimeUi.tsx";
    const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ backend);
    const { handleRuntimeEvent } = await import(/* @vite-ignore */ runtime);
    const review: DiffReview = {
      canComment: true,
      threads: [
        {
          id: "existing",
          side: "left",
          start: 1,
          end: 1,
          resolved: false,
          canReply: false,
          canResolve: false,
          comments: [{ author: "Reviewer", body: "Keep this line?", date: "Today" }],
        },
      ],
    };
    setPluginsBackend({
      ...createMemoryPluginsBackend(),
      diffReviewAction: async (session: string, action: DiffReviewAction) => {
        if (
          session !== "deletion" ||
          action.kind !== "comment" ||
          action.side !== "left" ||
          action.start !== 2 ||
          action.end !== 2
        ) {
          throw new Error("Wrong deletion coordinates");
        }
        return {
          canComment: false,
          threads: [
            ...review.threads,
            {
              ...review.threads[0]!,
              id: "new",
              start: action.start,
              end: action.end,
              comments: [{ author: "Me", body: action.body, date: "Today" }],
            },
          ],
        };
      },
    });
    handleRuntimeEvent({
      type: "openReviewDiff",
      pluginId: "test.review",
      session: "deletion",
      path: "src/deleted.ts",
      diff: {
        left: "// old\nconst keep = 1;\nconst obsolete = 2;",
        right: null,
        title: null,
        leftLabel: null,
        rightLabel: null,
      },
      review,
    });
  });
  await expect(page.getByText("Keep this line?", { exact: true })).toBeVisible();
  await expect(page.locator('.cm-reviewControls[data-line="1"] .cm-reviewControl-toggle')).toBeVisible();
  await page.locator(".cm-line").filter({ hasText: "const obsolete = 2;" }).hover();
  await page.locator('.cm-reviewControls[data-line="2"] .cm-reviewControl-add').click();
  await page.getByRole("textbox", { name: "Add Review Comment" }).pressSequentially("Safe to remove");
  await page.getByRole("button", { name: "Add Review Comment", exact: true }).click();
  await expect(page.locator('[data-thread-inlay="new"]')).toContainText("Safe to remove");
  await expect(page.locator('.cm-reviewControls[data-line="2"] .cm-reviewControl-toggle')).toBeVisible();
});

test("a window-bound review keeps the pending draft across layout changes and guards the last close", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const backend = "/src/features/plugins/backend.ts";
    const runtime = "/src/features/plugins/runtimeUi.tsx";
    const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ backend);
    const { handleRuntimeEvent } = await import(/* @vite-ignore */ runtime);
    const review: DiffReview = { canComment: true, threads: [] };
    setPluginsBackend({
      ...createMemoryPluginsBackend(),
      diffReviewAction: async (_session: string, action: DiffReviewAction) => {
        if (action.kind !== "comment" || action.body !== "Pending") throw new Error("Unexpected submission");
        await new Promise<void>((resolve) =>
          window.addEventListener("finish-request", () => resolve(), { once: true }),
        );
        throw new Error("Submission rejected");
      },
    });
    handleRuntimeEvent({
      type: "openReviewDiff",
      pluginId: "test.review",
      session: "standalone",
      path: "out/Test.class",
      diff: { left: "old text", right: "new text", title: null, leftLabel: null, rightLabel: null },
      review,
    });
  });
  const action = async (id: string) =>
    page.evaluate(async (id) => {
      const path = "/src/platform/actions.ts";
      await (await import(/* @vite-ignore */ path)).executeActionOrThrow(id);
    }, id);
  const pane = page.locator(".cm-editor.cm-merge-b");
  await pane.locator(".cm-line").filter({ hasText: "new text" }).hover();
  await expect(page.getByRole("button", { name: "Show Diff in New Window" })).toHaveCount(0);
  await pane.locator('.cm-reviewControls[data-line="0"] .cm-reviewControl-add').click();
  const field = page.getByRole("textbox", { name: "Add Review Comment" });
  await field.pressSequentially("Pending");
  const send = page.getByRole("button", { name: "Add Review Comment", exact: true });
  await send.click();
  await page.getByRole("button", { name: "Unified Viewer", exact: true }).click();
  await expect(page.getByRole("button", { name: "Unified Viewer", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.locator(".cm-editor.cm-merge-a")).toHaveCount(0);
  await expect(field).toHaveText("Pending");
  await expect(send).toBeDisabled();
  await expect(field).toHaveAttribute("contenteditable", "false");
  await page.evaluate(() => window.dispatchEvent(new Event("finish-request")));
  await expect(page.getByText("Submission rejected")).toBeVisible();
  await expect(send).toBeEnabled();
  await action("editor.splitRight");
  await expect(field).toHaveCount(2);
  await action("editor.closeTab");
  await expect(field).toHaveCount(1);
  const close = action("editor.closeTab");
  await page.getByRole("button", { name: "No", exact: true }).click();
  await close;
  await expect(field).toHaveText("Pending");
  const discard = action("editor.closeTab");
  await page.getByRole("button", { name: "Yes", exact: true }).click();
  await discard;
  await expect(field).toHaveCount(0);
  expect(
    await page.evaluate(async () => {
      const path = "/src/workbench/review/diffSession.ts";
      const { diffReviewSession } = await import(/* @vite-ignore */ path);
      return !!diffReviewSession({ kind: "review.diff", session: "standalone" });
    }),
  ).toBe(false);
});
