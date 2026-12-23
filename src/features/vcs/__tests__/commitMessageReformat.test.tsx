import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { getAction, isActionEnabled } from "@/platform/actions";
import { getContext, setContext } from "@/platform/context";
import { installKeyboardDispatcher, PRESETS, useKeymap } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { registerVcsActions } from "../actions";
import { CommitMessageField, type CommitRunner } from "../CommitView";
import { reformatCommitMessage } from "../commitMessageReformat";
import { useCommit } from "../commitStore";
import { useVcs } from "../store";

const runnerOf = (): CommitRunner => ({
  emptyError: false,
  canCommit: true,
  canPush: true,
  run: vi.fn(async () => {}),
});

const contentOf = () => {
  const el = document.querySelector<HTMLElement>('[aria-label="Commit message"]');
  if (!el) throw new Error("message field not rendered");
  return el;
};

const viewOf = (): EditorView => {
  const view = EditorView.findFromDOM(contentOf());
  if (!view) throw new Error("message field is not an editor");
  return view;
};

describe("reformatCommitMessage", () => {
  it.each(Object.entries(PRESETS))("uses the Reformat Code shortcut in %s", (_name, preset) => {
    expect(preset["vcs.reformatCommitMessage"]).toEqual(preset["code.reformat"]);
  });

  it("re-wraps body paragraphs at word boundaries while keeping subject and blank lines", () => {
    const input = [
      "Subject line that is deliberately longer than thirty characters",
      "",
      "This is a long first paragraph that should be wrapped cleanly at word boundaries.",
      "",
      "Short start",
      "continues on the next line and should be reflowed together into lines under the limit.",
    ].join("\n");

    const out = reformatCommitMessage(input, 30);
    const lines = out.split("\n");
    expect(lines[0]).toBe("Subject line that is deliberately longer than thirty characters");
    expect(lines[1]).toBe("");
    for (const line of lines.slice(1)) {
      expect(line.length).toBeLessThanOrEqual(30);
    }
    expect(out).toBe(
      [
        "Subject line that is deliberately longer than thirty characters",
        "",
        "This is a long first paragraph",
        "that should be wrapped cleanly",
        "at word boundaries.",
        "",
        "Short start continues on the",
        "next line and should be",
        "reflowed together into lines",
        "under the limit.",
      ].join("\n"),
    );
  });

  it("leaves a single overlong word intact on its own line", () => {
    const url = "https://example.com/very/long/path/without/any/spaces/at/all";
    const input = `Subject\n\nSee ${url} for details about the problem.`;
    const out = reformatCommitMessage(input, 25);
    expect(out).toBe(`Subject\n\nSee\n${url}\nfor details about the\nproblem.`);
  });

  it("leaves list items, indented blocks, quotes, and hyphenated trailers untouched", () => {
    const input = [
      "Subject",
      "",
      "Intro paragraph that needs to wrap nicely at the configured right margin.",
      "- Bullet item that is intentionally kept on a single long line without wrapping",
      "1. Numbered item that is also left untouched as written",
      "  indented code block line that exceeds thirty characters easily",
      "> quoted text line that exceeds thirty characters easily",
      "Co-authored-by: Very Long Contributor Name <contributor@example.com>",
      "Signed-off-by: Another Contributor <another@example.com>",
    ].join("\n");

    const out = reformatCommitMessage(input, 30);
    expect(out).toBe(
      [
        "Subject",
        "",
        "Intro paragraph that needs to",
        "wrap nicely at the configured",
        "right margin.",
        "- Bullet item that is intentionally kept on a single long line without wrapping",
        "1. Numbered item that is also left untouched as written",
        "  indented code block line that exceeds thirty characters easily",
        "> quoted text line that exceeds thirty characters easily",
        "Co-authored-by: Very Long Contributor Name <contributor@example.com>",
        "Signed-off-by: Another Contributor <another@example.com>",
      ].join("\n"),
    );
  });

  it("leaves fenced code blocks untouched and wraps the text around them", () => {
    const code = [
      "```sh",
      "pnpm install",
      "pnpm vitest run src/features/vcs --reporter verbose",
      "",
      "echo done",
      "```",
    ];
    const input = ["Subject", "", "Run these two commands to try it:", ...code, "Then open the Commit tool window."];
    expect(reformatCommitMessage(input.join("\n"), 30)).toBe(
      ["Subject", "", "Run these two commands to try", "it:", ...code, "Then open the Commit tool", "window."].join(
        "\n",
      ),
    );
  });

  it("ends a code fence only at a matching closing line", () => {
    const code = ["~~~~", "~~~", "```", "a", "b", "~~~~ x", "c", "~~~~~"];
    const input = ["Subject", "", ...code, "one", "two", "```inline``` three", "four"];
    expect(reformatCommitMessage(input.join("\n"), 72)).toBe(
      ["Subject", "", ...code, "one two ```inline``` three four"].join("\n"),
    );
  });

  it("keeps git trailers, including BREAKING CHANGE and Closes #n, in their footer block", () => {
    const trailers = [
      "BREAKING CHANGE: the order book no longer accepts negative quantities at all",
      "Fixes: #12",
      "Refs: https://example.com/a/very/long/reference/to/a/design/document",
      "Closes #8325",
      "Signed-off-by: Alice Smith <alice@example.com>",
    ];
    const input = ["Subject", "", "A paragraph that needs wrapping right above the trailer block", ...trailers].join(
      "\n",
    );

    expect(reformatCommitMessage(input, 30)).toBe(
      ["Subject", "", "A paragraph that needs", "wrapping right above the", "trailer block", ...trailers].join("\n"),
    );
  });

  it("returns single-line messages unchanged", () => {
    expect(reformatCommitMessage("Only a subject line that is very long", 20)).toBe(
      "Only a subject line that is very long",
    );
  });
});

