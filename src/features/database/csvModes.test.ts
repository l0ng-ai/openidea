import { afterEach, expect, it } from "vitest";
import { initialCsvMode, selectCsvMode, useCsvModes } from "./csvModes";

afterEach(() => {
  localStorage.clear();
  useCsvModes.setState({}, true);
});

it("opens CSV files in Text until a view is chosen, then in the last chosen view", () => {
  expect(initialCsvMode()).toBe("text");
  selectCsvMode("tab-a", "data");
  expect(useCsvModes.getState()["tab-a"]).toBe("data");
  expect(initialCsvMode()).toBe("data");
  selectCsvMode("tab-b", "text");
  expect(initialCsvMode()).toBe("text");
  expect(useCsvModes.getState()["tab-a"]).toBe("data");
});

it("ignores an unknown stored view", () => {
  localStorage.setItem("openidea.csv.lastMode.v1", "table");
  expect(initialCsvMode()).toBe("text");
});
