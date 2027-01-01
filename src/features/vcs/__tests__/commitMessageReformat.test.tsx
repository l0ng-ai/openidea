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

  it("keeps author trailers without a space after the colon on their own lines", () => {
    const message =
      "Subject\n\nCo-authored-by:Alice Example <alice@example.org>\nacked-by:Bea Example <bea@example.org>";
    expect(reformatCommitMessage(message, 30)).toBe(message);
    expect(reformatCommitMessage(message, 120)).toBe(message);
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

  it.each([
    ["numbered links", ["[1] https://example.com/issues/1", "[2] https://example.com/issues/2"]],
    ["link definitions", ["[1]: https://example.com/a", "[design doc]: <https://example.com/b>"]],
    ["relative link definitions", ["[guide]: ./docs/guide.md", '[api]: <../api/index.md> "API"']],
    ["short numbered notes", ["[1] The first note", "[2] The second note"]],
    ["footnotes", ["[^1]: The first footnote", "[^2]: The second footnote"]],
    [
      "link definitions with titles",
      ['[1]: https://example.com/a "The first page"', "[2]: https://example.com/b (Second)"],
    ],
    ["table without outer pipes", ["Case | After", "--- | ---:", "warm | 10 ms", "cold | 20 ms"]],
    ["table rows", ["| Case | Before | After |", "| --- | ---: | ---: |", "| cold start | 1.2 s | 0.4 s |"]],
    [
      "cherry-pick lines",
      [
        "(cherry picked from commit 0123456789abcdef0123456789abcdef01234567)",
        "(cherry picked from commit 89abcdef0123456789abcdef0123456789abcdef)",
      ],
    ],
  ])("leaves %s on their own lines", (_name, block) => {
    const input = ["Subject", "", "A paragraph that needs wrapping above the block", "", ...block].join("\n");
    expect(reformatCommitMessage(input, 30)).toBe(
      ["Subject", "", "A paragraph that needs", "wrapping above the block", "", ...block].join("\n"),
    );
    expect(reformatCommitMessage(["Subject", "", ...block].join("\n"), 200)).toBe(["Subject", "", ...block].join("\n"));
  });

  it("still reflows prose containing pipes outside a table", () => {
    const text = "Subject\n\nRun a | b\nthen c | d\nName | Count\n:--- | ---:\nmain | 2\nMore\ntext";
    expect(reformatCommitMessage(text, 72)).toBe(
      "Subject\n\nRun a | b then c | d\nName | Count\n:--- | ---:\nmain | 2\nMore text",
    );
  });

  it("leaves links and table rows right below a paragraph alone", () => {
    const block = [
      "[1] https://example.com/issues/1",
      "| a | b |",
      "| 1 | 2 |",
      "(cherry picked from commit 0123456789abcdef)",
    ];
    const input = ["Subject", "", "See the", "links:", ...block].join("\n");
    expect(reformatCommitMessage(input, 30)).toBe(["Subject", "", "See the links:", ...block].join("\n"));
  });

  it("re-wraps each numbered note on its own", () => {
    const input = ["Subject", "", "[1] The first note is wrapped", "onto a second line", "[2] Second", "[3] Third"];
    expect(reformatCommitMessage(input.join("\n"), 72)).toBe(
      ["Subject", "", "[1] The first note is wrapped onto a second line", "[2] Second", "[3] Third"].join("\n"),
    );
    expect(reformatCommitMessage(input.join("\n"), 20)).toBe(
      ["Subject", "", "[1] The first note", "is wrapped onto a", "second line", "[2] Second", "[3] Third"].join("\n"),
    );
  });

  it.each([
    "The design is explained in [1] https://example.com/x and was approved by the team",
    "The design is explained in [1] https://example.com/x",
    "[1] https://example.com/abc is the doc that explains it",
    "The design is explained in the [design doc] https://example.com/x",
    "[1] This note supersedes [2] and the older design",
    "[1]: https://example.com/x describes the whole design in many words",
  ])("wraps and joins again: %s", (body) => {
    const narrow = reformatCommitMessage(`Subject\n\n${body}`, 28);
    expect(narrow.split("\n").length).toBeGreaterThan(3);
    expect(reformatCommitMessage(narrow, 200)).toBe(`Subject\n\n${body}`);
  });

  it("keeps two notes apart when the first one starts with an overlong link", () => {
    const input = "Subject\n\n[1] https://example.com/a/long/path/to/a/page explains it\n[2] Second note";
    const once = reformatCommitMessage(input, 30);
    expect(once).toBe("Subject\n\n[1]\nhttps://example.com/a/long/path/to/a/page\nexplains it\n[2] Second note");
    expect(reformatCommitMessage(once, 30)).toBe(once);
    expect(reformatCommitMessage(once, 200)).toBe(input);
  });

  it("keeps an overlong link right above a code fence", () => {
    const message = "Subject\n\n[1] https://example.com/a/long/path/to/a/page\n```\ncode\n```";
    expect(reformatCommitMessage(message, 30)).toBe(message);
  });

  it("wraps runs of bracketed words and citations within the limit", () => {
    const body = "Tested on [linux] [macos] [windows] [freebsd] and described in [1] [2] [3] [4] [5] [6] [7] [8]";
    for (const line of reformatCommitMessage(`Subject\n\n${body}`, 20).split("\n"))
      expect(line.length).toBeLessThanOrEqual(20);
  });

  it("still re-wraps prose with brackets, pipes and references in it", () => {
    const input = [
      "Subject",
      "",
      "The approach is described in",
      "[1] and [2], and",
      "[RFC] drafts",
      "|a| or |b|",
      "",
      "[WIP] flags",
      "stay prose",
      "",
      "(cherry picked from commit list)",
      "by hand",
    ].join("\n");
    expect(reformatCommitMessage(input, 200)).toBe(
      [
        "Subject",
        "",
        "The approach is described in [1] and [2], and [RFC] drafts |a| or |b|",
        "",
        "[WIP] flags stay prose",
        "",
        "(cherry picked from commit list) by hand",
      ].join("\n"),
    );
  });

  it.each([
    ["an issue number", "The parser drops the last row, see #1234 for the full report", 35],
    ["several issue numbers", "This covers the crashes from #12 #345 #6789 and the slow start", 34],
    ["a quote mark", "The check now accepts values that are > 10 and rejects the others", 38],
    ["a dash", "The cache is dropped on every save - it was stale after a rebase", 34],
    ["a year at the end of a sentence", "This has been broken since the summer of 2019. Nobody noticed it", 41],
  ])("never starts a wrapped line with %s", (_name, body, limit) => {
    const once = reformatCommitMessage(`Subject\n\n${body}`, limit);
    const lines = once.split("\n").slice(2);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line).not.toMatch(/^(?:[#>]|- |\d+\. )/);
      expect(line.length).toBeLessThanOrEqual(limit);
    }
    expect(lines.join(" ")).toBe(body);
    expect(reformatCommitMessage(once, limit)).toBe(once);
    expect(reformatCommitMessage(once, 200)).toBe(`Subject\n\n${body}`);
  });

  it("goes over the limit rather than start a line with an issue number", () => {
    const url = "https://example.com/a/long/path/to/a/page";
    expect(reformatCommitMessage(`Subject\n\nSee ${url} #1234 for details`, 30)).toBe(
      `Subject\n\nSee\n${url} #1234\nfor details`,
    );
    // A line that merely looks like a trailer is fine when nothing else fits.
    expect(reformatCommitMessage(`Subject\n\n${url} issue #1234`, 45)).toBe(`Subject\n\n${url}\nissue #1234`);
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
