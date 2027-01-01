import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { hideContextMenu, useContextMenuStore } from "@/ui";
import { findResultJson } from "../consoleJson";
import { adoptSession, appendConsole, MAX_LINE_LENGTH, useDebug } from "../state";
import { DebugConsole } from "../ui/DebugConsole";

const actions = vi.hoisted(() => ({ executeAction: vi.fn(async (_id: string, _arg?: unknown) => true) }));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: actions.executeAction,
}));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 18,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, start: index * 18, size: 18, key: index })),
    scrollToIndex: () => {},
    measureElement: () => {},
    measure: () => {},
  }),
}));

beforeEach(() => {
  useDebug.setState({ sessions: {}, console: {}, active: null });
  useProject.setState({ settings: { console: {} } as never });
  actions.executeAction.mockClear();
});

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  cleanup();
  act(hideContextMenu);
});

function setup(...output: [category: string, text: string][]) {
  const session = adoptSession(1);
  for (const [category, text] of output) appendConsole(1, category, text);
  render(<DebugConsole session={session} />);
  return screen.getByRole("log").querySelectorAll<HTMLElement>("[data-index]");
}

function jsonItem(target: Element) {
  fireEvent.contextMenu(target);
  const items = useContextMenuStore.getState().menu?.items ?? [];
  return items.find((i) => "label" in i && i.label === "Show as JSON") as { run: () => void } | undefined;
}

function shown(target: Element) {
  jsonItem(target)!.run();
  return actions.executeAction.mock.calls.at(-1);
}

function select(row: Element, start: number, end: number) {
  const text = document.createTreeWalker(row, NodeFilter.SHOW_TEXT).nextNode()!;
  const range = document.createRange();
  range.setStart(text, start);
  range.setEnd(text, end);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
}

describe("Show as JSON in the Debug console", () => {
  it("shows the JSON of the clicked line, named after the text before it", () => {
    const rows = setup(["stdout", 'start\n12:00 INFO Order created: {"id":7}\n'], ["console", 'logpoint {"n":1}\n']);
    expect(jsonItem(rows[0]!)).toBeUndefined();
    expect(shown(rows[1]!)).toEqual(["viewer.showJson", { json: '{"id":7}', name: "12:00 INFO Order created" }]);
    expect(shown(rows[2]!)).toEqual(["viewer.showJson", { json: '{"n":1}', name: "logpoint" }]);
  });

  it("is not offered beside the lines or for the IDE's own messages", () => {
    const rows = setup(["system", 'Starting node app.js {"a":1}\n'], ["stdout", '{"b":2}\n']);
    expect(jsonItem(rows[0]!)).toBeUndefined();
    expect(jsonItem(screen.getByRole("log"))).toBeUndefined();
  });

  it("takes the selected part of a line, or the clicked line when the selection has no JSON", () => {
    const [row] = setup(["stdout", 'req={"a":1} resp={"b":2}\n']);
    select(row!, 12, 24);
    expect(shown(row!)![1]).toEqual({ json: '{"b":2}', name: "resp" });
    // WebKit selects the word under the pointer on a right click.
    select(row!, 0, 3);
    expect(shown(row!)![1]).toEqual({ json: '{"a":1}', name: "req" });
  });

  it("does not take a selection in another line", () => {
    const rows = setup(["stdout", '{"a":1}\nplain\n']);
    select(rows[0]!, 0, 7);
    expect(jsonItem(rows[1]!)).toBeUndefined();
  });

  it("takes the clicked line below a folded command line", () => {
    const command = `java -cp ${"/lib/example.jar:".repeat(1200)} com.example.App\n`;
    const rows = setup(["console", command], ["stdout", '{"a":1}\n{"b":2}\n']);
    expect(rows).toHaveLength(4);
    expect(shown(rows[1]!)![1]).toEqual({ json: '{"a":1}', name: "" });
  });

  it("joins a line cut into several rows, whichever is clicked", () => {
    const json = JSON.stringify({ list: "x".repeat(2 * MAX_LINE_LENGTH), end: 1 });
    const rows = setup(["stdout", `before {"no":1}\n${json}\nafter\n`]);
    expect(rows).toHaveLength(6);
    for (const row of [rows[1]!, rows[2]!, rows[3]!]) expect(shown(row)![1]).toEqual({ json, name: "" });
  });

  it("is not offered for a line whose start has left the buffer", () => {
    useProject.setState({ settings: { console: { overrideBuffer: true, bufferKb: 16 } } as never });
    const objects = '{"id":1},'.repeat(MAX_LINE_LENGTH / 3);
    const rows = setup(["stdout", `[${objects}{"id":2}]\n{"id":3}\n`]);
    const output = [...rows].filter((row) => !row.querySelector("textarea"));
    expect(output.length).toBeGreaterThan(1);
    expect(output[0]!.textContent).toContain('{"id":1}');
    expect(jsonItem(output[0]!)).toBeUndefined();
    expect(jsonItem(output[output.length - 2]!)).toBeUndefined();
    expect(shown(output[output.length - 1]!)![1]).toEqual({ json: '{"id":3}', name: "" });
  });

  it("shows the text of an evaluated string, not its literal", () => {
    const rows = setup(["input", "> body\n"], ["result", `'{"path": "C:\\\\\\\\tmp", "text": "a\\\\nb"}'\n`]);
    expect(rows[1]!.textContent).toBe(`'{"path": "C:\\\\\\\\tmp", "text": "a\\\\nb"}'\n`);
    expect(shown(rows[1]!)![1]).toEqual({ json: String.raw`{"path": "C:\\tmp", "text": "a\nb"}`, name: "" });
    // The selected part still has the debugger's escapes.
    select(rows[1]!, 1, rows[1]!.textContent.length - 2);
    expect(shown(rows[1]!)![1]).toEqual({ json: String.raw`{"path": "C:\\tmp", "text": "a\nb"}`, name: "" });
  });

  it("joins the rows of a result with line breaks, whichever is clicked", () => {
    const json = JSON.stringify({ items: [{ id: 1 }, { id: 2 }] }, null, 2);
    const rows = setup(["result", `'${json}'\n`], ["result", `'{"next":1}'\n`], ["stdout", `${json}\n`]);
    const last = json.split("\n").length;
    for (const row of [rows[0]!, rows[3]!, rows[last - 1]!]) expect(shown(row)![1]).toEqual({ json, name: "" });
    expect(shown(rows[last]!)![1]).toEqual({ json: '{"next":1}', name: "" });
    // Lines of program output stay separate.
    expect(jsonItem(rows[last + 1]!)).toBeUndefined();
  });

  it("is not offered for a result whose first rows have left the buffer", () => {
    useProject.setState({ settings: { console: { overrideBuffer: true, bufferKb: 16 } } as never });
    const items = Array.from({ length: 3000 }, (_, id) => ({ id }));
    const json = `[\n${items.map((i) => JSON.stringify(i)).join(",\n")}\n]`;
    const rows = setup(["result", `'${json}'\n`]);
    expect(rows[0]!.textContent).toMatch(/^\{"id":\d+\},\n$/);
    expect(jsonItem(rows[0]!)).toBeUndefined();
  });
});

