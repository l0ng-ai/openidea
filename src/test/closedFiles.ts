import { vi } from "vitest";
import type { IdeEvent, TextDiff } from "@/platform/ipc";
import { lineRegions } from "./reload";

const numbered = (name: string, at: number) =>
  Array.from({ length: 300 }, (_, i) => (i === at ? "run()" : `${name}${i}()`)).join("\n");

/** A file's text and what another program makes of it: its marks end up the same, whether it is open or not. */
export const RELOADS: [string, string, string][] = [
  ["lines added and removed", "a\nb\nc\nd\n", "new\na\nc\nd\nlast\n"],
  ["repeated lines", "a()\nb()\nc()\na()", "c()\nb()\nd()\nd()"],
  ["a repeated block", "a {\n}\nb {\n}\nc {\n}\n", "a {\n}\nnew {\n}\nb {\n}\nc {\n}\n"],
  ["a line split in two", "a\nfoo(1, 2)\nb\n", "a\nfoo(\n  1, 2)\nb\n"],
  ["lines rewritten in place", "a\nb1()\nc1()\nd\n", "a\nxx()\nyy()\nd\n"],
  ["all but one line rewritten", numbered("old", 125), numbered("new", 126)],
  ["the file emptied", "a\nb\n", ""],
];

/** The disk and the backend's events, for tests of files that are not open. Give `ipc` to a mock of "@/platform/ipc". */
export function fakeDisk() {
  const files = new Map<string, string>();
  const listeners = new Map<string, Set<(e: never) => void>>();
  /** Files that can't be read now. */
  const locked = new Set<string>();
  /** `fsStamps`: here the text itself. */
  const stamps = vi.fn(async (paths: string[]) => ({
    status: "ok",
    data: paths.map((path) => files.get(path) ?? null),
  }));
  /** `fsDiffTexts`. */
  const read = vi.fn(async (known: { path: string; text: string }[]) => ({
    status: "ok",
    data: known.map(({ path, text }): TextDiff => {
      const now = files.get(path);
      if (now === undefined || locked.has(path)) return { kind: "unread" };
      if (now.length > 5 * 1024 * 1024 || now.includes("\0")) return { kind: "noText" };
      return { kind: "changes", changes: lineRegions(text, now.replace(/\r\n?/g, "\n")) };
    }),
  }));
  return {
    files,
    locked,
    stamps,
    read,
    ipc: {
      isTauri: () => true,
      onIdeEvent: (type: string, listener: (e: never) => void) => {
        const all = listeners.get(type) ?? new Set();
        listeners.set(type, all.add(listener));
        return () => all.delete(listener);
      },
    },
    /** Another program changed files (null: deleted them). */
    async change(changed: Record<string, string | null>) {
      for (const [path, text] of Object.entries(changed)) {
        if (text === null) files.delete(path);
        else files.set(path, text);
      }
      const event = {
        type: "fsChanged",
        created: [],
        modified: Object.keys(changed).filter((p) => changed[p] !== null),
        removed: Object.keys(changed).filter((p) => changed[p] === null),
      } as unknown as IdeEvent;
      for (const listener of listeners.get("fsChanged") ?? []) listener(event as never);
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}
