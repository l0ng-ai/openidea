import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { onActionExecuted, registerAction } from "@/platform/actions";
import { IconButton } from "./Button";

afterEach(cleanup);

describe("IconButton bound to an action that indicates running", () => {
  const setup = () => {
    let finish!: () => void;
    const run = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const dispose = registerAction({ id: "test.generate", title: "Generate", indicatesRunning: true, run });
    return { run, finish: () => finish(), dispose };
  };

  it("shows a spinner and ignores clicks until the run settles, then goes back to its icon", async () => {
    const { run, finish, dispose } = setup();
    render(<IconButton icon="plugin" action="test.generate" />);
    const button = screen.getByRole("button", { name: "Generate" });
    expect(button).not.toHaveAttribute("aria-busy");
    expect(button.querySelector('[role="status"]')).toBeNull();

    fireEvent.click(button);
    expect(await screen.findByRole("status")).toBeInTheDocument();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();

    fireEvent.click(button);
    fireEvent.click(button);
    expect(run).toHaveBeenCalledTimes(1);

    await act(async () => finish());
    expect(button).not.toHaveAttribute("aria-busy");
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(button);
    expect(run).toHaveBeenCalledTimes(2);
    await act(async () => finish());
    dispose();
  });

  it("also shows the run started from elsewhere, such as a shortcut", async () => {
    const { finish, dispose } = setup();
    render(<IconButton icon="plugin" action="test.generate" />);
    const { executeAction } = await import("@/platform/actions");
    void executeAction("test.generate");
    expect(await screen.findByRole("status")).toBeInTheDocument();
    await act(async () => finish());
    expect(screen.queryByRole("status")).toBeNull();
    dispose();
  });

  it("leaves other buttons alone", () => {
    const dispose = registerAction({ id: "test.plainAction", title: "Plain", run: () => {} });
    render(<IconButton icon="plugin" action="test.plainAction" />);
    fireEvent.click(screen.getByRole("button", { name: "Plain" }));
    expect(screen.queryByRole("status")).toBeNull();
    dispose();
  });

  it("clears native title inheritance so ancestor title tooltips never overlap data-tooltip", () => {
    render(
      <div title="Row metadata · PID 42">
        <IconButton icon="close" aria-label="End Process rustc" title="End Process rustc (PID 42)" />
      </div>,
    );
    const button = screen.getByRole("button", { name: "End Process rustc" });
    expect(button.getAttribute("title")).toBe("");
    expect(button.getAttribute("data-tooltip")).toBe("End Process rustc (PID 42)");
  });
});

describe("IconButton click source", () => {
  const listener = vi.fn();
  let disposers: (() => void)[] = [];
  beforeEach(() => {
    listener.mockReset();
    disposers = [registerAction({ id: "test.sourced", title: "Sourced", run: () => {} }), onActionExecuted(listener)];
  });
  afterEach(() => disposers.forEach((dispose) => dispose()));

  it("reports a click on its action as a toolbar click", () => {
    render(<IconButton icon="plugin" action="test.sourced" actionArg="row" />);
    fireEvent.click(screen.getByRole("button", { name: "Sourced" }));
    expect(listener.mock.calls).toEqual([["test.sourced", "row", "toolbar"]]);
  });

  it("runs only its own handler without an action", () => {
    const onClick = vi.fn();
    render(<IconButton icon="plugin" title="Plain" onClick={onClick} />);
    fireEvent.click(screen.getByRole("button", { name: "Plain" }));
    expect(onClick).toHaveBeenCalledOnce();
    expect(listener).not.toHaveBeenCalled();
  });

  it("leaves the action alone when its own handler prevents it", () => {
    render(<IconButton icon="plugin" action="test.sourced" onClick={(e) => e.preventDefault()} />);
    fireEvent.click(screen.getByRole("button", { name: "Sourced" }));
    expect(listener).not.toHaveBeenCalled();
  });
});
