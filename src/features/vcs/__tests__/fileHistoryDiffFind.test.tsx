import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import type { EditorInput } from "@/workbench/contributions";
import { registerAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { DiffEditor } from "../DiffEditor";

afterEach(cleanup);

const input = {
  kind: "diff",
  key: "diff:file-history",
  data: {
    path: "",
    left: { type: "text", text: "one\ntwo", label: "before", editable: false },
    right: { type: "text", text: "one\n2", label: "after", editable: false },
  },
} as unknown as EditorInput;

const focusedDiffText = () =>
  [...document.querySelectorAll<HTMLElement>(".cm-mergeViewEditor .cm-content")].find((el) =>
    el.closest("[data-git-log]"),
  )!;

it("keeps Ctrl+F in a Git log diff on the diff's Find instead of Go to Hash/Branch/Tag", async () => {
  const keymapState = useKeymap.getState();
  useKeymap.setState({ preset: "intellij-windows", overrides: {}, extensions: {} });
  const run = vi.fn();
  // The log's Go to Hash/Branch/Tag: bound to Ctrl+F, and its keyWhen matches the log's focus.
  const unregister = registerAction({
    id: "t.log.goToRef",
    title: "Go to Hash/Branch/Tag",
    when: "vcsAvailable || vcsLogFocus",
    keyWhen: "vcsLogFocus",
    run,
  });
  useKeymap.setState({ overrides: { ...useKeymap.getState().overrides, "t.log.goToRef": ["Ctrl+F"] } });
  const uninstall = installKeyboardDispatcher(window);
  setContext("vcsLogFocus", true);

  render(
    <div data-git-log>
      <DiffEditor input={input} />
    </div>,
  );
  await waitFor(() => expect(focusedDiffText()).toBeTruthy());

  const target = focusedDiffText();
  target.dispatchEvent(
    new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true }),
  );

  expect(run).not.toHaveBeenCalled();
  await waitFor(() => expect(document.querySelector('[class*="findRow"]')).toBeTruthy());

  uninstall();
  unregister();
  setContext("vcsLogFocus", false);
  useKeymap.setState({
    preset: keymapState.preset,
    overrides: keymapState.overrides,
    extensions: keymapState.extensions,
  });
});