describe("findResultJson", () => {
  const json = String.raw`{"path":"C:\\new","quote":"\"","n":1}`;
  const found = { json, prefix: "" };
  const escaped = json.replace(/["\\]/g, "\\$&");

  it.each([
    ["java-debug, nothing escaped", `"${json}"`],
    ["Delve, LLDB and rdbg", `"${escaped}"`],
    ["debugpy and js-debug", `'${json.replaceAll("\\", "\\\\")}'`],
  ])("reads the string literal of %s", (_, literal) => {
    expect(findResultJson(`${literal}\n`)).toEqual(found);
  });

  it("reads js-debug's backtick literal of a text with both quotes", () => {
    expect(findResultJson('`{"name":"it\'s"}`\n')).toEqual({ json: '{"name":"it\'s"}', prefix: "" });
  });

  it("reads JSON that json.dumps(indent=2) broke into lines", () => {
    expect(findResultJson(`'{\\n  "id": 1\\n}'\n`)).toEqual({ json: '{\n  "id": 1\n}', prefix: "" });
  });

  it("reads text around the JSON of a result, and a result that is no string", () => {
    expect(findResultJson(`'body: {"id":1}'\n`)).toEqual({ json: '{"id":1}', prefix: "body" });
    expect(findResultJson('{"id":1}\n')).toEqual({ json: '{"id":1}', prefix: "" });
  });

  it("finds nothing in a Python dict, a plain string or a literal the adapter cut short", () => {
    for (const text of ["{'id': 1}", "'text'", '"', `'{"id": 1, "list": [1, ...`, `"{\\"id\\":1..."`])
      expect(findResultJson(text)).toBeNull();
  });

  it("reads Python bytes, unless they hold bytes outside ASCII", () => {
    expect(findResultJson(`b'${json.replaceAll("\\", "\\\\")}'`)).toEqual(found);
    expect(findResultJson(String.raw`b'{"name": "caf\xc3\xa9"}'`)).toBeNull();
    expect(findResultJson(String.raw`b'{"path": "C:\\\\xampp"}'`)).toEqual({
      json: String.raw`{"path": "C:\\xampp"}`,
      prefix: "",
    });
  });

  it("does not take a string inside a list, which is escaped and may be shortened", () => {
    expect(findResultJson(String.raw`['{"path": "C:\\\\tmp"}']`)).toBeNull();
    expect(findResultJson(`['{"id": 1, "text": "xx...xx"}']`)).toBeNull();
  });

  it("reads the text of a C pointer and of a Java object", () => {
    expect(findResultJson(`0x100003f5c "${escaped}"`)).toEqual(found);
    expect(findResultJson(`ObjectNode@57 "${json}"`)).toEqual(found);
  });

  it("does not take a string the debugger left the middle out of", () => {
    const long = (middle: string) => `'{"image": "${"x".repeat(40_000)}${middle}${"y".repeat(40_000)}"}'`;
    expect(findResultJson(long("..."))).toBeNull();
    expect(findResultJson(long("…"))).toBeNull();
    expect(findResultJson(long(""))).not.toBeNull();
    // java-debug, which shortens nothing.
    expect(findResultJson(`"${long("...").slice(1, -1)}"`)).not.toBeNull();
    expect(findResultJson(`'{"text": "wait..."}'`)).toEqual({ json: '{"text": "wait..."}', prefix: "" });
  });
});
