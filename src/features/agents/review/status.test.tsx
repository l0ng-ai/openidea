import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentReviewFile } from "@/bindings";
import { useProject } from "@/platform/project";
import { registerStatusItem } from "@/workbench/contributions";
import { StatusBar } from "@/workbench/StatusBar";
import { reviewStatusItem } from "./panel";
import { receiveReview, resetReview } from "./store";

const nav = vi.hoisted(() => ({ goToChange: vi.fn() }));
vi.mock("./navigation", async (original) => ({
  ...(await original<typeof import("./navigation")>()),
  goToChange: (...args: unknown[]) => nav.goToChange(...args),
}));

const file = (path: string): AgentReviewFile => ({
  path,
  revision: 1,
  hunks: 1,
  newFile: false,
  pending: false,
  unconfirmed: false,
});

let dispose: (() => void) | undefined;

beforeEach(() => {
  dispose = registerStatusItem(reviewStatusItem);
  nav.goToChange.mockReset();
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  resetReview();
  useProject.setState({ settings: null });
});

describe("review status bar widget", () => {
  it("shows the waiting file count and opens the next change when clicked", async () => {
    act(() => receiveReview([file("/p/a.ts"), file("/p/b.ts")]));
    render(<StatusBar />);

    const button = screen.getByRole("button", { name: "2 files to review" });
    fireEvent.click(button);
    expect(nav.goToChange).toHaveBeenCalledWith(1);

    act(() => receiveReview([file("/p/a.ts")]));
    expect(screen.getByRole("button", { name: "1 file to review" })).toBeTruthy();

    act(() => receiveReview([]));
    expect(screen.queryByRole("button", { name: /to review/ })).toBeNull();
  });

  it("can be hidden like other status bar widgets", () => {
    act(() => receiveReview([file("/p/a.ts"), file("/p/b.ts")]));
    const settings = (visible: boolean) =>
      ({
        appearance: { statusBarWidgets: { [reviewStatusItem.id]: visible } },
      }) as never;
    useProject.setState({ settings: settings(true) });
    render(<StatusBar />);
    expect(screen.getByRole("button", { name: "2 files to review" })).toBeTruthy();

    act(() => useProject.setState({ settings: settings(false) }));
    expect(screen.queryByRole("button", { name: "2 files to review" })).toBeNull();

    act(() => useProject.setState({ settings: settings(true) }));
    expect(screen.getByRole("button", { name: "2 files to review" })).toBeTruthy();
  });
});
