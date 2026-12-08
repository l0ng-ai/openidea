/**
 * #8478: the commit trees remember the groups and folders the user collapsed, per project and
 * per tree, so reopening a project no longer expands everything again.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changeTreeKey, loadCollapsed, saveCollapsed } from "../changeTreeState";

const commitKey = changeTreeKey("/p", "commit", null)!;
const localKey = changeTreeKey("/p", "local", null)!;

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe("the commit tree's remembered collapsed nodes", () => {
  it("opens a project with only the unversioned and ignored groups collapsed", () => {
    expect(loadCollapsed(commitKey)).toEqual(["group:unversioned", "group:ignored"]);
    expect(loadCollapsed(localKey)).toEqual(["group:unversioned", "group:ignored"]);
  });

  it("gives back what was collapsed, per project and per tree", () => {
    saveCollapsed(commitKey, ["group:changes", "dir:src"]);
    expect(loadCollapsed(commitKey)).toEqual(["group:changes", "dir:src"]);
    expect(loadCollapsed(localKey)).toEqual(["group:unversioned", "group:ignored"]);
    expect(loadCollapsed(changeTreeKey("/other", "commit", null))).toEqual(["group:unversioned", "group:ignored"]);
  });

  it("remembers everything expanded as an empty list", () => {
    saveCollapsed(localKey, []);
    expect(loadCollapsed(localKey)).toEqual([]);
  });

  it("falls back to the defaults for a stored value that is not a list of keys", () => {
    localStorage.setItem(commitKey, JSON.stringify({ nope: true }));
    expect(loadCollapsed(commitKey)).toEqual(["group:unversioned", "group:ignored"]);
    localStorage.setItem(commitKey, "not json");
    expect(loadCollapsed(commitKey)).toEqual(["group:unversioned", "group:ignored"]);
  });

  it("drops entries that are not strings", () => {
    localStorage.setItem(commitKey, JSON.stringify(["group:changes", 3, null]));
    expect(loadCollapsed(commitKey)).toEqual(["group:changes"]);
  });
});
