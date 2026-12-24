import { describe, expect, it } from "vitest";
import { browserLaunch } from "../browser";
import type { DebugSession } from "../state";
import { sessionTabGroups, sessionTabOwner, sessionTabs } from "../ui/sessionTabs";

const node = { ...browserLaunch("dev", "http://localhost:5173", "chrome", "/p"), extraJson: '{"type":"pwa-node"}' };
const page = browserLaunch("localhost:5173", "http://localhost:5173", "chrome", "/p");

function session(
  id: number,
  parent: number | null,
  launch: DebugSession["launch"] = null,
  tabOrder = id,
): DebugSession {
  return { id, name: `s${id}`, parent, launch, tabOrder } as DebugSession;
}

const shown = (sessions: DebugSession[]) => sessionTabs(sessions).map((t) => [t.session.id, t.owner, t.child]);

describe("debug session tabs", () => {
  it("show every session of a Node.js launch, children marked", () => {
    expect(shown([session(1, null, node), session(2, 1), session(3, 2)])).toEqual([
      [1, 1, false],
      [2, 2, true],
      [3, 3, true],
    ]);
  });

  it("show a browser launch as its page, which closes the launch", () => {
    expect(shown([session(1, null, node), session(4, null, page), session(5, 4)])).toEqual([
      [1, 1, false],
      [5, 4, false],
    ]);
  });

  it("keep the launch's tab until its page exists, and mark a page's workers as children", () => {
    expect(shown([session(4, null, page)])).toEqual([[4, 4, false]]);
    expect(shown([session(4, null, page), session(5, 4), session(6, 5)])).toEqual([
      [5, 4, false],
      [6, 6, true],
    ]);
  });

  it("keeps a reused slot instead of ordering tabs by session id", () => {
    expect(shown([session(2, null, null, 2), session(9, null, null, 1), session(5, null, null, 3)])).toEqual([
      [9, 9, false],
      [2, 2, false],
      [5, 5, false],
    ]);
  });

  it("keeps a child next to its parent when the parent took an older slot", () => {
    expect(shown([session(2, null, null, 2), session(3, null, null, 1), session(4, 3, null, 3)])).toEqual([
      [3, 3, false],
      [4, 4, true],
      [2, 2, false],
    ]);
  });

  it("puts a browser page in the slot of the launch it stands for", () => {
    expect(shown([session(21, 20, null, 20), session(30, null, null, 1), session(20, null, page, 2)])).toEqual([
      [30, 30, false],
      [21, 20, false],
    ]);
  });

  it("groups every descendant of a root session under its tab", () => {
    const sessions = [session(1, null, node), session(2, 1), session(3, 2), session(4, null)];
    const groups = sessionTabGroups(sessions);
    expect(groups.map((g) => [g.tab.session.id, g.children.map((c) => c.session.id)])).toEqual([
      [1, [2, 3]],
      [4, []],
    ]);
    expect(sessionTabOwner(sessions, 3)).toBe(1);
    expect(sessionTabOwner(sessions, 4)).toBe(4);
  });

  it("groups a browser page's workers under the page tab", () => {
    const sessions = [session(4, null, page), session(5, 4), session(6, 5)];
    const groups = sessionTabGroups(sessions);
    expect(groups.map((g) => [g.tab.session.id, g.children.map((c) => c.session.id)])).toEqual([[5, [6]]]);
    expect(sessionTabOwner(sessions, 6)).toBe(4);
  });
});
