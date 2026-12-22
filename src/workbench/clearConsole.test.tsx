import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executeAction } from "@/platform/actions";
import { parseIdeaKeymap } from "@/platform/ideaKeymap";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { installClearConsoleAction, useClearableConsole } from "./clearConsole";

function Console({ name, onClear }: { name: string; onClear?: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useClearableConsole(ref, onClear);
  return (
    <div ref={ref} aria-label={name} tabIndex={0}>
      <input aria-label={`${name} input`} />
    </div>
  );
}

const initial = useKeymap.getState();
let disposers: Array<() => void> = [];
beforeEach(() => {
  disposers = [installClearConsoleAction(), installKeyboardDispatcher()];
  useKeymap.setState({ overrides: { "console.clearAll": ["Alt+D"] } });
});
afterEach(() => {
  disposers.forEach((d) => d());
  useKeymap.setState({ overrides: initial.overrides });
});

const press = () => fireEvent.keyDown(document.activeElement!, { key: "d", code: "KeyD", altKey: true });
const focus = (name: string) => act(() => screen.getByLabelText(name).focus());

it("clears only the console with the focus", () => {
  const first = vi.fn();
  const second = vi.fn();
  const { unmount } = render(
    <>
      <textarea aria-label="editor" />
      <Console name="first" onClear={first} />
      <Console name="second" onClear={second} />
      <Console name="read-only" />
    </>,
  );
  for (const elsewhere of ["editor", "read-only"]) {
    focus(elsewhere);
    press();
  }
  expect(first).not.toHaveBeenCalled();
  expect(second).not.toHaveBeenCalled();

  focus("second");
  press();
  focus("second input");
  press();
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledTimes(2);

  unmount();
  void executeAction("console.clearAll");
  expect(second).toHaveBeenCalledTimes(2);
});

it("takes the shortcut of IDEA's console action from an imported keymap", () => {
  const { overrides, unknownActions } = parseIdeaKeymap(
    '<keymap name="Mine" parent="Eclipse"><action id="ConsoleView.ClearAll"><keyboard-shortcut first-keystroke="alt d"/></action></keymap>',
  );
  expect(unknownActions).toEqual([]);
  expect(overrides).toEqual({ "console.clearAll": ["Alt+D"] });
});
