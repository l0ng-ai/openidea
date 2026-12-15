import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { fieldValue, setFieldText } from "@/test/editorField";
import { CommentEditor } from "./CommentEditor";
import { ReviewThread } from "./ReviewThread";

afterEach(cleanup);

it("folds long discussions and exposes only actions supplied by the provider", () => {
  render(
    <ReviewThread
      id="discussion"
      comments={["first", "second", "third", "last"].map((id) => ({ id }))}
      renderComment={(comment) => comment.id}
      renderReply={(cancel) => <button onClick={cancel}>Cancel</button>}
    />,
  );
  expect(screen.getByText("first")).toBeVisible();
  expect(screen.getByText("last")).toBeVisible();
  expect(screen.queryByText("second")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /2 more replies/ }));
  expect(screen.getByText("second")).toBeVisible();
  expect(screen.getByText("third")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Reply" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("button", { name: "Reply" })).toBeVisible();
});

it("keeps a failed draft, retries it and clears only after success without a mention provider", async () => {
  const send = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(undefined);
  render(
    <CommentEditor path="openidea://test-comment" submitLabel="Reply" submitHint="" onSubmit={send} clearOnSubmit />,
  );
  const field = screen.getByRole("textbox");
  setFieldText(field, "hello @user");
  expect(screen.queryByRole("listbox")).toBeNull();
  const submit = screen.getByRole("button", { name: "Reply" });
  fireEvent.click(submit);
  expect(await screen.findByText("offline")).toBeVisible();
  expect(fieldValue(field)).toBe("hello @user");
  fireEvent.click(submit);
  await waitFor(() => expect(fieldValue(field)).toBe(""));
  expect(send.mock.calls).toEqual([["hello @user"], ["hello @user"]]);
  expect(screen.queryByText("offline")).toBeNull();
});

it("completes a provider mention before handling editor shortcuts", async () => {
  const send = vi.fn();
  const cancel = vi.fn();
  render(
    <CommentEditor
      path="openidea://test-comment"
      submitLabel="Reply"
      submitHint=""
      onSubmit={send}
      onCancel={cancel}
      mentions={(query) => (query === "al" ? [{ key: "a", login: "alice", name: "Alice" }] : [])}
    />,
  );
  const field = screen.getByRole("textbox");
  setFieldText(field, "hi @al");
  expect(await screen.findByRole("option")).toHaveTextContent("alice");
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(fieldValue(field)).toBe("hi @alice "));
  expect(send).not.toHaveBeenCalled();
  setFieldText(field, "another @al");
  await screen.findByRole("option");
  fireEvent.keyDown(field, { key: "Escape" });
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(cancel).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Escape" });
  expect(cancel).toHaveBeenCalledOnce();
});
