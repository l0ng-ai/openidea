/**
 * #8478: the commit trees remember the groups and folders the user collapsed, per project and
 * per tree, so reopening a project no longer expands everything again.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadCollapsed, saveCollapsed } from "../changeTreeState";

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe("the commit tree's remembered collapsed nodes", () => {
  it("opens a project with only the unversioned and ignored groups collapsed", () => {
    expect(loadCollapsed("/p", "commit")).toEqual(["group:unversioned", "group:ignored"]);
    expect(loadCollapsed("/p", "local")).toEqual(["group:unversioned", "group:ignored"]);
  });

  it("gives back what was collapsed, per project and per tree", () => {
    saveCollapsed("/p", "commit", ["group:changes", "dir:src"]);
    expect(loadCollapsed("/p", "commit")).toEqual(["group:changes", "dir:src"]);
    expect(loadCollapsed("/p", "local")).toEqual(["group:unversioned", "group:ignored"]);
    expect(loadCollapsed("/other", "commit")).toEqual(["group:unversioned", "group:ignored"]);
  });

  it("remembers everything expanded as an empty list", () => {
    saveCollapsed("/p", "local", []);
    expect(loadCollapsed("/p", "local")).toEqual([]);
  });

  it("falls back to the defaults for a stored value that is not a list of keys", () => {
    localStorage.setItem("openidea.vcs.changeTree.commit./p", JSON.stringify({ nope: true }));
    expect(loadCollapsed("/p", "commit")).toEqual(["group:unversioned", "group:ignored"]);
    localStorage.setItem("openidea.vcs.changeTree.commit./p", "not json");
    expect(loadCollapsed("/p", "commit")).toEqual(["group:unversioned", "group:ignored"]);
  });

  it("drops entries that are not strings", () => {
    localStorage.setItem("openidea.vcs.changeTree.commit./p", JSON.stringify(["group:changes", 3, null]));
    expect(loadCollapsed("/p", "commit")).toEqual(["group:changes"]);
  });
});
