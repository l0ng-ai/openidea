import { afterEach, expect, it, vi } from "vitest";
import { initialFocusTarget, installInitialFocus } from "./initialFocus";

let uninstall: (() => void) | undefined;
afterEach(() => {
  uninstall?.();
  uninstall = undefined;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

const install = (warn = vi.fn()) => {
  uninstall = installInitialFocus(window, warn);
  return warn;
};
/** Lets the mutation observer and microtasks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function add(html: string): HTMLElement {
  const holder = document.createElement("div");
  holder.innerHTML = html;
  document.body.append(holder);
  return holder;
}

it("focuses the window's content once it has loaded, not before", async () => {
  install();
  expect(document.activeElement).toBe(document.body);
  add('<div role="status">Loading…</div>');
  await settle();
  expect(document.activeElement).toBe(document.body);

  add('<div data-autofocus tabindex="-1" id="target"></div>');
  await settle();
  expect(document.activeElement?.id).toBe("target");
});

it("prefers the window's data-autofocus target over a tree or an editor before it", () => {
  add('<div class="cm-content" contenteditable="true"></div><div role="tree" tabindex="0"></div>');
  add('<input data-autofocus id="search">');
  install();
  expect(document.activeElement?.id).toBe("search");
});

it("falls back to a tree, then to editor text, when the window marks nothing", () => {
  add('<div class="cm-content" contenteditable="true" id="text"></div><div role="tree" tabindex="0" id="tree"></div>');
  expect(initialFocusTarget(document)?.id).toBe("tree");
  document.getElementById("tree")!.remove();
  expect(initialFocusTarget(document)?.id).toBe("text");
});

it("skips hidden and inert content", () => {
  add(
    '<div hidden><div data-autofocus tabindex="-1"></div></div><div inert><div role="tree" tabindex="0"></div></div>',
  );
  add('<div role="listbox" tabindex="0" id="list"></div>');
  expect(initialFocusTarget(document)?.id).toBe("list");
});

it("keeps focus restoration pending until a delayed replacement accepts it", async () => {
  const host = add(
    '<div data-autofocus tabindex="-1" id="host"><div class="cm-content" contenteditable="true" id="old"></div></div>',
  );
  install();
  (host.querySelector("#old") as HTMLElement).focus();
  host.innerHTML = "";
  await settle();
  expect(document.activeElement).toBe(document.body);

  host.innerHTML = '<div class="cm-content" contenteditable="true" id="replacement"></div>';
  await settle();
  expect(document.activeElement?.id).toBe("replacement");
});

it("tries fallback candidates when the first is disabled or CSS-hidden", async () => {
  install();
  add(
    '<button data-autofocus disabled id="disabled"></button><div data-autofocus tabindex="-1" id="css-hidden" style="display:none"></div><div role="tree" tabindex="0" id="tree"></div>',
  );
  await settle();
  expect(document.activeElement?.id).toBe("tree");
});

it("never takes focus from what has it", async () => {
  const holder = add('<input id="typed">');
  (holder.querySelector("#typed") as HTMLInputElement).focus();
  install();
  add('<div data-autofocus tabindex="-1"></div>');
  await settle();
  expect(document.activeElement?.id).toBe("typed");
});

it("focuses the replacement when the focused content is removed (the window's next diff)", async () => {
  const host = add(
    '<div data-autofocus tabindex="-1" id="host"><div class="cm-content" contenteditable="true" id="old"></div></div>',
  );
  install();
  (host.querySelector("#old") as HTMLElement).focus();
  host.querySelector("#old")!.remove();
  await settle();
  await settle();
  expect(document.activeElement?.id).toBe("host");
});

it("leaves focus alone after a click on empty space", async () => {
  add('<div data-autofocus tabindex="-1" id="host"></div><div id="gap"></div>');
  install();
  expect(document.activeElement?.id).toBe("host");
  document.getElementById("gap")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  (document.activeElement as HTMLElement).blur();
  add("<span>later content</span>");
  await settle();
  await settle();
  expect(document.activeElement).toBe(document.body);
});

it("stops waiting once the user does something", async () => {
  install();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
  add('<div data-autofocus tabindex="-1"></div>');
  await settle();
  expect(document.activeElement).toBe(document.body);
});

it("warns about a window that never offers anything to focus", () => {
  vi.useFakeTimers();
  const warn = install();
  add("<p>nothing focusable</p>");
  vi.advanceTimersByTime(15_000);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("data-autofocus"));
});
