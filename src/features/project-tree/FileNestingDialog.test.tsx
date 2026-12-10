import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { setFileNestingConfig, useFileNesting } from "./fileNesting";
import { FileNestingDialogHost, fileNestingDialogOpen, openFileNestingDialog } from "./FileNestingDialog";

describe("FileNestingDialogHost", () => {
  beforeEach(() => {
    localStorage.clear();
    setFileNestingConfig({ enabled: false, rules: [] });
  });
  afterEach(cleanup);

  it("edits a rule, toggles the switch and applies both on OK", () => {
    render(<FileNestingDialogHost />);
    expect(fileNestingDialogOpen()).toBe(false);
    act(() => openFileNestingDialog());
    expect(screen.getByRole("dialog", { name: "File Nesting" })).toBeInTheDocument();

    const parent = screen.getByRole("textbox", { name: "Parent file suffix" }) as HTMLInputElement;
    const child = screen.getByRole("textbox", { name: "Child file suffix" }) as HTMLInputElement;
    fireEvent.change(parent, { target: { value: ".py" } });
    fireEvent.change(child, { target: { value: "_mc.py" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Enable File Nesting" }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));

    expect(useFileNesting.getState().config).toEqual({ enabled: true, rules: [{ parent: ".py", child: "_mc.py" }] });
    expect(fileNestingDialogOpen()).toBe(false);
  });

  it("keeps the configuration on Cancel and on an unchanged OK", () => {
    setFileNestingConfig({ enabled: false, rules: [{ parent: ".go", child: "_test.go" }] });
    render(<FileNestingDialogHost />);
    act(() => openFileNestingDialog());
    const draft = screen
      .getAllByRole("textbox", { name: "Child file suffix" })
      .find((el) => (el as HTMLInputElement).value === "")! as HTMLInputElement;
    fireEvent.change(draft, { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(useFileNesting.getState().config).toEqual({ enabled: false, rules: [{ parent: ".go", child: "_test.go" }] });

    act(() => openFileNestingDialog());
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(useFileNesting.getState().config).toEqual({ enabled: false, rules: [{ parent: ".go", child: "_test.go" }] });
    expect(fileNestingDialogOpen()).toBe(false);
  });
});
