import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { PluginInfo } from "@/bindings";
import { registerActions } from "@/platform/actions";
import { useContributions } from "@/workbench/contributions";
import { usePlugins } from "../store";
import { startViewUi } from "../uiPoints";
import { registerContentActions } from "../views/contentActions";
import { PluginContentEditor } from "../views/contentEditor";
import {
  closeContentSession,
  pluginContentEditorDocument,
  pluginContentEditorIcon,
  pluginContentEditorTitle,
} from "../views/contentSession";
import {
  PLUGIN_CONTENT_EDITOR_KIND,
  contentTabData,
  contentTabKey,
  handleContentTabReplyText,
  openPluginDiffRequest,
  openPluginReviewDiff,
  registerContentTabSender,
} from "../views/contentTab";

const plugin = { id: "probe", enabled: true, hasCode: false, capabilities: [] } as unknown as PluginInfo;
const spec = {
  key: "service-config",
  title: "service.toml",
  fileName: "service.toml",
  language: "toml",
  content: 'name = "demo"\nreplicas = 2\n',
  readOnly: false,
  actions: [
    { id: "reload", label: "Reload", icon: "rerun" as const },
    { id: "diff", label: "Diff", icon: "diff" as const },
    { id: "save", label: "Apply", icon: "green-checkmark" as const, primary: true, save: true },
  ],
};

let stopActions: () => void;
beforeEach(() => {
  stopActions = registerContentActions();
});

afterEach(() => {
  cleanup();
  closeContentSession(contentTabKey("probe", "inspector", "service-config"));
  stopActions();
  usePlugins.setState({ plugins: [], ui: [] });
  vi.restoreAllMocks();
});

function setup(overrides: Partial<typeof spec> = {}) {
  usePlugins.setState({ plugins: [plugin] });
  const sent: Array<Record<string, unknown>> = [];
  const offSender = registerContentTabSender("probe", "inspector", (msg) => {
    const text = (msg as { text?: string }).text;
    if (text) sent.push(JSON.parse(text) as Record<string, unknown>);
  });
  const data = contentTabData("probe", "inspector", { ...spec, ...overrides }, 100);
  const key = contentTabKey("probe", "inspector", data.key);
  const input = { kind: PLUGIN_CONTENT_EDITOR_KIND, key, data };
  const rendered = render(<PluginContentEditor input={input} />);
  const content = () => rendered.container.querySelector(".cm-content")!;
  const view = () => EditorView.findFromDOM(content() as HTMLElement)!;
  return {
    sent,
    offSender,
    rendered,
    input,
    view,
    reply: (payload: Record<string, unknown>) =>
      act(() => {
        handleContentTabReplyText("probe", JSON.stringify({ op: "content-tab-reply", ...payload }));
      }),
  };
}

