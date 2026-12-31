import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { hideContextMenu, useContextMenuStore } from "@/ui";
import { ConsoleModel, MAX_LINE_LENGTH } from "./console";
import { findConsoleJson, wholeLine } from "./consoleJson";
import { ConsoleView } from "./ConsoleView";

const actions = vi.hoisted(() => ({
  executeAction: vi.fn<(id: string, arg: unknown) => Promise<void>>(async () => {}),
}));
vi.mock("@/platform/actions", async (orig) => ({ ...(await orig<object>()), executeAction: actions.executeAction }));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 20,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 20, key: index })),
    scrollToIndex: () => {},
    measureElement: () => {},
    measure: () => {},
  }),
}));

describe("findConsoleJson", () => {
  it.each([
    ["the whole line", '{"level":"info"}', '{"level":"info"}', ""],
    ["after a prefix", '12:00 INFO Request: {"id": 1} ', '{"id": 1}', "12:00 INFO Request"],
    ["before a suffix", 'body={"id":1} took 5 ms', '{"id":1}', "body"],
    ["a list of objects", 'users [{"id":1},{"id":2}]', '[{"id":1},{"id":2}]', "users"],
    ["a list that starts with an empty object", '[{},{"id":2}]', '[{},{"id":2}]', ""],
    ["after brackets that are not JSON", '[main] {} ${x} nginx[42]: {"id":1}', '{"id":1}', "[main] {} ${x} nginx[42]"],
    ["brackets and quotes inside a string", '{"q":"} ] \\" {"} end', '{"q":"} ] \\" {"}', ""],
    ["a list that starts with another value", '42["message",{"id":1}]', '["message",{"id":1}]', "42"],
    ["a list of numbers and objects", 'at [1, {"id":2}]', '[1, {"id":2}]', "at"],
    ["a list of lists", '[[{"id":1}],[{"id":2}]]', '[[{"id":1}],[{"id":2}]]', ""],
    ["after an empty placeholder", 'Request [{}] failed: {"id":1}', '{"id":1}', "Request [{}] failed"],
    ["after a quoted bracket", `Expected '{"' but got {"id":1}`, '{"id":1}', `Expected '{"' but got`],
    ["inside a Java record", 'Response[status=200, body={"id":1}]', '{"id":1}', "Response[status=200, body"],
    ["inside brackets with a time", '[12:00:01 {"id":1}]', '{"id":1}', "[12:00:01"],
    ["after unclosed brackets", '[[ [main {"id":1}', '{"id":1}', "[[ [main"],
    ["the first of two", 'req={"a":1} resp={"b":2}', '{"a":1}', "req"],
    [
      "after one that is not JSON",
      '{"a": None, "b": {"c": 1}} then {"d":1}',
      '{"d":1}',
      '{"a": None, "b": {"c": 1}} then',
    ],
  ])("finds %s", (_name, line, json, prefix) => {
    expect(findConsoleJson(line)).toEqual({ json, prefix });
  });

  it.each([
    ["plain text", "Process started"],
    ["an empty line", ""],
    ["an empty object", "options {}"],
    ["a list of empty objects", "[{}, {}]"],
    ["a number in brackets", "sshd[42]: ready [1, 2]"],
    ["JSON cut off inside", '{"a":{"b":1},"c":'],
    ["a list cut off", '[{"a":1},{"b":'],
    ["JSON cut off in a string", '{"a":{"b":1},"c":"tex'],
    ["another notation with JSON inside", '{"a": True, "b": {"c": 1}}'],
    ["mismatched brackets", '{"a":[1}]'],
  ])("has nothing for %s", (_name, line) => {
    expect(findConsoleJson(line)).toBeNull();
  });

  it("stays fast on a long line of openings", () => {
    const start = performance.now();
    expect(findConsoleJson('{"a":'.repeat(50_000))).toBeNull();
    expect(findConsoleJson('{"a"}'.repeat(50_000))).toBeNull();
    expect(findConsoleJson("[".repeat(250_000))).toBeNull();
    expect(findConsoleJson("[ x".repeat(80_000))).toBeNull();
    expect(findConsoleJson('["'.repeat(100_000))).toBeNull();
    expect(findConsoleJson(`${"=".repeat(250_000)} x {"a":1}`)).not.toBeNull();
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});

beforeEach(() => {
  actions.executeAction.mockClear();
  useProject.setState({ settings: null });
  window.getSelection()?.removeAllRanges();
});
afterEach(() => {
  cleanup();
  act(hideContextMenu);
});

function setup(text: string, kind: "stdout" | "system" = "stdout") {
  const model = new ConsoleModel();
  model.append({ kind, text });
  model.flush();
  render(<ConsoleView model={model} version={1} softWrap={false} follow={false} onFollowChange={() => {}} cwd="/" />);
  return screen.getByRole("log").querySelectorAll<HTMLElement>("[data-index]");
}

function jsonItem(row: Element) {
  fireEvent.contextMenu(row);
  const items = useContextMenuStore.getState().menu?.items ?? [];
  return items.find((i) => "label" in i && i.label === "Show as JSON") as { run: () => void } | undefined;
}

function select(from: Node, start: number, to: Node, end: number) {
  const range = document.createRange();
  range.setStart(from, start);
  range.setEnd(to, end);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
}

const shown = () => actions.executeAction.mock.calls;

describe("Show as JSON", () => {
  it("shows the JSON of the clicked line, named after the text before it", () => {
    const rows = setup('start\n12:00 INFO Order created: {"id":7}\n');
    expect(jsonItem(rows[0]!)).toBeUndefined();
    jsonItem(rows[1]!)!.run();
    expect(shown()).toEqual([["viewer.showJson", { json: '{"id":7}', name: "12:00 INFO Order created" }]]);
  });

  it("takes the selected part of a line", () => {
    const [row] = setup('req={"a":1} resp={"b":2}\n');
    const text = document.createTreeWalker(row!, NodeFilter.SHOW_TEXT).nextNode()!;
    select(text, 12, text, 24);
    jsonItem(row!)!.run();
    expect(shown()[0]![1]).toEqual({ json: '{"b":2}', name: "resp" });
  });

  it("takes the clicked line when the selection has no JSON or spans lines", () => {
    const rows = setup('INFO {"a":1}\n{"b":2}\n');
    const text = document.createTreeWalker(rows[0]!, NodeFilter.SHOW_TEXT).nextNode()!;
    // WebKit selects the word under the pointer on a right click.
    select(text, 0, text, 4);
    jsonItem(rows[0]!)!.run();
    select(rows[0]!, 0, rows[1]!, rows[1]!.childNodes.length);
    jsonItem(rows[1]!)!.run();
    expect(shown().map(([, arg]) => (arg as { json: string }).json)).toEqual(['{"a":1}', '{"b":2}']);
  });

  it("is not offered for the IDE's own messages", () => {
    expect(jsonItem(setup('node app.js {"a":1}\n', "system")[0]!)).toBeUndefined();
  });

  it("joins a line cut into several rows, whichever is clicked", () => {
    const json = JSON.stringify({ list: "x".repeat(2 * MAX_LINE_LENGTH), end: 1 });
    const rows = setup(`before {"no":1}\n${json}\nafter\n`);
    expect(rows.length).toBeGreaterThan(4);
    for (const row of [rows[1]!, rows[2]!, rows[3]!]) {
      jsonItem(row)!.run();
      expect(shown().at(-1)![1]).toEqual({ json, name: "" });
    }
  });
});

it("joins the parts of a cut line that a level filter hides", () => {
  const model = new ConsoleModel();
  const json = JSON.stringify({ list: "x".repeat(2 * MAX_LINE_LENGTH) });
  model.append({ kind: "stdout", text: `INFO ${json}\nWARN other\n` });
  model.flush();
  const [first, second] = model.lines;
  const visible = [second!, model.lines.at(-1)!];
  expect(first!.continues).toBe(true);
  expect(wholeLine(model.lines, second!)).toBe(`INFO ${json}`);
  expect(wholeLine(visible, { ...first! })).toBe(first!.text);
});

it("has no whole line once the start of it has left the buffer", () => {
  const model = new ConsoleModel({ maxChars: 2 * MAX_LINE_LENGTH });
  model.append({ kind: "stdout", text: `[${'{"id":1},'.repeat(MAX_LINE_LENGTH / 2)}{"id":2}]\nnext {"id":3}\n` });
  expect(model.dropped).toBeGreaterThan(0);
  expect(wholeLine(model.lines, model.lines[0]!)).toBeNull();
  expect(wholeLine(model.lines, model.lines.at(-2)!)).toBeNull();
  expect(wholeLine(model.lines, model.lines.at(-1)!)).toBe('next {"id":3}');
});
