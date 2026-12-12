import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clipboard = vi.hoisted(() => ({ text: "", written: [] as string[] }));
vi.mock("@/platform/clipboard", () => ({
  writeClipboardText: async (text: string) => void clipboard.written.push(text),
  readClipboardPlainText: async () => clipboard.text,
}));

import { hideContextMenu, selectableText, showContextMenu, useContextMenuStore } from "@/ui";
import { installBrowserGuards } from "./browserGuards";

let dispose: () => void;

beforeEach(() => {
  dispose = installBrowserGuards({ blockReload: false });
});

afterEach(() => {
  dispose();
  hideContextMenu();
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
});

function rightClick(el: Element) {
  const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 6 });
  el.dispatchEvent(e);
  return e;
}

describe("browser guards: context menu", () => {
  it("never shows the native menu, and nothing on chrome", () => {
    document.body.innerHTML = `<button id="b">Run</button>`;
    const e = rightClick(document.getElementById("b")!);
    expect(e.defaultPrevented).toBe(true);
    expect(useContextMenuStore.getState().menu).toBeNull();
  });

  it("shows Copy on selectable read-only text (issue #36)", () => {
    document.body.innerHTML = `<div class="${selectableText}"><p id="p">Hello</p></div>`;
    const range = document.createRange();
    range.selectNodeContents(document.getElementById("p")!);
    window.getSelection()!.addRange(range);
    const e = rightClick(document.getElementById("p")!);
    expect(e.defaultPrevented).toBe(true);
    const menu = useContextMenuStore.getState().menu;
    expect(menu).toMatchObject({ x: 5, y: 6 });
    expect(menu!.items[0]).toMatchObject({ label: "Copy", disabled: false });
  });

  it("offers Cut, Copy, Paste and Select All in a text field (#7570)", async () => {
    document.body.innerHTML = `<input id="i" value="hello world">`;
    const input = document.getElementById("i") as HTMLInputElement;
    input.setSelectionRange(0, 5);
    const exec = vi.fn(() => true);
    document.execCommand = exec;
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} }, configurable: true });
    rightClick(input);
    const items = () => useContextMenuStore.getState().menu!.items;
    expect(items().map((i) => ("label" in i ? i.label : i.kind))).toEqual([
      "Cut",
      "Copy",
      "Paste",
      "separator",
      "Select All",
    ]);
    expect(items().filter((i) => "disabled" in i && i.disabled)).toEqual([]);
    const run = (label: string) =>
      (items().find((i) => "label" in i && i.label === label) as { run: () => void }).run();
    clipboard.written = [];
    run("Copy");
    await vi.waitFor(() => expect(clipboard.written).toEqual(["hello"]));
    run("Cut");
    expect(exec).toHaveBeenCalledWith("cut");
    expect(document.activeElement).toBe(input);
    clipboard.text = "a\r\nb";
    run("Paste");
    await vi.waitFor(() => expect(exec).toHaveBeenCalledWith("insertText", false, "a\nb"));
    expect(document.activeElement).toBe(input);
    run("Select All");
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 11]);
  });

  it("cuts the selection it copies, before focus can move to another field", async () => {
    const edits: string[][] = [];
    const exec = vi.fn((command: string) => (edits.push([command, document.activeElement!.id]), true));
    document.execCommand = exec;
    document.body.innerHTML = `<input id="i" value="hello world"><input id="j" value="other text">`;
    const input = document.getElementById("i") as HTMLInputElement;
    const other = document.getElementById("j") as HTMLInputElement;
    const cut = () => {
      hideContextMenu();
      rightClick(input);
      const item = useContextMenuStore.getState().menu!.items.find((i) => "label" in i && i.label === "Cut");
      (item as { run: () => void }).run();
    };
    input.setSelectionRange(0, 5);
    cut();
    other.focus();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(edits).toEqual([["cut", "i"]]);

    exec.mockClear();
    input.setSelectionRange(0, 5);
    rightClick(input);
    input.remove();
    other.focus();
    other.setSelectionRange(0, 5);
    (
      useContextMenuStore.getState().menu!.items.find((i) => "label" in i && i.label === "Cut") as { run: () => void }
    ).run();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(exec).not.toHaveBeenCalled();
  });

  it("offers only what a read-only, password or empty field allows", () => {
    const disabled = (html: string) => {
      hideContextMenu();
      document.body.innerHTML = html;
      rightClick(document.getElementById("i")!);
      return useContextMenuStore
        .getState()
        .menu!.items.filter((i) => "disabled" in i && i.disabled)
        .map((i) => ("label" in i ? i.label : ""));
    };
    expect(disabled(`<input id="i" value="text" readonly>`)).toEqual(["Cut", "Copy", "Paste"]);
    expect(disabled(`<textarea id="i"></textarea>`)).toEqual(["Cut", "Copy", "Select All"]);
    const pw = `<input id="i" type="password" value="secret">`;
    document.body.innerHTML = pw;
    (document.getElementById("i") as HTMLInputElement).select();
    rightClick(document.getElementById("i")!);
    expect(
      useContextMenuStore
        .getState()
        .menu!.items.filter((i) => "disabled" in i && i.disabled)
        .map((i) => ("label" in i ? i.label : "")),
    ).toEqual(["Cut", "Copy"]);
    hideContextMenu();
    document.body.innerHTML = `<input id="i" type="checkbox">`;
    rightClick(document.getElementById("i")!);
    expect(useContextMenuStore.getState().menu).toBeNull();
  });

  it("keeps a component's own context menu", () => {
    document.body.innerHTML = `<div class="${selectableText}"><p id="p">Hello</p></div>`;
    const p = document.getElementById("p")!;
    p.addEventListener("contextmenu", (e) => showContextMenu(e, [{ label: "Own" }]));
    rightClick(p);
    expect(useContextMenuStore.getState().menu!.items[0]).toMatchObject({ label: "Own" });
  });

  it("keeps out when a handler already prevented the default", () => {
    document.body.innerHTML = `<div class="${selectableText}"><p id="p">Hello</p></div>`;
    const p = document.getElementById("p")!;
    p.addEventListener("contextmenu", (e) => e.preventDefault());
    rightClick(p);
    expect(useContextMenuStore.getState().menu).toBeNull();
  });

  it("blocks browser shortcuts by typed letter", () => {
    const press = (init: KeyboardEventInit) => {
      const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(press({ key: "p", code: "KeyR", ctrlKey: true })).toBe(true);
    expect(press({ key: "l", code: "KeyP", ctrlKey: true })).toBe(false);
  });
});
