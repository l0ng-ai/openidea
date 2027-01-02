import { afterEach, describe, expect, it } from "vitest";
import type { RecentProject } from "@/bindings";
import { registerActions } from "@/platform/actions";
import { groupMenu } from "./RecentList";
import { useRecent } from "./recent";

const project = (path: string, missing = false) => ({ path, name: path.slice(1), missing }) as RecentProject;

describe("project group menu", () => {
  afterEach(() => useRecent.setState({ projects: [], groups: [] }));

  it("opens every project of the group that still exists, each in a new window", async () => {
    const opened: unknown[] = [];
    const dispose = registerActions([
      { id: "file.openInNewWindow", title: "Open in New Window", run: (c) => void opened.push(c.arg) },
    ]);
    useRecent.setState({ projects: [project("/a"), project("/gone", true), project("/b")] });
    const group = { name: "Work", paths: ["/a", "/gone", "/b"] };
    const item = groupMenu(group)[0]!;
    expect("label" in item && item.label).toBe("Open All Projects in Group");
    await ("run" in item ? item.run?.() : undefined);
    await new Promise((r) => setTimeout(r, 0));
    expect(opened).toEqual(["/a", "/b"]);
    dispose();
  });

  it("has no Open All for an empty group", () => {
    const labels = groupMenu({ name: "Empty", paths: [] }).map((i) => ("label" in i ? i.label : "-"));
    expect(labels).not.toContain("Open All Projects in Group");
  });
});
