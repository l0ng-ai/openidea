import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { EditorView } from "@codemirror/view";
import { PythonCreateTestDialog } from "./PythonCreateTestDialog";
import { choosePythonTest, usePythonCreateTestDialog, type PythonTestDialogResult } from "./pythonTestDialogStore";
import type { PythonTestSettings } from "./pythonTests";

const view = { focus: vi.fn() } as unknown as EditorView;
const defaults: PythonTestSettings = {
  directory: "/p/tests/tasks",
  fileName: "test_models.py",
  className: "TestModels",
  framework: "pytest",
};
const members = [
  { id: "TaskList.add", label: "add()", icon: "symbol-method", group: "TaskList", groupIcon: "class", checked: true },
  { id: "parse", label: "parse()", icon: "symbol-function", group: "models.py", groupIcon: "file" },
];

function open(overrides: Partial<PythonTestSettings> = {}) {
  render(<PythonCreateTestDialog />);
  let chosen!: Promise<PythonTestDialogResult | null>;
  act(
    () =>
      void (chosen = choosePythonTest(view, {
        title: "Create Test for models.py",
        defaults: { ...defaults, ...overrides },
        members,
      })),
  );
  return { chosen };
}

const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label);
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const checkbox = (name: string) => screen.getByRole<HTMLInputElement>("checkbox", { name });

beforeEach(() => vi.clearAllMocks());
afterEach(() => act(() => usePythonCreateTestDialog.setState({ request: null })));

describe("PythonCreateTestDialog", () => {
  it("shows the defaults with the caret's member checked, and cancels with null", async () => {
    const { chosen } = open();
    expect(field("Target directory").value).toBe("/p/tests/tasks");
    expect(field("Test file name").value).toBe("test_models.py");
    expect(field("Test class name").value).toBe("TestModels");
    expect(field("Test class name")).toBeDisabled();
    expect(button("Test framework:").textContent).toContain("pytest");
    expect(checkbox("add()")).toBeChecked();
    expect(checkbox("parse()")).not.toBeChecked();
    expect(screen.getByText("TaskList")).toBeTruthy();
    expect(screen.getByText("models.py")).toBeTruthy();
    expect(button("OK")).not.toBeDisabled();

    fireEvent.click(button("Cancel"));
    await expect(chosen).resolves.toBeNull();
    expect(usePythonCreateTestDialog.getState().request).toBeNull();
    expect(view.focus).toHaveBeenCalled();
  });

  it("starts with the framework and class name the defaults give", () => {
    open({ framework: "unittest", className: "TestCustom" });
    expect(button("Test framework:").textContent).toContain("unittest");
    expect(field("Test class name").value).toBe("TestCustom");
    expect(field("Test class name")).not.toBeDisabled();
  });

  it("resolves with the chosen directory, file, framework, class name and members", async () => {
    const { chosen } = open();
    fireEvent.change(field("Target directory"), { target: { value: "/p/tests" } });
    fireEvent.change(field("Test file name"), { target: { value: "test_tasks.py" } });
    fireEvent.click(button("Test framework:"));
    fireEvent.click(screen.getByRole("option", { name: "unittest" }));
    expect(field("Test class name")).not.toBeDisabled();
    fireEvent.change(field("Test class name"), { target: { value: "TestTasks" } });
    fireEvent.click(checkbox("parse()"));
    fireEvent.click(button("OK"));
    await expect(chosen).resolves.toEqual({
      directory: "/p/tests",
      fileName: "test_tasks.py",
      className: "TestTasks",
      framework: "unittest",
      selected: ["TaskList.add", "parse"],
    });
    expect(usePythonCreateTestDialog.getState().request).toBeNull();
    expect(view.focus).toHaveBeenCalled();
  });

  it("requires a directory, a .py file name and at least one method", () => {
    open();
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.click(checkbox("add()"));
    expect(button("OK")).toBeDisabled();
    expect(screen.getByRole("alert").textContent).toBe("Select the methods to test");

    fireEvent.change(field("Test file name"), { target: { value: "test_models" } });
    expect(screen.getByRole("alert").textContent).toBe("The test file name must end with .py");

    fireEvent.change(field("Test file name"), { target: { value: "tests/test_models.py" } });
    expect(screen.getByRole("alert").textContent).toBe("The test file name must not contain a path");

    fireEvent.change(field("Test file name"), { target: { value: "test_models.py" } });
    fireEvent.click(checkbox("add()"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(button("OK")).not.toBeDisabled();

    fireEvent.change(field("Target directory"), { target: { value: "  " } });
    expect(button("OK")).toBeDisabled();
    expect(screen.getByRole("alert").textContent).toBe("Enter a target directory");

    fireEvent.change(field("Target directory"), { target: { value: "tests" } });
    expect(button("OK")).toBeDisabled();
    expect(screen.getByRole("alert").textContent).toBe("Enter an absolute target directory");

    fireEvent.change(field("Target directory"), { target: { value: "C:\\p\\tests" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(button("OK")).not.toBeDisabled();
  });

  it("validates the class name only when unittest is selected", () => {
    open();
    fireEvent.click(button("Test framework:"));
    fireEvent.click(screen.getByRole("option", { name: "unittest" }));
    expect(field("Test class name")).not.toBeDisabled();

    fireEvent.change(field("Test class name"), { target: { value: "  " } });
    expect(button("OK")).toBeDisabled();
    expect(screen.getByRole("alert").textContent).toBe("Enter a test class name");

    fireEvent.change(field("Test class name"), { target: { value: "Test 1" } });
    expect(screen.getByRole("alert").textContent).toBe("Test class name is not a valid identifier");

    fireEvent.change(field("Test class name"), { target: { value: "TestTasks" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(button("OK")).not.toBeDisabled();
  });
});
