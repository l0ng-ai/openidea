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

  it("drops a rule whose parent and child suffixes are the same", () => {
    render(<FileNestingDialogHost />);
    act(() => openFileNestingDialog());
    fireEvent.change(screen.getByRole("textbox", { name: "Parent file suffix" }), { target: { value: ".ts" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Child file suffix" }), { target: { value: ".ts" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Enable File Nesting" }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(useFileNesting.getState().config).toEqual({ enabled: true, rules: [] });
  });

  it("lists the child suffixes of a parent in one row, separated by semicolons", () => {
    const rules = [
      { parent: ".ts", child: ".js" },
      { parent: ".ts", child: ".d.ts" },
      { parent: ".css", child: ".css.map" },
    ];
    setFileNestingConfig({ enabled: true, rules });
    render(<FileNestingDialogHost />);
    act(() => openFileNestingDialog());
    const children = screen.getAllByRole<HTMLInputElement>("textbox", { name: "Child file suffix" });
    expect(children.map((el) => el.value)).toEqual([".js; .d.ts", ".css.map"]);

    fireEvent.change(children[0]!, { target: { value: ".js;.js.map ; " } });
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(useFileNesting.getState().config.rules).toEqual([
      { parent: ".ts", child: ".js" },
      { parent: ".ts", child: ".js.map" },
      { parent: ".css", child: ".css.map" },
    ]);
  });

  it("keeps the configuration on Cancel and on an unchanged OK", () => {
    setFileNestingConfig({ enabled: false, rules: [{ parent: ".go", child: "_test.go" }] });
    render(<FileNestingDialogHost />);
    act(() => openFileNestingDialog());
    // Only the saved rule is listed: a new one starts from Add Rule.
    expect(screen.getAllByRole("textbox", { name: "Child file suffix" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Add Rule" }));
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
