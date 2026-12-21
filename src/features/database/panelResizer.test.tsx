import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { DataView } from "./DataView";

const columns = [{ name: "body", type: "text" }];
const view = (panel: "record" | "value" | "aggregates" | null) => (
  <DataView columns={columns} rowCount={1} value={() => "first\nsecond"} panel={panel} onPanelChange={() => {}} />
);
const divider = () => screen.getByRole("separator", { name: "Resize value panel" });
const key = "openidea.database.panelSize.v1.right";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it("uses one focusable separator across panel tabs and removes it with the panel", () => {
  const { rerender } = render(view(null));
  expect(screen.queryByRole("separator", { name: "Resize value panel" })).toBeNull();
  for (const tab of ["record", "value", "aggregates"] as const) {
    rerender(view(tab));
    expect(divider().tabIndex).toBe(0);
    expect(divider().getAttribute("aria-orientation")).toBe("vertical");
  }
});

it("restores a saved split and persists the shared splitter reset", () => {
  localStorage.setItem(key, JSON.stringify({ grid: 70, value: 30 }));
  render(view("value"));
  expect(divider().getAttribute("aria-valuenow")).toBe("70");
  fireEvent.doubleClick(divider());
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ grid: 62, value: 38 });
});
