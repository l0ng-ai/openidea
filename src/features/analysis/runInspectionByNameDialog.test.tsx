import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { activeProfileId, type SeenCode } from "@/platform/inspections";
import { AnalysisDialogHost } from "./dialogs";
import { showRunInspectionByNameDialog } from "./AnalysisDialogs";

const mocks = vi.hoisted(() => ({
  runInspection: vi.fn(),
  seen: [] as SeenCode[],
}));
vi.mock("./inspect", () => ({ runInspection: mocks.runInspection }));
vi.mock("@/platform/inspections", async (original) => ({
  ...(await original<typeof import("@/platform/inspections")>()),
  seenDiagnosticCodes: () => mocks.seen,
}));

function open() {
  render(<AnalysisDialogHost />);
  act(() => void showRunInspectionByNameDialog());
}

afterEach(() => {
  cleanup();
  mocks.runInspection.mockReset();
  mocks.seen = [];
});

it("leaves the file mask out of the run when it is not enabled", () => {
  mocks.seen = [{ producer: "ruff", code: "F401", source: "ruff", sample: "" }];
  open();
  const mask = screen.getByRole("textbox", { name: "File mask" });
  expect(mask).toBeDisabled();
  fireEvent.change(screen.getByRole("textbox", { name: "Inspection" }), { target: { value: "F401" } });
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(mocks.runInspection).toHaveBeenCalledWith(
    { kind: "project", directory: "" },
    activeProfileId(),
    { producer: "ruff", code: "F401" },
    "",
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("runs the chosen inspection with the enabled file mask", () => {
  mocks.seen = [
    { producer: "ruff", code: "E501", source: "ruff", sample: "" },
    { producer: "ruff", code: "F401", source: "ruff", sample: "" },
  ];
  open();
  const mask = screen.getByRole("textbox", { name: "File mask" });
  expect(mask).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox", { name: "File mask:" }));
  expect(mask).toBeEnabled();
  fireEvent.change(mask, { target: { value: "*.py, !test_*.py" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Inspection" }), { target: { value: "F401" } });
  expect(screen.queryByRole("option", { name: /^E501/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(mocks.runInspection).toHaveBeenCalledWith(
    { kind: "project", directory: "" },
    activeProfileId(),
    { producer: "ruff", code: "F401" },
    "*.py, !test_*.py",
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});