const setCommitSettings = (commit: Record<string, unknown>) => {
  useProject.setState({ settings: { vcs: { commit } } as never });
};

describe("Reformat Commit Message action & quick-fix (#8325)", () => {
  const originalSettings = useProject.getState().settings;
  let disposeActions: (() => void) | null = null;
  let disposeKeymap: (() => void) | null = null;

  beforeEach(() => {
    localStorage.clear();
    useVcs.setState({ available: true, root: "/p", repo: "/p", roots: ["/p"], status: [] });
    useCommit.setState({ message: "", amend: false, amendPreview: null, author: "" });
    setContext("vcsAvailable", true);
    setContext("commitMessageFocus", false);
    useKeymap.setState({ preset: "intellij-macos", overrides: {} });
    setCommitSettings({ limitBody: true, bodyLimit: 30, wrapAtMargin: false });
    disposeActions = registerVcsActions();
    disposeKeymap = installKeyboardDispatcher(window);
  });

  afterEach(() => {
    disposeKeymap?.();
    disposeKeymap = null;
    disposeActions?.();
    disposeActions = null;
    setContext("commitMessageFocus", false);
    useProject.setState({ settings: originalSettings });
  });

  it("is enabled in Find Action only when Limit body line is on", () => {
    const action = getAction("vcs.reformatCommitMessage");
    expect(action).toBeDefined();
    expect(action?.title).toBe("Reformat Commit Message");
    expect(isActionEnabled(action!, getContext())).toBe(true);

    setCommitSettings({ limitBody: false, bodyLimit: 30, wrapAtMargin: false });
    expect(isActionEnabled(action!, getContext())).toBe(false);
  });

  it("runs via the Reformat Code shortcut when focused and restores on a single Undo", () => {
    const original = "Subject\n\nThis body line is definitely much longer than thirty characters wide.";
    useCommit.setState({
      message: original,
    });
    setCommitSettings({ limitBody: true, bodyLimit: 30, wrapAtMargin: true });

    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();
    act(() => view.focus());
    expect(getContext().commitMessageFocus).toBe(true);

    fireEvent.keyDown(view.contentDOM, { key: "l", code: "KeyL", metaKey: true, altKey: true });

    const formatted = "Subject\n\nThis body line is definitely\nmuch longer than thirty\ncharacters wide.";
    expect(useCommit.getState().message).toBe(formatted);
    expect(view.state.doc.toString()).toBe(formatted);

    // One Undo restores the exact pre-reformat message even with wrapAtMargin enabled.
    act(() => {
      undo(view);
    });
    expect(view.state.doc.toString()).toBe(original);
    expect(useCommit.getState().message).toBe(original);
  });

  it("offers a Reformat quick-fix on the body line length inspection", () => {
    const original = "Subject\n\nThis body line is definitely much longer than thirty characters wide.";
    useCommit.setState({ message: original });

    render(<CommitMessageField runner={runnerOf()} />);
    const button = screen.getByRole("button", { name: "Reformat" });
    fireEvent.click(button);

    expect(useCommit.getState().message).toBe(
      "Subject\n\nThis body line is definitely\nmuch longer than thirty\ncharacters wide.",
    );
    expect(screen.queryByRole("button", { name: "Reformat" })).toBeNull();
  });
});
