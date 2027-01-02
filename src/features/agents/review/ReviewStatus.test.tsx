import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { registerAction } from "@/platform/actions";
import { ReviewStatus } from "./ReviewStatus";
import { receiveReview, resetReview } from "./store";

const file = (path: string, hunks = 1) => ({
  path,
  revision: 1,
  hunks,
  newFile: false,
  pending: false,
  unconfirmed: false,
});

afterEach(() => {
  cleanup();
  resetReview();
});

it("counts the files that have changes to show and goes away with the last", () => {
  render(<ReviewStatus />);
  expect(screen.queryByRole("button")).toBeNull();
  act(() => receiveReview([file("/p/a.ts", 3), file("/p/b.ts"), file("/p/c.ts"), file("/p/none.ts", 0)]));
  expect(screen.getByRole("button").textContent).toBe("3 files to review");
  act(() => receiveReview([file("/p/a.ts", 3)]));
  expect(screen.getByRole("button").textContent).toBe("1 file to review");
  act(() => receiveReview([file("/p/none.ts", 0)]));
  expect(screen.queryByRole("button")).toBeNull();
});

it("runs Next Agent Change", () => {
  const run = vi.fn();
  const unregister = registerAction({ id: "agents.review.nextChange", title: "Next Agent Change", run });
  receiveReview([file("/p/a.ts")]);
  render(<ReviewStatus />);
  fireEvent.click(screen.getByRole("button"));
  expect(run).toHaveBeenCalledOnce();
  unregister();
});
