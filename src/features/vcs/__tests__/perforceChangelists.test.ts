import { describe, expect, it } from "vitest";
import type { BackendChangelist } from "@/bindings";
import { DEFAULT_LIST_ID, backendState, perforceChange } from "../changelists";

const list = (id: string, name: string, comment: string, files: string[]): BackendChangelist => ({
  id,
  name,
  comment,
  files,
});

describe("a server's changelists as Commit window lists", () => {
  it("maps the lists and their files to project-relative paths", () => {
    const state = backendState(
      [
        list(DEFAULT_LIST_ID, "Default", "", ["/ws/app/a.txt"]),
        list("120", "feature work", "more detail", ["/ws/app/src/b.txt", "/ws/other/c.txt"]),
        list("121", "Changelist 121", "", []),
      ],
      "/ws/app",
      "120",
    );
    expect(state.lists).toEqual([
      { id: DEFAULT_LIST_ID, name: "Default", comment: "" },
      { id: "120", name: "feature work", comment: "more detail" },
      { id: "121", name: "Changelist 121", comment: "" },
    ]);
    // A file of the workspace outside the project keeps its absolute path.
    expect(state.files).toEqual({ "a.txt": DEFAULT_LIST_ID, "src/b.txt": "120", "/ws/other/c.txt": "120" });
    expect(state.active).toBe("120");
  });

  it("falls back to the default list when the active one was submitted", () => {
    expect(backendState([list(DEFAULT_LIST_ID, "Default", "", [])], "/ws", "120").active).toBe(DEFAULT_LIST_ID);
    expect(backendState([], "/ws", "120").lists).toHaveLength(1);
  });

  it("reads the changelist number of a list id", () => {
    expect(perforceChange(DEFAULT_LIST_ID)).toBe(0);
    expect(perforceChange("120")).toBe(120);
  });
});
