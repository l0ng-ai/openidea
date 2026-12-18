import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerActions } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { applyKeymapSettings, defaultPreset, installKeyboardDispatcher, presetBindings } from "@/platform/keymap";
import { diffPair, useDuplicates } from "./duplicates";
import { activate } from "./index";

const CONTEXT = ["projectOpen", "vcsAvailable", "editorTextFocus", "toolWindowFocus", "activeToolWindow"];
const mocks = vi.hoisted(() => ({ compareTexts: vi.fn(), showDiff: vi.fn(), duplicateLine: vi.fn() }));

const fragment = (name: string, line: number) => ({
  path: `/p/${name}`,
  relPath: name,
  range: { start: { line, col: 0 }, end: { line: line + 2, col: 1 } },
  text: `${name}\n}`,
});
const a = fragment("a.go", 4);
const b = fragment("b.go", 8);
let disposers: Array<() => void> = [];

beforeEach(() => {
  vi.clearAllMocks();
  disposers = [
    activate(),
    // The other claimants of ⌘D / Ctrl+D, with `when` and `keyWhen` as they ship.
    registerActions([
      {
        id: "vcs.showDiff",
        title: "Show Diff",
        when: "vcsAvailable",
        keyWhen:
          "!editorTextFocus && !diffEditorFocus && !embeddedEditorFocus && !vcsLogChangesFocus && !vcsLogRevisionFocus",
        run: mocks.showDiff,
      },
      { id: "code.duplicateLine", title: "Duplicate Line", when: "editorTextFocus", run: mocks.duplicateLine },
      { id: "diff.compareTexts", title: "Compare Texts", hidden: true, run: ({ arg }) => mocks.compareTexts(arg) },
    ]),
    installKeyboardDispatcher(window),
  ];
  setContext("projectOpen", true);
  setContext("vcsAvailable", true);
  useDuplicates.setState({
    report: {
      groups: [{ tokens: 70, lines: 2, language: "go", fragments: [a, b] }],
      files: 2,
      tokens: 140,
      truncated: false,
      cancelled: false,
      elapsedMs: 1,
    },
    selected: 0,
    fragment: null,
  });
});

afterEach(() => {
  disposers.forEach((dispose) => dispose());
  CONTEXT.forEach(clearContext);
  applyKeymapSettings(defaultPreset(), {});
  useDuplicates.setState({ report: null, selected: null, fragment: null });
});

const press = async (binding: string) => {
  const meta = binding.startsWith("Meta+");
  window.dispatchEvent(
    new KeyboardEvent("keydown", { code: "KeyD", key: "d", metaKey: meta, ctrlKey: !meta, bubbles: true }),
  );
  await new Promise((resolve) => setTimeout(resolve));
};

describe.each(["intellij-macos", "intellij-windows"])("Show Diff shortcut in %s", (preset) => {
  const binding = () => presetBindings(preset, "analysis.duplicates.showDiff")[0]!;
  beforeEach(() => applyKeymapSettings(preset, {}));

  it("shares the Show Diff shortcut", () => {
    expect(presetBindings(preset, "analysis.duplicates.showDiff")).toEqual(presetBindings(preset, "vcs.showDiff"));
  });

  it("diffs the selected group in the Duplicates tool window instead of Git's Show Diff", async () => {
    setContext("toolWindowFocus", true);
    setContext("activeToolWindow", "duplicates");
    await press(binding());
    expect(mocks.compareTexts).toHaveBeenCalledOnce();
    expect(mocks.compareTexts.mock.lastCall![0]).toMatchObject({ left: { text: a.text }, right: { text: b.text } });
    expect(mocks.showDiff).not.toHaveBeenCalled();
  });

  it("does nothing there when the selected group can't be compared", async () => {
    setContext("toolWindowFocus", true);
    setContext("activeToolWindow", "duplicates");
    useDuplicates.setState({ selected: null });
    await press(binding());
    expect(mocks.compareTexts).not.toHaveBeenCalled();
    expect(mocks.showDiff).not.toHaveBeenCalled();
  });

  it("leaves the shortcut to Show Diff and Duplicate Line elsewhere", async () => {
    setContext("toolWindowFocus", true);
    setContext("activeToolWindow", "commit");
    await press(binding());
    expect(mocks.showDiff).toHaveBeenCalledOnce();
    clearContext("toolWindowFocus");
    clearContext("activeToolWindow");
    setContext("editorTextFocus", true);
    await press(binding());
    expect(mocks.duplicateLine).toHaveBeenCalledOnce();
    expect(mocks.compareTexts).not.toHaveBeenCalled();
  });
});

describe("diffPair", () => {
  const c = fragment("c.go", 12);
  const g = { tokens: 70, lines: 2, language: "go" as const, fragments: [a, b, c] };
  it("pairs a fragment with the group's first, the first two otherwise", () => {
    expect(diffPair(g, null)).toEqual([a, b]);
    expect(diffPair(g, 0)).toEqual([a, b]);
    expect(diffPair(g, 2)).toEqual([a, c]);
  });
  it("has nothing to compare for a missing group, a lone fragment or an unknown index", () => {
    expect(diffPair(undefined, null)).toBeNull();
    expect(diffPair({ ...g, fragments: [a] }, null)).toBeNull();
    expect(diffPair(g, 3)).toBeNull();
  });
});
