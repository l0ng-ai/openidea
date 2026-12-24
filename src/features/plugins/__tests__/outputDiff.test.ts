import { describe, expect, it } from "vitest";
import { ChangeSet, EditorState, type ChangeSpec } from "@codemirror/state";
import { outputChanges } from "../views/outputDiff";

const MIB = 1 << 20;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const stateOf = (text: string) => EditorState.create({ doc: EditorState.create().toText(text) });

/** Applies the changes for one write and checks the document matches the channel. */
function apply(state: EditorState, shown: string | null, next: string) {
  const changes = outputChanges(state, shown, next);
  const after = changes ? state.update({ changes }).state : state;
  // `doc.eq` rather than string equality: a mismatch must not print megabytes.
  expect(after.doc.eq(after.toText(next))).toBe(true);
  return { changes, state: after };
}

/** Deleted and inserted lengths of each separate edit. */
function edits(state: EditorState, changes: ChangeSpec | null) {
  const out: { deleted: number; inserted: number }[] = [];
  ChangeSet.of(changes ?? [], state.doc.length).iterChanges((from, to, _from, _to, inserted) =>
    out.push({ deleted: to - from, inserted: inserted.length }),
  );
  return out;
}

/** The host's channel buffer: at most 1 MiB of UTF-8, trimmed from the head on a character boundary. */
function hostAppend(buffer: string, text: string) {
  const bytes = encoder.encode(buffer + text);
  let start = Math.max(0, bytes.length - MIB);
  while ((bytes[start]! & 0xc0) === 0x80) start++;
  return decoder.decode(bytes.subarray(start));
}

const numbered = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `line ${from + i} ${"x".repeat(52)}\n`).join("");

describe("outputChanges", () => {
  it("replaces whatever is shown when the document mirrors no channel", () => {
    apply(stateOf("Waiting for output…"), null, "first\n");
  });

  it("does nothing when the text is unchanged", () => {
    expect(apply(stateOf("same\n"), "same\n", "same\n").changes).toBeNull();
  });

  it("appends only the new text", () => {
    const state = stateOf("first\n");
    const { changes } = apply(state, "first\n", "first\nsecond\n");
    expect(edits(state, changes)).toEqual([{ deleted: 0, inserted: 7 }]);
  });

  it("empties the document when the channel is cleared", () => {
    apply(stateOf("first\n"), "first\n", "");
  });

  it("drops the head and appends the tail of a full channel", () => {
    const shown = hostAppend("", numbered(0, 20_000));
    const next = hostAppend(shown, numbered(20_000, 20_003));
    const state = stateOf(shown);
    const [head, tail, ...rest] = edits(state, apply(state, shown, next).changes);
    expect(rest).toEqual([]);
    expect(head!.inserted).toBe(0);
    expect(head!.deleted).toBeLessThan(1024);
    expect(tail!.deleted).toBe(0);
    expect(tail!.inserted).toBeLessThan(1024);
  });

  it("stays correct for a full channel of identical lines", () => {
    const shown = hostAppend("", "same\n".repeat(220_000));
    apply(stateOf(shown), shown, hostAppend(shown, "same\n".repeat(3)));
    apply(stateOf(shown), shown, hostAppend(shown, "other\n"));
  });

  it("counts a CRLF as one line break", () => {
    const { state } = apply(stateOf("one\r\n"), "one\r\n", "one\r\ntwo\r\n");
    expect(state.doc.lines).toBe(3);
  });

  it("does not add a blank line when a CRLF is split between writes", () => {
    const { state } = apply(stateOf("one\r"), "one\r", "one\r\ntwo");
    expect(state.doc.lines).toBe(2);
    apply(stateOf("one\r"), "one\r", "one\r\n");
    const shown = `${numbered(0, 20_000).slice(-MIB + 1)}\r`;
    apply(stateOf(shown), shown, hostAppend(shown, "\ntwo\n"));
  });

  it("replaces when the head was cut inside a CRLF", () => {
    const shown = `ab\r\n${numbered(0, 7_000)}`;
    const next = `${shown.slice(3)}more\n`;
    const state = stateOf(shown);
    expect(edits(state, apply(state, shown, next).changes)).toHaveLength(1);
  });

  it("keeps surrogate pairs whole at the seam", () => {
    const shown = hostAppend("", "🙂".repeat(MIB / 4));
    apply(stateOf(shown), shown, hostAppend(shown, "a🙂"));
  });

  it("replaces when a short new text merely occurs inside the old one", () => {
    const state = stateOf("first run\nsecond run\n");
    const { changes } = apply(state, "first run\nsecond run\n", "second run\n");
    expect(edits(state, changes)).toEqual([{ deleted: state.doc.length, inserted: 11 }]);
  });

  it("follows the channel through 200 pseudo-random writes", () => {
    let seed = 20261223;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    const pieces = ["a", "word ", "line of output\n", "\n", "\r\n", "\r", "🙂", "é", "漢字", "x".repeat(400)];
    const chunk = () => Array.from({ length: random(12) }, () => pieces[random(pieces.length)]).join("");

    let buffer = hostAppend("", numbered(0, 17_000).slice(-MIB + 64));
    let state = apply(stateOf(""), null, buffer).state;
    let trimmed = 0;
    let incremental = 0;
    for (let write = 0; write < 200; write++) {
      const added = chunk();
      const next = hostAppend(buffer, added);
      const result = apply(state, buffer, next);
      if (!next.startsWith(buffer)) {
        trimmed++;
        if (edits(state, result.changes).every((e) => e.deleted < state.doc.length)) incremental++;
      }
      buffer = next;
      state = result.state;
    }
    // Guards the generator: the run must exercise trimming, mostly without a full replacement.
    expect(trimmed).toBeGreaterThan(150);
    expect(incremental).toBeGreaterThan(trimmed * 0.9);
  });
});
