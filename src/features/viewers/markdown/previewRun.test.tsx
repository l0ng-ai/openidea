import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorContributions, type EditorDocContext } from "@/editor/api";
import * as actions from "@/platform/actions";
import { useProject } from "@/platform/project";
import { registerMarkdownLiveSource, useLiveMarkdown } from "./live";
import { MarkdownEditor } from "./MarkdownEditor";
import { useMarkdownModes } from "./modes";

const path = "/p/docs/README.md";
const ctx: EditorDocContext = { doc: 1, path, language: "markdown", uiMode: null, readOnly: false };

describe("Markdown preview run button", () => {
  const disposers: Array<() => void> = [];
  let view: EditorView;

  beforeEach(() => {
    disposers.push(registerMarkdownLiveSource());
    const live = editorContributions().find((c) => c.id === "viewers.markdownLive")!;
    view = new EditorView({
      state: EditorState.create({
        doc: ["# Run", "```sh", "$ echo hi # note", "echo there", "```", "```python", "print(1)", "```"].join("\n"),
        extensions: [live.extensions(ctx)],
      }),
    });
    useProject.setState({
      project: { root: "/p", name: "p", settings: {}, trusted: true, isGit: false },
      settings: { languages: { markdown: { runCommands: true, commandDirectory: "project" } } } as never,
    });
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
  });

  afterEach(() => {
    cleanup();
    view.destroy();
    for (const dispose of disposers.splice(0).reverse()) dispose();
    useLiveMarkdown.setState({}, true);
    useProject.setState({ project: null, settings: null });
    vi.restoreAllMocks();
  });

  const open = () =>
    render(
      <MarkdownEditor path={path} tabId="t">
        <div />
      </MarkdownEditor>,
    );

  it("shows ▶ only on shell blocks and runs the block with parsed commands", async () => {
    const executed = vi.spyOn(actions, "executeAction").mockResolvedValue(true);
    open();
    const run = await screen.findByRole("button", { name: "Run in Terminal" });
    expect(screen.getAllByRole("button", { name: "Run in Terminal" })).toHaveLength(1);
    expect(run.parentElement!.querySelectorAll("button")).toHaveLength(2);
    expect(run.parentElement!.querySelector("button")).toHaveAttribute("aria-label", "Copy Code");
    fireEvent.click(run);
    await waitFor(() =>
      expect(executed).toHaveBeenCalledWith("run.markdownBlock", {
        language: "sh",
        source: "$ echo hi # note\necho there",
        path,
        x: 0,
        y: 0,
      }),
    );
  });

  it("hides ▶ when running from Markdown is off or the project is not trusted", async () => {
    useProject.setState({ settings: { languages: { markdown: { runCommands: false } } } as never });
    open();
    expect(await screen.findByRole("heading", { name: "Run" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Run in Terminal" })).toBeNull();
    cleanup();
    useProject.setState({
      project: { root: "/p", name: "p", settings: {}, trusted: false, isGit: false },
      settings: { languages: { markdown: { runCommands: true, commandDirectory: "project" } } } as never,
    });
    open();
    expect(await screen.findByRole("heading", { name: "Run" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Run in Terminal" })).toBeNull();
  });
});