describe("plugin-backed content editor tabs", () => {
  it("requires the tab owner to opt in and keeps prefilled tabs ordinary", () => {
    const decl = { loadAction: "reload", closeAction: "diff" };
    const rule = { pluginId: "foreign", point: "documentSessions", key: "session", decl };
    usePlugins.setState({ plugins: [plugin], ui: [rule] });
    const shell = { ...spec, content: "", readOnly: true };
    expect(contentTabData("probe", "inspector", shell, 100).session).toBeUndefined();
    usePlugins.setState({ ui: [{ ...rule, pluginId: "probe" }] });
    expect(contentTabData("probe", "inspector", shell, 100).session).toEqual(decl);
    expect(contentTabData("probe", "inspector", { ...shell, content: "preset" }, 100).session).toBeUndefined();
    expect(
      contentTabData("probe", "inspector", { ...shell, actions: spec.actions.slice(1) }, 100).session,
    ).toBeUndefined();
  });

  it("loads a protected buffer once, keeps it out of session data and closes without sending plaintext", async () => {
    usePlugins.setState({
      ui: [
        {
          pluginId: "probe",
          point: "documentSessions",
          key: "session",
          decl: { loadAction: "fetch", closeAction: "release" },
        },
      ],
    });
    const f = setup({
      readOnly: true,
      content: "",
      actions: [{ ...spec.actions[0]!, id: "fetch" }, { ...spec.actions[1]!, id: "release" }, spec.actions[2]!],
    });
    try {
      await waitFor(() => expect(f.sent[0]).toMatchObject({ action: "fetch", content: "" }));
      f.reply({ requestId: f.sent[0]!.requestId, content: "secret text", readOnly: false });
      await waitFor(() => expect(f.view().state.doc.toString()).toBe("secret text"));
      expect(JSON.stringify(f.input)).not.toContain("secret text");
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(false);
      act(() => f.view().dispatch({ changes: { from: 0, insert: "new " } }));
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(true);
      const save = pluginContentEditorDocument.save!(f.input);
      await waitFor(() => expect(f.sent[1]).toMatchObject({ action: "save", content: "new secret text" }));
      f.reply({ requestId: f.sent[1]!.requestId, saved: true });
      await act(async () => {
        await save;
      });
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(false);
      expect(JSON.stringify(f.input)).not.toContain("secret text");
      await pluginContentEditorDocument.close!(f.input);
      expect(f.sent[2]).toMatchObject({ action: "release", content: "" });
      f.reply({ requestId: f.sent[2]!.requestId, saved: true });
    } finally {
      f.offSender();
    }
  });

  it("validates open-content-tab requests and rejects invalid icons, duplicate actions, path separators and disabled plugins", () => {
    usePlugins.setState({ plugins: [plugin] });
    for (const bad of [
      { title: "" },
      { title: "x".repeat(257) },
      { key: "x".repeat(129) },
      { fileName: "sub/service.toml" },
      { fileName: "sub\\service.toml" },
      { language: "x".repeat(65) },
      { content: 123 },
      { content: "a\0b" },
      { readOnly: "nope" },
      { actions: [{ id: "a", label: "A", icon: "not-a-builtin-icon" }] },
      { actions: [spec.actions[0], spec.actions[0]] },
      {
        actions: [
          { id: "s1", label: "S1", save: true },
          { id: "s2", label: "S2", save: true },
        ],
      },
    ]) {
      expect(() => contentTabData("probe", "inspector", { ...spec, ...bad }, 100)).toThrow();
    }
    expect(() => contentTabData("probe", "inspector", spec, (2 << 20) + 1)).toThrow();
    usePlugins.setState({ plugins: [{ ...plugin, enabled: false }] });
    expect(() => contentTabData("probe", "inspector", spec, 100)).toThrow();
  });

  it("derives tab title and file icon from fileName/title without hardcoding YAML", () => {
    usePlugins.setState({ plugins: [plugin] });
    const tomlData = contentTabData("probe", "inspector", spec, 100);
    const tomlInput = { kind: PLUGIN_CONTENT_EDITOR_KIND, key: "k1", data: tomlData };
    expect(pluginContentEditorTitle(tomlInput)).toBe("service.toml");
    expect(pluginContentEditorIcon(tomlInput)).toBe("file-toml");

    const jsonData = contentTabData("probe", "inspector", { ...spec, title: "Config", fileName: "settings.json" }, 100);
    const jsonInput = { kind: PLUGIN_CONTENT_EDITOR_KIND, key: "k2", data: jsonData };
    expect(pluginContentEditorIcon(jsonInput)).toBe("file-json");
  });

  it("tracks dirty state, Undo/Redo, discard, and close-with-changes Save lifecycle", async () => {
    const f = setup();
    try {
      expect(f.view().state.doc.toString()).toBe(spec.content);
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(false);

      // Edit the document: marks the tab dirty.
      act(() => {
        f.view().dispatch({
          changes: { from: f.view().state.doc.length, insert: 'env = "prod"\n' },
        });
      });
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(true);
      expect(screen.getByText(/Modified/)).toBeInTheDocument();

      // Undo and Redo through the document lifecycle.
      await act(() => pluginContentEditorDocument.undo!(f.input));
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(false);
      await act(() => pluginContentEditorDocument.redo!(f.input));
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(true);

      // Prepare close freezes editing until cancelClose.
      await act(() => pluginContentEditorDocument.prepareClose(f.input));
      expect(f.view().state.facet(EditorState.readOnly)).toBe(true);
      act(() => pluginContentEditorDocument.cancelClose(f.input));
      expect(f.view().state.facet(EditorState.readOnly)).toBe(false);

      // A failed save rejects and leaves the tab dirty.
      const failedSave = pluginContentEditorDocument.save(f.input);
      expect(f.sent.at(-1)).toMatchObject({
        op: "content-tab-action",
        key: "service-config",
        action: "save",
        content: `${spec.content}env = "prod"\n`,
      });
      f.reply({ requestId: f.sent.at(-1)!.requestId, error: "validation failed" });
      await expect(failedSave).rejects.toThrow("validation failed");
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(true);
      await waitFor(() => expect(screen.getByText("validation failed")).toBeInTheDocument());

      // A succeeding save clears the dirty state.
      const okSave = pluginContentEditorDocument.save(f.input);
      f.reply({ requestId: f.sent.at(-1)!.requestId, saved: true, status: "Saved to cluster" });
      await expect(okSave).resolves.toBeUndefined();
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(false);
      await waitFor(() => expect(screen.getByText("Saved to cluster")).toBeInTheDocument());

      // Discard reverts unsaved edits to the last saved baseline.
      act(() => {
        f.view().dispatch({
          changes: { from: f.view().state.doc.length, insert: "temp = true\n" },
        });
      });
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(true);
      await act(() => pluginContentEditorDocument.discard(f.input));
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(false);
      expect(f.view().state.doc.toString()).toBe(`${spec.content}env = "prod"\n`);
    } finally {
      f.offSender();
    }
  });

  it("dispatches toolbar actions, updates content on reload, and opens the IDE diff viewer on diff replies", async () => {
    const diffs: unknown[] = [];
    const unregisterDiff = registerActions([
      {
        id: "vcs.openDiff",
        title: "Open Diff",
        run: ({ arg }) => void diffs.push(arg),
      },
    ]);
    const f = setup();
    try {
      // Click Reload action -> plugin replies with new content.
      fireEvent.click(screen.getByRole("button", { name: "Reload" }));
      await waitFor(() => expect(f.sent.at(-1)).toMatchObject({ action: "reload" }));
      f.reply({
        requestId: f.sent.at(-1)!.requestId,
        content: 'name = "demo"\nreplicas = 5\n',
        status: "Reloaded",
      });
      await waitFor(() => expect(f.view().state.doc.toString()).toBe('name = "demo"\nreplicas = 5\n'));
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(false);

      // Click Diff action -> plugin replies with left/right diff, opening vcs.openDiff.
      fireEvent.click(screen.getByRole("button", { name: "Diff" }));
      await waitFor(() => expect(f.sent.at(-1)).toMatchObject({ action: "diff" }));
      f.reply({
        requestId: f.sent.at(-1)!.requestId,
        diff: {
          left: 'name = "demo"\nreplicas = 2\n',
          right: 'name = "demo"\nreplicas = 5\n',
          leftLabel: "Live",
          rightLabel: "Edited",
          title: "Diff: service.toml",
        },
      });
      await waitFor(() => expect(diffs).toHaveLength(1));
      expect(diffs[0]).toEqual({
        path: "plugin-diff:/service.toml",
        title: "Diff: service.toml",
        left: { type: "text", text: 'name = "demo"\nreplicas = 2\n', label: "Live" },
        right: { type: "text", text: 'name = "demo"\nreplicas = 5\n', label: "Edited" },
      });
    } finally {
      f.offSender();
      unregisterDiff();
    }
  });

  it("scrolls a plugin's diff to the line open-file-diff-at names, clamped to that side", () => {
    const diffs: { line?: number; lineSide?: string }[] = [];
    const unregisterDiff = registerActions([
      { id: "vcs.openDiff", title: "Open Diff", run: ({ arg }) => void diffs.push(arg as never) },
    ]);
    try {
      const sides = { left: "a\nb\n", right: "a\nb\nc\nd\n", fileName: "src/review.ts" };
      openPluginDiffRequest({ ...sides, at: { line: 2, side: "right" } }, 10);
      openPluginDiffRequest({ ...sides, at: { line: 40, side: "left" } }, 10);
      openPluginDiffRequest(
        { left: "a\nb\nc\nd\n", right: null, fileName: "src/gone.ts", at: { line: 2, side: "left" } },
        10,
      );
      openPluginDiffRequest({ ...sides, at: { line: -1, side: "right" } }, 10);
      openPluginDiffRequest({ ...sides, at: { line: 1, side: "middle" } }, 10);
      expect(diffs.map((d) => [d.line, d.lineSide])).toEqual([
        [2, "right"],
        [2, "left"],
        [2, "right"],
        [undefined, undefined],
        [undefined, undefined],
      ]);
    } finally {
      unregisterDiff();
    }
  });

  it("scrolls a plugin review diff to the line open-review-diff-at names, including deleted files and clamping", async () => {
    const diffs: { line?: number; lineSide?: string; context?: unknown }[] = [];
    const unregisterDiff = registerActions([
      { id: "vcs.openDiff", title: "Open Diff", run: ({ arg }) => void diffs.push(arg as never) },
    ]);
    const review = { canComment: true, threads: [] };
    const twoSided = { left: "a\nb\n", right: "a\nb\nc\nd\n", leftLabel: null, rightLabel: null, title: null };
    const deleted = { left: "a\r\nb\r\nc\r\nd", right: null, leftLabel: null, rightLabel: null, title: null };
    const added = { left: null, right: "x\ny\nz", leftLabel: null, rightLabel: null, title: null };
    try {
      await openPluginReviewDiff({
        session: "rev-0",
        path: "src/review.ts",
        diff: twoSided,
        review,
      });
      await openPluginReviewDiff({
        session: "rev-1",
        path: "src/review.ts",
        diff: twoSided,
        review,
        at: { line: 3, side: "right" },
      });
      await openPluginReviewDiff({
        session: "rev-2",
        path: "src/review.ts",
        diff: twoSided,
        review,
        at: { line: 99, side: "left" },
      });
      await openPluginReviewDiff({
        session: "rev-3",
        path: "src/deleted.ts",
        diff: deleted,
        review,
        at: { line: 2, side: "left" },
      });
      await openPluginReviewDiff({
        session: "rev-4",
        path: "src/deleted.ts",
        diff: deleted,
        review,
        at: { line: 50, side: "left" },
      });
      await openPluginReviewDiff({
        session: "rev-5",
        path: "src/added.ts",
        diff: added,
        review,
        at: { line: 1, side: "right" },
      });
      await openPluginReviewDiff({
        session: "rev-6",
        path: "src/added.ts",
        diff: added,
        review,
        at: { line: 5, side: "left" },
      });
      expect(diffs.map((d) => [d.line, d.lineSide, !!d.context])).toEqual([
        [undefined, undefined, true],
        [3, "right", true],
        [2, "left", true],
        [2, "right", true],
        [3, "right", true],
        [1, "right", true],
        [0, "right", true],
      ]);
    } finally {
      unregisterDiff();
    }
  });

  it("opens a plugin's open-diff request in the IDE diff viewer and rejects invalid ones", () => {
    const diffs: unknown[] = [];
    const unregisterDiff = registerActions([
      { id: "vcs.openDiff", title: "Open Diff", run: ({ arg }) => void diffs.push(arg) },
    ]);
    try {
      openPluginDiffRequest({ left: "a\n", right: "b\n", fileName: "src/review.ts", leftLabel: "Target" }, 10);
      openPluginDiffRequest({ left: "", right: "b\n", title: "MR !12" }, 10);
      expect(diffs).toEqual([
        {
          path: "plugin-diff:/review.ts",
          title: "src/review.ts",
          left: { type: "text", text: "a\n", label: "Target" },
          right: { type: "text", text: "b\n", label: "After" },
        },
        {
          path: "plugin-diff:/MR !12",
          title: "MR !12",
          left: { type: "text", text: "", label: "Before" },
          right: { type: "text", text: "b\n", label: "After" },
        },
      ]);
      // A file name only names the syntax: never a path on disk (a UNC share, say).
      openPluginDiffRequest({ left: "a", right: "b", fileName: "\\\\attacker\\share\\x.rs" }, 10);
      openPluginDiffRequest({ left: "a", right: "b", title: "C:\\Users\\x\\y.ts" }, 10);
      expect(diffs.slice(2).map((d) => (d as { path: string }).path)).toEqual([
        "plugin-diff:/x.rs",
        "plugin-diff:/y.ts",
      ]);
      diffs.splice(2);
      expect(() => openPluginDiffRequest({ left: "a", right: 1 }, 10)).toThrow();
      expect(() => openPluginDiffRequest({ left: "a", right: "b", fileName: "x\ny" }, 10)).toThrow();
      expect(() => openPluginDiffRequest({ left: "a", right: "b" }, 40 << 20)).toThrow();
      expect(diffs).toHaveLength(2);
      // Lock files and generated code: several MiB per side open; past the limit the error says why.
      const big = "x".repeat(5 << 20);
      openPluginDiffRequest({ left: big, right: big + "y" }, 10 << 20);
      expect(diffs).toHaveLength(3);
      const huge = "x".repeat((8 << 20) + 1);
      expect(() => openPluginDiffRequest({ left: "a", right: huge }, huge.length)).toThrow(/Diff too large/);
    } finally {
      unregisterDiff();
    }
  });

  it("opens a plugin diff with a missing side as the IDE's one-sided added or deleted file", () => {
    const diffs: unknown[] = [];
    const unregisterDiff = registerActions([
      { id: "vcs.openDiff", title: "Open Diff", run: ({ arg }) => void diffs.push(arg) },
    ]);
    try {
      openPluginDiffRequest({ left: null, right: "added\n", fileName: "src/new.ts" }, 10);
      openPluginDiffRequest({ left: "deleted\n", right: null, rightLabel: "MR !12", fileName: "old.ts" }, 10);
      // `absent` is what the diff viewer shows alone (oneSided), as for the IDE's own added / deleted files.
      expect(diffs).toEqual([
        {
          path: "plugin-diff:/new.ts",
          title: "src/new.ts",
          left: { type: "text", text: "", label: "Before", absent: true },
          right: { type: "text", text: "added\n", label: "After" },
        },
        {
          path: "plugin-diff:/old.ts",
          title: "old.ts",
          left: { type: "text", text: "deleted\n", label: "Before" },
          right: { type: "text", text: "", label: "MR !12", absent: true },
        },
      ]);
      expect(() => openPluginDiffRequest({ left: null, right: null }, 10)).toThrow();
      expect(diffs).toHaveLength(2);
    } finally {
      unregisterDiff();
    }
  });

  it.each([undefined, "normalized = true\n"])("keeps later edits dirty when a save returns %j", async (replacement) => {
    const f = setup();
    try {
      act(() => f.view().dispatch({ changes: { from: 0, insert: "first = true\n" } }));
      const savedText = f.view().state.doc.toString();
      const saving = pluginContentEditorDocument.save(f.input);
      act(() => f.view().dispatch({ changes: { from: 0, insert: "later = true\n" } }));
      f.reply({ requestId: f.sent.at(-1)!.requestId, saved: true, content: replacement });
      await saving;
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(true);
      expect(f.view().state.doc.toString()).toBe(`later = true\n${savedText}`);
      await act(() => pluginContentEditorDocument.discard(f.input));
      expect(f.view().state.doc.toString()).toBe(replacement ?? savedText);
    } finally {
      f.offSender();
    }
  });

  it.each([{ saved: false }, { content: "rejected replacement", error: "validation failed" }])(
    "keeps failed saves dirty for reply %j",
    async (reply) => {
      const f = setup();
      try {
        act(() => f.view().dispatch({ changes: { from: 0, insert: "edited = true\n" } }));
        const editedText = f.view().state.doc.toString();
        const saving = pluginContentEditorDocument.save(f.input);
        f.reply({ requestId: f.sent.at(-1)!.requestId, ...reply });
        await expect(saving).rejects.toThrow();
        expect(pluginContentEditorDocument.isDirty(f.input)).toBe(true);
        expect(f.view().state.doc.toString()).toBe(editedText);
      } finally {
        f.offSender();
      }
    },
  );

  it("preserves unsaved changes when a reply makes the document read-only", async () => {
    const f = setup();
    try {
      act(() => f.view().dispatch({ changes: { from: 0, insert: "edited = true\n" } }));
      fireEvent.click(screen.getByRole("button", { name: "Diff" }));
      await waitFor(() => expect(f.sent.at(-1)).toMatchObject({ action: "diff" }));
      f.reply({ requestId: f.sent.at(-1)!.requestId, readOnly: true });
      await waitFor(() => expect(f.view().state.facet(EditorState.readOnly)).toBe(true));
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(true);
      const saving = pluginContentEditorDocument.save(f.input);
      f.reply({ requestId: f.sent.at(-1)!.requestId, saved: true });
      await saving;
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(false);
    } finally {
      f.offSender();
    }
  });

  it("rejects an unsuccessful save while the editor is unmounted", async () => {
    const f = setup();
    try {
      act(() => f.view().dispatch({ changes: { from: 0, insert: "edited = true\n" } }));
      f.rendered.unmount();
      const saving = pluginContentEditorDocument.save(f.input);
      let prepared = false;
      const preparing = pluginContentEditorDocument.prepareClose(f.input).then(() => {
        prepared = true;
      });
      await Promise.resolve();
      expect(prepared).toBe(false);
      f.reply({ requestId: f.sent.at(-1)!.requestId, saved: false });
      await expect(saving).rejects.toThrow();
      await preparing;
      expect(prepared).toBe(true);
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(true);
    } finally {
      f.offSender();
    }
  });

  it("drains pending toolbar actions before deciding whether a tab can close", async () => {
    const f = setup();
    try {
      fireEvent.click(screen.getByRole("button", { name: "Reload" }));
      await waitFor(() => expect(f.sent.at(-1)).toMatchObject({ action: "reload" }));
      let prepared = false;
      const preparing = pluginContentEditorDocument.prepareClose(f.input).then(() => {
        prepared = true;
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(prepared).toBe(false);
      expect(f.view().state.facet(EditorState.readOnly)).toBe(true);
      f.reply({ requestId: f.sent.at(-1)!.requestId, content: "loaded = true\n" });
      await preparing;
      expect(prepared).toBe(true);
      expect(f.view().state.doc.toString()).toBe("loaded = true\n");
      act(() => pluginContentEditorDocument.cancelClose(f.input));
      expect(f.view().state.facet(EditorState.readOnly)).toBe(false);
    } finally {
      f.offSender();
    }
  });

  it("renders a read-only Markdown tab as a preview and switches layouts like a Markdown file", async () => {
    const md = "# Fix login\n\n- [docs](https://example.com/docs)\n\n| a | b |\n|---|---|\n| 1 | 2 |\n";
    const f = setup({ readOnly: true, language: "markdown", fileName: "MR-12.md", title: "MR !12", content: md });
    try {
      const preview = await screen.findByRole("document", { name: "MR !12" });
      await waitFor(() => expect(preview.querySelector("h1")?.textContent).toBe("Fix login"));
      expect(preview.querySelector("table")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /Find in Editor/ })).toBeNull();
      expect(screen.getByRole("button", { name: "Preview Only" }).getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(screen.getByRole("button", { name: "Editor Only" }));
      expect(screen.queryByRole("document", { name: "MR !12" })).toBeNull();
      expect(f.view().state.doc.toString()).toBe(md);
      fireEvent.click(screen.getByRole("button", { name: "Editor and Preview" }));
      expect(screen.getByRole("document", { name: "MR !12" })).toBeTruthy();
      // Content the plugin reloads into the editor shows in the preview.
      act(() => f.view().dispatch({ changes: { from: 0, to: f.view().state.doc.length, insert: "## Reloaded" } }));
      await waitFor(() =>
        expect(screen.getByRole("document", { name: "MR !12" }).querySelector("h2")?.textContent).toBe("Reloaded"),
      );
    } finally {
      f.offSender();
    }
  });

  it("opens other and editable tabs in the editor without layout buttons", () => {
    const f = setup();
    try {
      expect(screen.queryByRole("button", { name: "Preview Only" })).toBeNull();
      expect(screen.queryByRole("document")).toBeNull();
    } finally {
      f.offSender();
    }
    cleanup();
    closeContentSession(contentTabKey("probe", "inspector", "service-config"));
    const g = setup({ language: "markdown", fileName: "notes.md" });
    try {
      expect(screen.getByRole("button", { name: "Editor Only" }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.queryByRole("document")).toBeNull();
    } finally {
      g.offSender();
    }
  });

  it("supports readOnly mode and registers the editor kind with EditorDocumentLifecycle", () => {
    const f = setup({ readOnly: true });
    try {
      expect(f.view().state.facet(EditorState.readOnly)).toBe(true);
      expect(f.view().contentDOM.getAttribute("contenteditable")).toBe("false");
      expect(pluginContentEditorDocument.isDirty(f.input)).toBe(false);
    } finally {
      f.offSender();
    }

    const dispose = startViewUi(() => {});
    try {
      const kind = useContributions.getState().editorKinds.get(PLUGIN_CONTENT_EDITOR_KIND)!;
      expect(kind.keepAlive).toBe(true);
      expect(kind.document).toBe(pluginContentEditorDocument);
    } finally {
      dispose();
    }
  });
});
