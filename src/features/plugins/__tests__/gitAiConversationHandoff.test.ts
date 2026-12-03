import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, Fragment } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { AgentProvider_Serialize, DecorationSet, IdeError, PluginInfo } from "@/bindings";
import { _addEditor, _removeEditor, type EditorDocContext, type TextEditorHandle } from "@/editor/api";
import { useProject } from "@/platform/project";
import * as errorLog from "@/platform/errorLog";
import { commands } from "@/platform/ipc";
import { setLocale } from "@/platform/i18n";
import { importGeneratedConversationAction } from "../gitAiConversationHandoff";
import { provideNotificationService } from "@/workbench/contributions";
import { useRemote } from "@/platform/remote";
import { decorationExtension, setPluginDecorations } from "../decorations";
import { usePlugins } from "../store";
import { activate } from "../index";
import { registerAction, getAction } from "@/platform/actions";
import * as dialogs from "@/workbench/inputDialogs";
import * as messages from "@/workbench/messages";
import { createMemoryPluginsBackend, setPluginsBackend, tauriPluginsBackend } from "../backend";

const plugin = "cvte.git-ai-enterprise";
const commit = "a".repeat(40);
const source = { project_root: "/p", path: "/p/a.ts", line: 1, prompt_id: "recorded-prompt", commits: [commit] };
const ctx: EditorDocContext = { doc: 1, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false };
const range = { start: { line: 0, col: 2 }, end: { line: 0, col: 4 } };
const decoration: DecorationSet = {
  root: "/p",
  path: ctx.path,
  setId: "source",
  tree: false,
  file: null,
  items: [{ range, style: "highlight", hover: null, after: " + not-a-prompt-id", markdownHover: "**preview only**" }],
};
let editor: TextEditorHandle;
let handoffPlugin: PluginInfo;
let dispose: (() => void) | undefined;
beforeEach(async () => {
  useProject.setState({ project: { root: "/p", trusted: true } as never });
  useRemote.setState({ session: null });
  const sample = (await createMemoryPluginsBackend().list()).plugins[0]!;
  handoffPlugin = {
    ...sample,
    id: plugin,
    enabled: true,
    hasCode: true,
    status: "active",
    activation: ["on-command:conversation-handoff"],
  };
  usePlugins.setState({ plugins: [handoffPlugin], ui: [] });
  setPluginsBackend(tauriPluginsBackend);
  provideNotificationService({ notify: vi.fn() });
  vi.spyOn(errorLog, "logError").mockImplementation(() => {});
  vi.spyOn(commands, "pluginRunCommand").mockResolvedValue({
    status: "ok",
    data: JSON.stringify({ schema: "git-ai.handoff.v1", source }),
  });
  editor = {
    ctx,
    view: new EditorView({
      state: EditorState.create({ doc: "😀text", extensions: [decorationExtension(ctx)] }),
      parent: document.body,
    }),
  };
  _addEditor(editor);
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  _removeEditor(editor);
  editor.view.destroy();
  setPluginDecorations(plugin, []);
  usePlugins.setState({ plugins: [], ui: [] });
  useProject.setState({ project: null });
  setPluginsBackend(null);
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
async function openHover(value = decoration) {
  setPluginDecorations(plugin, [value]);
  vi.useFakeTimers();
  try {
    const label = [...editor.view.dom.querySelectorAll("span")].find(
      (span) => span.textContent === " + not-a-prompt-id",
    )!;
    label.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 1, clientY: 1 }));
    await vi.advanceTimersByTimeAsync(400);
  } finally {
    vi.useRealTimers();
  }
  return document.querySelector<HTMLElement>(".cm-tooltip .cm-lsp-hover")!;
}
it("prepares a native handoff button with the hovered source editor, not the label or caret", async () => {
  editor.view.dispatch({ selection: { anchor: 0 } });
  const card = await openHover();
  const button = card.querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]');
  expect(button).not.toBeNull();
  expect(button!.disabled).toBe(false);
  expect(commands.pluginRunCommand).toHaveBeenCalledWith(
    plugin,
    "conversation-handoff",
    JSON.stringify({ op: "resolve" }),
    { path: "/p/a.ts", language: "typescript", selections: [range] },
    [],
    null,
    null,
    expect.any(Number),
  );
  expect(commands.pluginRunCommand).toHaveBeenCalledTimes(1);
});

it("shows a conversation-to-agent glyph with a single accessible button", async () => {
  const card = await openHover();
  const button = card.querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]')!;
  expect(button.type).toBe("button");
  expect(button.title).toBe("Import generated conversation…");
  expect(Array.from(button.querySelectorAll("svg"), (icon) => icon.dataset.icon)).toEqual([
    "review-comment",
    "arrow-right",
    "toolwindow-agents",
  ]);
  for (const icon of button.querySelectorAll("svg")) {
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(icon.getAttribute("focusable")).toBe("false");
  }
});

const receipt = {
  schema: "git-ai.session-export.v1",
  status: "WRITTEN_UNVERIFIED",
  source: { repo_root: "/p", commit, prompt_id: source.prompt_id, agent: "recording-agent", author: "author" },
  scope: "recorded-session",
  coverage: { expected: 3, included: 1, redacted: 1, dropped: 1, missing: 0 },
  history: { path: "/private/export/history.json", sha256: "b".repeat(64), bytes: 300 },
};
const provider = (id: string, installed = true): AgentProvider_Serialize => ({
  id,
  name: "Same display name",
  installed,
  command: "acp",
  program: "acp",
  args: [],
  defaultProgram: null,
  defaultArgs: [],
  loginHint: null,
  commandOverridden: false,
  commandEditable: false,
  commandReadOnlyReason: null,
  canSignIn: false,
  canCheckCliUpdate: false,
  env: {},
  config: [],
  thoughtLevels: {},
  commands: [],
  source: { kind: "builtin" },
});
async function activateHandoff() {
  const backend = createMemoryPluginsBackend([], []);
  backend.runCommand = tauriPluginsBackend.runCommand;
  backend.list = async () => ({
    plugins: [handoffPlugin],
    ui: [],
    activeTheme: null,
  });
  setPluginsBackend(backend);
  dispose = activate();
  await Promise.resolve();
}
it("runs the registered action and immediately creates a separate task for the selected provider id", async () => {
  await activateHandoff();
  expect(getAction("plugins.importGeneratedConversation")).toBeDefined();
  const openTask = vi.fn();
  const off = registerAction({ id: "agents.openTask", title: "Open task", run: openTask });
  vi.spyOn(commands, "agentProviders").mockResolvedValue({
    status: "ok",
    data: [provider("uninstalled", false), provider("first"), provider("chosen")],
  });
  vi.spyOn(commands, "agentCreate").mockResolvedValue({ status: "ok", data: { id: "independent-task" } as never });
  const pick = vi.spyOn(dialogs, "pickItems").mockResolvedValue(["chosen"]);
  const confirm = vi.spyOn(messages, "confirm").mockResolvedValue(true);
  vi.mocked(commands.pluginRunCommand).mockImplementation(async (_plugin, _command, arg) => ({
    status: "ok",
    data: JSON.stringify(JSON.parse(arg!).op === "resolve" ? { schema: "git-ai.handoff.v1", source } : receipt),
  }));
  try {
    const card = await openHover();
    const button = card.querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]')!;
    expect(button.querySelector("svg")).not.toBeNull();
    button.click();
    await vi.waitFor(() => expect(commands.agentCreate).toHaveBeenCalledTimes(1));
    expect(pick.mock.calls[0]![0].items.map((item) => item.key)).toEqual(["first", "chosen"]);
    expect(confirm).toHaveBeenCalledOnce();
    expect(commands.agentCreate).toHaveBeenCalledWith({
      projectRoot: "/p",
      provider: "chosen",
      config: [],
      isolation: "local",
      base: null,
      prompt: { text: expect.stringContaining("/private/export/history.json"), files: [], images: [] },
    });
    expect(vi.mocked(commands.agentCreate).mock.calls[0]![0].prompt.text).toContain(receipt.history.sha256);
    expect(openTask).toHaveBeenCalledWith(expect.objectContaining({ arg: "independent-task" }));
    expect(vi.mocked(commands.pluginRunCommand).mock.calls.map((c) => JSON.parse(c[2]!).op)).toEqual([
      "resolve",
      "export",
      "verify",
    ]);
  } finally {
    off();
  }
});

async function readyOperation(providerId = "chosen") {
  await activateHandoff();
  vi.spyOn(commands, "cancelRequest").mockResolvedValue(undefined);
  vi.spyOn(commands, "agentProviders").mockResolvedValue({ status: "ok", data: [provider(providerId)] });
  const create = vi
    .spyOn(commands, "agentCreate")
    .mockResolvedValue({ status: "ok", data: { id: "independent-task" } as never });
  const pick = vi.spyOn(dialogs, "pickItems").mockResolvedValue([providerId]);
  const confirmation = vi.spyOn(messages, "confirm").mockResolvedValue(true);
  vi.mocked(commands.pluginRunCommand).mockImplementation(async (_plugin, _command, arg) => ({
    status: "ok",
    data: JSON.stringify(JSON.parse(arg!).op === "resolve" ? { schema: "git-ai.handoff.v1", source } : receipt),
  }));
  const card = await openHover();
  const button = card.querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]')!;
  return { card, button, create, pick, confirmation };
}
it.each([
  ["claude", true],
  ["codex", true],
  ["chosen", false],
] as const)("asks the plugin for a native fork only for %s, reusing one canonical id", async (providerId, forkable) => {
  const { button, create } = await readyOperation(providerId);
  button.click();
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  const calls = vi
    .mocked(commands.pluginRunCommand)
    .mock.calls.map((c) => JSON.parse(c[2]!) as { op: string; native_fork?: string });
  const exported = calls.find((c) => c.op === "export")!;
  const verified = calls.find((c) => c.op === "verify")!;
  if (!forkable) {
    expect(exported).not.toHaveProperty("native_fork");
    expect(verified).not.toHaveProperty("native_fork");
    return;
  }
  expect(exported.native_fork).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(verified.native_fork).toBe(exported.native_fork);
});

const nativeArgs = [
  "--resume",
  "11111111-1111-4111-8111-111111111111",
  "--fork-session",
  "--session-id",
  "22222222-2222-4222-8222-222222222222",
];

it("creates a task that continues the recorded agent's native session when the receipt offers one", async () => {
  const { button, create, confirmation } = await readyOperation("claude");
  const notify = vi.fn();
  provideNotificationService({ notify });
  const off = registerAction({ id: "agents.openTask", title: "Open task", run: vi.fn() });
  try {
    vi.mocked(commands.pluginRunCommand).mockImplementation(async (_p, _c, arg) => ({
      status: "ok",
      data: JSON.stringify(
        JSON.parse(arg!).op === "resolve"
          ? { schema: "git-ai.handoff.v1", source }
          : { ...receipt, native: { agent: "claude", args: nativeArgs } },
      ),
    }));
    button.click();
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(create.mock.calls[0]![0]).toMatchObject({
      provider: "claude",
      nativeFork: { agent: "claude", args: nativeArgs },
    });
    expect(create.mock.calls[0]![0].prompt.text).toContain('"path":"/p/a.ts","line":1');
    expect(create.mock.calls[0]![0].prompt.text).not.toContain("/private/export/history.json");
    expect(confirmation.mock.calls[0]![0].message).toContain("native fork");
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Independent task created as a native fork of the agent's recorded session.",
        }),
      ),
    );
  } finally {
    off();
  }
});

it.each([
  ["not an object", "claude"],
  ["extra key", { agent: "claude", args: nativeArgs, extra: true }],
  ["missing args", { agent: "claude" }],
  ["unknown agent", { agent: "gemini", args: ["fork"] }],
  ["empty args", { agent: "claude", args: [] }],
  ["too many args", { agent: "claude", args: Array.from({ length: 9 }, () => "a") }],
  ["non-token arg", { agent: "claude", args: ["--resume", "a b"] }],
  ["non-string arg", { agent: "claude", args: [1] }],
  ["too long", { agent: "claude", args: ["a".repeat(65)] }],
] as const)("rejects a receipt whose native fork is %s before confirmation", async (_reason, native) => {
  const { button, create, confirmation } = await readyOperation("claude");
  vi.mocked(commands.pluginRunCommand).mockImplementation(async (_p, _c, arg) => ({
    status: "ok",
    data: JSON.stringify(
      JSON.parse(arg!).op === "resolve" ? { schema: "git-ai.handoff.v1", source } : { ...receipt, native },
    ),
  }));
  button.click();
  await vi.waitFor(() => expect(commands.pluginRunCommand).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(create).not.toHaveBeenCalled();
  expect(confirmation).not.toHaveBeenCalled();
});

it("rejects native data the request never asked for", async () => {
  const { button, create, confirmation } = await readyOperation();
  vi.mocked(commands.pluginRunCommand).mockImplementation(async (_p, _c, arg) => ({
    status: "ok",
    data: JSON.stringify(
      JSON.parse(arg!).op === "resolve"
        ? { schema: "git-ai.handoff.v1", source }
        : { ...receipt, native: { agent: "claude", args: nativeArgs } },
    ),
  }));
  button.click();
  await vi.waitFor(() => expect(commands.pluginRunCommand).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(create).not.toHaveBeenCalled();
  expect(confirmation).not.toHaveBeenCalled();
});

it.each([
  ["another agent", { agent: "codex", args: ["fork", "11111111-1111-4111-8111-111111111111"] }],
  ["no fork", null],
] as const)("keeps the reference-file handoff when the native fork is %s", async (_reason, native) => {
  const { button, create } = await readyOperation("claude");
  vi.mocked(commands.pluginRunCommand).mockImplementation(async (_p, _c, arg) => ({
    status: "ok",
    data: JSON.stringify(
      JSON.parse(arg!).op === "resolve" ? { schema: "git-ai.handoff.v1", source } : { ...receipt, native },
    ),
  }));
  button.click();
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  expect(create.mock.calls[0]![0]).not.toHaveProperty("nativeFork");
  expect(create.mock.calls[0]![0].prompt.text).toContain("/private/export/history.json");
});

it("keeps the reference-file handoff when the native session ran above the project directory", async () => {
  const { create } = await readyOperation("claude");
  _removeEditor(editor);
  editor.view.destroy();
  const nested = { ...ctx, path: "/p/sub/a.ts" };
  useProject.setState({ project: { root: "/p/sub", trusted: true } as never });
  editor = {
    ctx: nested,
    view: new EditorView({
      state: EditorState.create({ doc: "😀text", extensions: [decorationExtension(nested)] }),
      parent: document.body,
    }),
  };
  _addEditor(editor);
  await Promise.resolve();
  vi.mocked(commands.pluginRunCommand).mockImplementation(async (_p, _c, arg) => ({
    status: "ok",
    data: JSON.stringify(
      JSON.parse(arg!).op === "resolve"
        ? { schema: "git-ai.handoff.v1", source: { ...source, project_root: "/p/sub", path: nested.path } }
        : { ...receipt, source: { ...receipt.source, repo_root: "/p" }, native: { agent: "claude", args: nativeArgs } },
    ),
  }));
  const card = await openHover({ ...decoration, root: "/p/sub", path: nested.path });
  card.querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]')!.click();
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  expect(create.mock.calls[0]![0]).not.toHaveProperty("nativeFork");
  expect(create.mock.calls[0]![0].prompt.text).toContain("/private/export/history.json");
});

it("retries once without the native fork when an older CLI rejects the parameter", async () => {
  const { button, create, confirmation } = await readyOperation("claude");
  vi.mocked(commands.pluginRunCommand).mockImplementation(async (_p, _c, arg) => {
    const request = JSON.parse(arg!) as { op: string; native_fork?: string };
    if (request.op === "resolve")
      return { status: "ok", data: JSON.stringify({ schema: "git-ai.handoff.v1", source }) };
    if (request.op === "export" && request.native_fork)
      return {
        status: "error",
        error: { kind: "internal", message: "Generation context export failed: INVALID_ARGUMENTS" },
      };
    return { status: "ok", data: JSON.stringify(receipt) };
  });
  button.click();
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  const calls = vi
    .mocked(commands.pluginRunCommand)
    .mock.calls.map((c) => JSON.parse(c[2]!) as Record<string, unknown>);
  const exports = calls.filter((c) => c.op === "export");
  expect(exports).toHaveLength(2);
  expect(typeof exports[0]!.native_fork).toBe("string");
  expect(exports[1]).not.toHaveProperty("native_fork");
  expect(calls.find((c) => c.op === "verify")).not.toHaveProperty("native_fork");
  expect(create.mock.calls[0]![0]).not.toHaveProperty("nativeFork");
  expect(create.mock.calls[0]![0].prompt.text).toContain("/private/export/history.json");
  expect(confirmation.mock.calls[0]![0].message).not.toContain("native fork");
});

it("does not retry a native-fork export that fails for any other reason", async () => {
  const { button, create, confirmation } = await readyOperation("claude");
  vi.mocked(commands.pluginRunCommand).mockResolvedValue({
    status: "error",
    error: { kind: "internal", message: "Generation context export failed: CAS_UNAVAILABLE" },
  });
  button.click();
  await vi.waitFor(() => expect(commands.pluginRunCommand).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(vi.mocked(commands.pluginRunCommand).mock.calls.filter((c) => JSON.parse(c[2]!).op === "export")).toHaveLength(
    1,
  );
  expect(create).not.toHaveBeenCalled();
  expect(confirmation).not.toHaveBeenCalled();
});

it.each([
  ["a forkable agent with a native fork", "claude", { agent: "claude", args: nativeArgs }],
  ["a forkable agent with no native fork", "claude", undefined],
  ["an agent that cannot fork", "chosen", undefined],
] as const)(
  "keeps the verify receipt's native key exactly as the CLI returned it for %s",
  async (_reason, providerId, native) => {
    const { button, create } = await readyOperation(providerId);
    vi.mocked(commands.pluginRunCommand).mockImplementation(async (_p, _c, arg) => ({
      status: "ok",
      data: JSON.stringify(
        JSON.parse(arg!).op === "resolve"
          ? { schema: "git-ai.handoff.v1", source }
          : { ...receipt, ...(native ? { native } : {}) },
      ),
    }));
    button.click();
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    const verify = vi
      .mocked(commands.pluginRunCommand)
      .mock.calls.map((c) => JSON.parse(c[2]!) as { op: string; receipt: Record<string, unknown> })
      .find((c) => c.op === "verify")!;
    expect(Object.prototype.hasOwnProperty.call(verify.receipt, "native")).toBe(Boolean(native));
  },
);

it("aborts a pending confirmation on decoration publication while preserving the resized body", async () => {
  const { card, button, create, confirmation } = await readyOperation();
  let answer!: (value: boolean) => void;
  confirmation.mockImplementation(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  vi.spyOn(card, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100, 400, 240));
  vi.spyOn(card.closest(".cm-tooltip")!, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100, 400, 240));
  card
    .querySelector('[data-edge="e"]')!
    .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  const width = card.style.width;
  button.click();
  await vi.waitFor(() => expect(confirmation).toHaveBeenCalledOnce());
  setPluginDecorations(plugin, [
    { ...decoration, items: [{ ...decoration.items[0]!, markdownHover: "refreshed body" }] },
  ]);
  expect(confirmation.mock.calls[0]![0].signal!.aborted).toBe(true);
  answer(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(create).not.toHaveBeenCalled();
  expect(card.isConnected).toBe(true);
  expect(card.textContent).toContain("refreshed body");
  expect(card.style.width).toBe(width);
  expect(card.querySelector('button[aria-label="Import generated conversation…"]')).toBe(button);
  expect(button.disabled).toBe(true);
});

it("keeps the hover alive while using the real picker and confirmation dialogs", async () => {
  const { card, button, create, pick, confirmation } = await readyOperation();
  pick.mockRestore();
  confirmation.mockRestore();
  render(createElement(Fragment, null, createElement(dialogs.InputDialogsHost), createElement(messages.MessagesHost)));
  await act(async () => {
    button.click();
  });
  const picker = await screen.findByRole("dialog", { name: "Choose an installed agent for the new task" });
  fireEvent.mouseMove(picker, { clientX: 700, clientY: 500 });
  fireEvent.pointerDown(picker, { button: 0 });
  expect(card.isConnected).toBe(true);
  fireEvent.click(within(picker).getByRole("button", { name: "OK" }));
  const approval = await screen.findByRole("dialog", { name: "Import generated conversation…" });
  expect(approval.textContent).toContain("Execution domain: local");
  expect(approval.textContent).toContain("/private/export/history.json");
  expect(approval.textContent).toContain("agent reading is unverified");
  fireEvent.pointerDown(approval, { button: 0 });
  fireEvent.click(within(approval).getByRole("button", { name: "Create task and send" }));
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
});

it.each(["destroy", "document", "project", "remote", "declaration"])(
  "does not create from a late confirmation after %s changes",
  async (change) => {
    const { button, create, confirmation } = await readyOperation();
    let answer!: (value: boolean) => void;
    confirmation.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    button.click();
    await vi.waitFor(() => expect(confirmation).toHaveBeenCalledOnce());
    if (change === "destroy") editor.view.destroy();
    if (change === "document") editor.view.dispatch({ changes: { from: 0, insert: "x" } });
    if (change === "project") useProject.setState({ project: { root: "/other", trusted: true } as never });
    if (change === "remote") useRemote.setState({ session: { root: "/p", host: "other-host", commands: [] } as never });
    if (change === "declaration") usePlugins.setState({ plugins: [{ ...handoffPlugin, activation: [] }] });
    expect(confirmation.mock.calls[0]![0].signal!.aborted).toBe(true);
    answer(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(create).not.toHaveBeenCalled();
  },
);
it("rejects stale attribution even when editing and republishing would resolve to the same tuple", async () => {
  await activateHandoff();
  setPluginDecorations(plugin, [decoration]);
  editor.view.dispatch({ changes: { from: 0, insert: "x" } });
  vi.useFakeTimers();
  const label = [...editor.view.dom.querySelectorAll("span")].find(
    (span) => span.textContent === " + not-a-prompt-id",
  )!;
  label.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 1, clientY: 1 }));
  await vi.advanceTimersByTimeAsync(400);
  expect(document.querySelector('button[aria-label="Import generated conversation…"]')).toBeNull();
  expect(commands.pluginRunCommand).not.toHaveBeenCalled();
});
it("ignores double clicks and never uses the existing HOME draft action", async () => {
  const { button, create } = await readyOperation();
  const oldDraft = { text: "untouched draft", files: ["/existing.txt"], task: "HOME" };
  const newTask = vi.fn(() => {
    oldDraft.text = "overwritten";
  });
  const off = registerAction({ id: "agents.newTask", title: "New task", run: newTask });
  try {
    button.click();
    button.click();
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    button.click();
    await Promise.resolve();
    expect(create).toHaveBeenCalledOnce();
    expect(newTask).not.toHaveBeenCalled();
    expect(oldDraft).toEqual({ text: "untouched draft", files: ["/existing.txt"], task: "HOME" });
  } finally {
    off();
  }
});
it("requires an explicit commit choice and sends only that full version to export and verify", async () => {
  const { button, pick, create } = await readyOperation();
  // Reopen after preparing a multiple-version source, never pick the first implicitly.
  editor.view.dispatch({ selection: { anchor: 1 } });
  const second = "c".repeat(64);
  vi.mocked(commands.pluginRunCommand).mockImplementation(async (_p, _c, arg) => {
    const op = JSON.parse(arg!);
    return {
      status: "ok",
      data: JSON.stringify(
        op.op === "resolve"
          ? { schema: "git-ai.handoff.v1", source: { ...source, commits: [commit, second] } }
          : { ...receipt, source: { ...receipt.source, commit: second } },
      ),
    };
  });
  pick.mockResolvedValueOnce([second]).mockResolvedValueOnce(["chosen"]);
  const card = await openHover();
  const freshButton = card.querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]')!;
  expect(button.isConnected).toBe(false);
  freshButton.click();
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  expect(pick.mock.calls[0]![0].items.map((item) => item.key)).toEqual([commit, second]);
  const calls = vi
    .mocked(commands.pluginRunCommand)
    .mock.calls.map((c) => JSON.parse(c[2]!))
    .filter((c) => c.op !== "resolve");
  expect(calls.map((c) => c.source)).toEqual([
    { project_root: "/p", path: "/p/a.ts", line: 1, prompt_id: "recorded-prompt", commit: second },
    { project_root: "/p", path: "/p/a.ts", line: 1, prompt_id: "recorded-prompt", commit: second },
  ]);
});
it.each([
  ["null", null],
  ["failed", { ...receipt, status: "FAILED" }],
  ["wrong schema", { ...receipt, schema: "other" }],
  ["wrong identity", { ...receipt, source: { ...receipt.source, prompt_id: "other" } }],
  ["wrong commit", { ...receipt, source: { ...receipt.source, commit: "d".repeat(40) } }],
  ["sibling repo", { ...receipt, source: { ...receipt.source, repo_root: "/parent" } }],
  ["missing", { ...receipt, coverage: { ...receipt.coverage, missing: 1, expected: 4 } }],
  ["not conserved", { ...receipt, coverage: { ...receipt.coverage, expected: 10 } }],
  ["no context", { ...receipt, coverage: { expected: 1, included: 0, redacted: 0, dropped: 1, missing: 0 } }],
  ["fraction", { ...receipt, coverage: { ...receipt.coverage, included: 0.5, expected: 2.5 } }],
  ["relative path", { ...receipt, history: { ...receipt.history, path: "history.md" } }],
  ["traversal", { ...receipt, history: { ...receipt.history, path: "/private/../history.md" } }],
  ["repository file", { ...receipt, history: { ...receipt.history, path: "/p/history.md" } }],
  ["bad digest", { ...receipt, history: { ...receipt.history, sha256: "123" } }],
  ["too large history", { ...receipt, history: { ...receipt.history, bytes: 8 * 1024 * 1024 + 1 } }],
  ["zero bytes", { ...receipt, history: { ...receipt.history, bytes: 0 } }],
  ["oversized JSON", { ...receipt, unexpected: "x".repeat(65536) }],
] as const)("rejects the %s receipt before creating a task", async (_reason, invalid) => {
  const { button, create, confirmation } = await readyOperation();
  vi.mocked(commands.pluginRunCommand).mockResolvedValue({
    status: "ok",
    data: invalid === null ? null : JSON.stringify(invalid),
  });
  button.click();
  await vi.waitFor(() => expect(commands.pluginRunCommand).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(create).not.toHaveBeenCalled();
  expect(confirmation).not.toHaveBeenCalled();
});
it("rejects a provider removed after confirmation", async () => {
  const { button, create } = await readyOperation();
  vi.mocked(commands.agentProviders)
    .mockResolvedValueOnce({ status: "ok", data: [provider("chosen")] })
    .mockResolvedValue({ status: "ok", data: [provider("chosen", false)] });
  button.click();
  await vi.waitFor(() => expect(commands.agentProviders).toHaveBeenCalledTimes(2));
  expect(create).not.toHaveBeenCalled();
});
it("accepts the same verified receipt independent of JSON property order", async () => {
  const { button, create } = await readyOperation();
  vi.mocked(commands.pluginRunCommand).mockImplementation(async (_p, _c, arg) => ({
    status: "ok",
    data: JSON.stringify(
      JSON.parse(arg!).op === "verify"
        ? {
            history: { bytes: 300, sha256: receipt.history.sha256, path: receipt.history.path },
            coverage: receipt.coverage,
            scope: receipt.scope,
            source: receipt.source,
            status: receipt.status,
            schema: receipt.schema,
          }
        : receipt,
    ),
  }));
  button.click();
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
});

it("offers the hover action without an ordinary protocol command contribution", async () => {
  await activateHandoff();
  expect(getAction(`plugin.${plugin}.conversation-handoff`)).toBeUndefined();
  const card = await openHover();
  expect(card.querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]')!.disabled).toBe(
    false,
  );
  expect(commands.pluginRunCommand).toHaveBeenCalledOnce();
});
it.each([{ activation: ["on-command:status"] }, { enabled: false }, { status: "failed" }, { hasCode: false }])(
  "does not enable handoff for unsupported plugin metadata %j",
  async (metadata) => {
    usePlugins.setState({ plugins: [{ ...handoffPlugin, ...metadata } as PluginInfo] });
    const card = await openHover();
    expect(card.querySelector('button[aria-label="Import generated conversation…"]')).toBeNull();
    expect(commands.pluginRunCommand).not.toHaveBeenCalled();
  },
);
it("supports an enabled inactive plugin with the explicit activation hook", async () => {
  usePlugins.setState({ plugins: [{ ...handoffPlugin, status: "inactive" }] });
  const card = await openHover();
  expect(card.querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]')!.disabled).toBe(
    false,
  );
});

it.each(["export", "verify"])("aborts and ignores a late %s result from the public backend", async (phase) => {
  const { button, create } = await readyOperation();
  let finish!: (result: Awaited<ReturnType<typeof commands.pluginRunCommand>>) => void;
  vi.mocked(commands.pluginRunCommand).mockImplementation(async (_p, _c, arg) => {
    if (JSON.parse(arg!).op === phase)
      return new Promise((resolve) => {
        finish = resolve;
      });
    return { status: "ok", data: JSON.stringify(receipt) };
  });
  button.click();
  await vi.waitFor(() => expect(finish).toBeDefined());
  setPluginDecorations(plugin, [decoration]);
  await vi.waitFor(() => expect(commands.cancelRequest).toHaveBeenCalled());
  finish({ status: "ok", data: JSON.stringify(receipt) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(create).not.toHaveBeenCalled();
  expect(button.disabled).toBe(true);
});
it("does not create after a cancelled dialog or a changed verification receipt", async () => {
  const { button, create, confirmation } = await readyOperation();
  confirmation.mockResolvedValueOnce(false);
  button.click();
  await vi.waitFor(() => expect(confirmation).toHaveBeenCalledOnce());
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(create).not.toHaveBeenCalled();
  expect(vi.mocked(commands.pluginRunCommand).mock.calls.some((c) => JSON.parse(c[2]!).op === "verify")).toBe(false);
  vi.mocked(commands.pluginRunCommand).mockImplementation(async (_p, _c, arg) => ({
    status: "ok",
    data: JSON.stringify(
      JSON.parse(arg!).op === "verify"
        ? { ...receipt, history: { ...receipt.history, sha256: "e".repeat(64) } }
        : receipt,
    ),
  }));
  button.click();
  await vi.waitFor(() => expect(confirmation).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(create).not.toHaveBeenCalled();
});
it("retains unknown submissions across hover recreation for the same source, domain, and provider", async () => {
  const { button, create, pick } = await readyOperation("unknown-result-provider");
  const notify = vi.fn();
  provideNotificationService({ notify });
  create.mockRejectedValue(new Error("connection lost"));
  button.click();
  await vi.waitFor(() =>
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining("outcome is unknown") }),
    ),
  );
  button.click();
  await Promise.resolve();
  expect(create).toHaveBeenCalledOnce();
  expect(button.disabled).toBe(true);
  setPluginDecorations(plugin, []);
  const reopened = await openHover();
  const nextButton = reopened.querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]')!;
  nextButton.click();
  await vi.waitFor(() => expect(pick).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(create).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: expect.stringContaining("original project's task list") }),
  );
});
it("does not open a created task in a different project after submission", async () => {
  const { button, create } = await readyOperation();
  let finish!: (result: Awaited<ReturnType<typeof commands.agentCreate>>) => void;
  create.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const open = vi.fn();
  const off = registerAction({ id: "agents.openTask", title: "Open task", run: open });
  try {
    button.click();
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    useProject.setState({ project: { root: "/different", trusted: true } as never });
    finish({ status: "ok", data: { id: "created-at-p" } as never });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(create.mock.calls[0]![0].projectRoot).toBe("/p");
    expect(open).not.toHaveBeenCalled();
  } finally {
    off();
  }
});
it.each([
  "wrong plugin",
  "undeclared command",
  "wrong root",
  "short commit",
  "duplicates",
  "over 128",
  "bad line",
  "bad prompt",
])("fails closed for %s at resolve", async (reason) => {
  let changedSource: unknown = source;
  if (reason === "wrong root") changedSource = { ...source, project_root: "/other" };
  if (reason === "short commit") changedSource = { ...source, commits: ["abc123"] };
  if (reason === "duplicates") changedSource = { ...source, commits: [commit, commit] };
  if (reason === "over 128")
    changedSource = { ...source, commits: Array.from({ length: 129 }, (_, i) => i.toString(16).padStart(40, "0")) };
  if (reason === "bad line") changedSource = { ...source, line: 2 };
  if (reason === "bad prompt") changedSource = { ...source, prompt_id: null };
  if (reason === "undeclared command") usePlugins.setState({ plugins: [{ ...handoffPlugin, activation: [] }] });
  if (reason === "wrong plugin") usePlugins.setState({ plugins: [{ ...handoffPlugin, id: "other" }] });
  vi.mocked(commands.pluginRunCommand).mockResolvedValue({
    status: "ok",
    data: JSON.stringify({ schema: "git-ai.handoff.v1", source: changedSource }),
  });
  const card = await openHover();
  const button = card.querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]');
  expect(button === null || button.disabled).toBe(true);
});
it.each(["/p", "/p/s"])("checks repository ancestry with path boundaries for %s", async (repoRoot) => {
  const { create } = await readyOperation();
  _removeEditor(editor);
  editor.view.destroy();
  const nested = { ...ctx, path: "/p/sub/a.ts" };
  useProject.setState({ project: { root: "/p/sub", trusted: true } as never });
  editor = {
    ctx: nested,
    view: new EditorView({
      state: EditorState.create({ doc: "😀text", extensions: [decorationExtension(nested)] }),
      parent: document.body,
    }),
  };
  _addEditor(editor);
  await Promise.resolve();
  vi.mocked(commands.pluginRunCommand).mockImplementation(async (_p, _c, arg) => ({
    status: "ok",
    data: JSON.stringify(
      JSON.parse(arg!).op === "resolve"
        ? {
            schema: "git-ai.handoff.v1",
            source: { ...source, project_root: "/p/sub", path: nested.path },
          }
        : { ...receipt, source: { ...receipt.source, repo_root: repoRoot } },
    ),
  }));
  const card = await openHover({ ...decoration, root: "/p/sub", path: nested.path });
  card.querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]')!.click();
  if (repoRoot === "/p") {
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(create.mock.calls[0]![0].projectRoot).toBe("/p/sub");
  } else {
    await vi.waitFor(() => expect(commands.pluginRunCommand).toHaveBeenCalledTimes(3));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(create).not.toHaveBeenCalled();
  }
});

it("releases an aborted pre-submit flight even if provider discovery never answers", async () => {
  const { button, create } = await readyOperation();
  let finish!: (result: Awaited<ReturnType<typeof commands.agentProviders>>) => void;
  vi.mocked(commands.agentProviders).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  button.click();
  await vi.waitFor(() => expect(commands.agentProviders).toHaveBeenCalledOnce());
  setPluginDecorations(plugin, []);
  const fresh = await openHover();
  fresh.querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]')!.click();
  try {
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  } finally {
    finish({ status: "ok", data: [provider("chosen")] });
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(create).toHaveBeenCalledOnce();
});

it("imports a receipt without an author and explains coverage, defaults, and the quoted source", async () => {
  const { button, create, confirmation } = await readyOperation();
  vi.mocked(commands.pluginRunCommand).mockResolvedValue({
    status: "ok",
    data: JSON.stringify({ ...receipt, source: { ...receipt.source, author: null } }),
  });
  button.click();
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  expect(confirmation.mock.calls[0]![0].message).toContain("expected 3, included 1, redacted 1, dropped 1, missing 0");
  expect(confirmation.mock.calls[0]![0].message).toContain("default or inherited model and permissions");
  const prompt = create.mock.calls[0]![0].prompt;
  expect(prompt.text).toContain('"path":"/p/a.ts","line":1,"prompt_id":"recorded-prompt","commit":"' + commit + '"');
  expect(prompt.text).toContain('"code":"te"');
  expect(prompt.text).not.toContain("preview only");
  expect(prompt.files).toEqual([]);
  expect(prompt.images).toEqual([]);
});
it.each(["zero SHA", "long prompt"])("matches plugin resolve limits for %s", async (reason) => {
  const bounded =
    reason === "zero SHA" ? { ...source, commits: ["0".repeat(40)] } : { ...source, prompt_id: "p".repeat(257) };
  vi.mocked(commands.pluginRunCommand).mockResolvedValue({
    status: "ok",
    data: JSON.stringify({ schema: "git-ai.handoff.v1", source: bounded }),
  });
  const card = await openHover();
  expect(card.querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]')!.disabled).toBe(
    true,
  );
});
it("rejects conserved coverage counts above the plugin's one-million limit", async () => {
  const { button, create, confirmation } = await readyOperation();
  vi.mocked(commands.pluginRunCommand).mockResolvedValue({
    status: "ok",
    data: JSON.stringify({
      ...receipt,
      coverage: { expected: 1000001, included: 1000001, redacted: 0, dropped: 0, missing: 0 },
    }),
  });
  button.click();
  await vi.waitFor(() => expect(commands.pluginRunCommand).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(create).not.toHaveBeenCalled();
  expect(confirmation).not.toHaveBeenCalled();
});
it("rejects an execution domain whose remote project does not match the frozen root", async () => {
  useRemote.setState({
    session: {
      root: "/other",
      host: "remote-host",
      commands: ["plugin_run_command", "agent_providers", "agent_create"],
    } as never,
  });
  const card = await openHover();
  expect(card.querySelector('button[aria-label="Import generated conversation…"]')).toBeNull();
  expect(commands.pluginRunCommand).not.toHaveBeenCalled();
});

it.each(["resolve", "export", "verify"])(
  "reports sanitized permission diagnostics for %s without logging backend secrets",
  async (phase) => {
    const { button, create } = await readyOperation();
    const notify = vi.fn();
    provideNotificationService({ notify });
    vi.mocked(commands.pluginRunCommand).mockImplementation(async (_plugin, _command, arg) => {
      if (JSON.parse(arg!).op === phase)
        return { status: "error", error: { kind: "permissionDenied", message: "PRIVATE_STDERR_TOKEN /secret/file" } };
      return { status: "ok", data: JSON.stringify(receipt) };
    });
    if (phase === "resolve") setPluginDecorations(plugin, []);
    const target =
      phase === "resolve"
        ? (await openHover()).querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]')!
        : button;
    if (phase !== "resolve") target.click();
    await vi.waitFor(() =>
      expect(errorLog.logError).toHaveBeenCalledWith("git-ai conversation handoff", { phase, kind: "permission" }),
    );
    expect(JSON.stringify(vi.mocked(errorLog.logError).mock.calls)).not.toContain("PRIVATE_STDERR_TOKEN");
    if (phase === "resolve") expect(target.title).toContain("Settings › Plugins");
    else
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining("Settings › Plugins") }),
      );
    expect(create).not.toHaveBeenCalled();
  },
);

it.each(["reject", "missing", "disabled"])(
  "reports the known created task when opening is %s without retrying creation",
  async (reason) => {
    const { button, create } = await readyOperation(`open-${reason}-provider`);
    const notify = vi.fn();
    provideNotificationService({ notify });
    const openTask = vi.fn().mockRejectedValue(new Error("PRIVATE_OPEN_FAILURE"));
    const off =
      reason === "missing"
        ? () => {}
        : registerAction({
            id: "agents.openTask",
            title: "Open task",
            enabled: () => reason !== "disabled",
            run: openTask,
          });
    if (reason === "missing") expect(getAction("agents.openTask")).toBeUndefined();
    try {
      button.click();
      await vi.waitFor(() => expect(notify).toHaveBeenCalled());
      expect(notify).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: expect.stringContaining("was created but could not be opened"),
          body: "/p · independent-task",
        }),
      );
      expect(JSON.stringify(notify.mock.calls)).not.toContain("outcome is unknown");
      expect(errorLog.logError).toHaveBeenCalledWith("git-ai conversation handoff", { phase: "open", kind: "unknown" });
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(create).toHaveBeenCalledOnce();
      expect(openTask).toHaveBeenCalledTimes(reason === "reject" ? 1 : 0);
    } finally {
      off();
    }
  },
);

it.each([
  {
    kind: "permission",
    message: "Generation context export unavailable: the plugin is not allowed to run git-ai. PRIVATE_STDERR_TOKEN",
    hint: "Settings › Plugins",
  },
  {
    kind: "invalid-response",
    message: "Invalid context export receipt; update the approved git-ai CLI PRIVATE_STDERR_TOKEN",
    hint: "failed validation",
  },
  {
    kind: "invalid-response",
    message: "Invalid context export failure receipt; update the approved git-ai CLI PRIVATE_STDERR_TOKEN",
    hint: "failed validation",
  },
  {
    kind: "unsupported-cli",
    message: "Generation context export unavailable: approved git-ai lacks --max-json-bytes. PRIVATE_STDERR_TOKEN",
    hint: "does not support the required export protocol",
  },
  {
    kind: "unavailable",
    message: "Blame unavailable: the approved git-ai CLI is unreadable or older than 1.8.10. PRIVATE_STDERR_TOKEN",
    hint: "Conversation handoff is unavailable",
  },
  {
    kind: "unknown",
    message: "Unrecognized output; update the approved git-ai CLI PRIVATE_STDERR_TOKEN",
    hint: "IDE log",
  },
  {
    kind: "stale",
    message: "The generation source changed during export PRIVATE_STDERR_TOKEN",
    hint: "Reopen the hover",
  },
  { kind: "unknown", message: "PRIVATE_STDERR_TOKEN /private/history.json", hint: "IDE log" },
])("classifies $kind plugin failures without exposing raw details", async ({ kind, message, hint }) => {
  const { button, create } = await readyOperation();
  const notify = vi.fn();
  provideNotificationService({ notify });
  vi.mocked(commands.pluginRunCommand).mockResolvedValue({ status: "error", error: { kind: "internal", message } });
  button.click();
  await vi.waitFor(() => expect(notify).toHaveBeenCalled());
  expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ title: expect.stringContaining(hint) }));
  expect(errorLog.logError).toHaveBeenCalledWith("git-ai conversation handoff", { phase: "export", kind });
  expect(JSON.stringify([vi.mocked(errorLog.logError).mock.calls, notify.mock.calls])).not.toContain(
    "PRIVATE_STDERR_TOKEN",
  );
  expect(create).not.toHaveBeenCalled();
});
it("does not log the body of a malformed receipt", async () => {
  const { button, create } = await readyOperation();
  const notify = vi.fn();
  provideNotificationService({ notify });
  vi.mocked(commands.pluginRunCommand).mockResolvedValue({ status: "ok", data: '{"PRIVATE_RECEIPT_TOKEN":' });
  button.click();
  await vi.waitFor(() => expect(notify).toHaveBeenCalled());
  expect(errorLog.logError).toHaveBeenCalledWith("git-ai conversation handoff", {
    phase: "export",
    kind: "invalid-response",
  });
  expect(JSON.stringify([vi.mocked(errorLog.logError).mock.calls, notify.mock.calls])).not.toContain(
    "PRIVATE_RECEIPT_TOKEN",
  );
  expect(create).not.toHaveBeenCalled();
});
it.each(["cancelled", "stale"])("distinguishes %s confirmation without a validation error", async (kind) => {
  const { button, create, confirmation } = await readyOperation();
  const notify = vi.fn();
  provideNotificationService({ notify });
  let answer!: (value: boolean) => void;
  confirmation.mockImplementation(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  button.click();
  await vi.waitFor(() => expect(confirmation).toHaveBeenCalledOnce());
  if (kind === "stale") editor.view.dispatch({ changes: { from: 0, insert: "changed" } });
  answer(false);
  await vi.waitFor(() =>
    expect(errorLog.logError).toHaveBeenCalledWith("git-ai conversation handoff", { phase: "confirmation", kind }),
  );
  expect(JSON.stringify(notify.mock.calls)).not.toContain("failed validation");
  if (kind === "cancelled") expect(notify).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});

it("bounds the source prompt id by UTF-8 bytes like the plugin", async () => {
  vi.mocked(commands.pluginRunCommand).mockResolvedValue({
    status: "ok",
    data: JSON.stringify({
      schema: "git-ai.handoff.v1",
      source: { ...source, prompt_id: "源".repeat(86) },
    }),
  });
  const card = await openHover();
  expect(card.querySelector<HTMLButtonElement>('button[aria-label="Import generated conversation…"]')!.disabled).toBe(
    true,
  );
  expect(errorLog.logError).toHaveBeenCalledWith("git-ai conversation handoff", {
    phase: "resolve",
    kind: "invalid-response",
  });
});

it.each([
  "Generation context export unavailable: the plugin is not allowed to run git-ai.",
  "Generation context export unavailable: approved git-ai lacks --max-json-bytes.",
])("points CLI recovery at the installed plugin executable permission: %s", async (message) => {
  const { button, create } = await readyOperation();
  const notify = vi.fn();
  provideNotificationService({ notify });
  vi.mocked(commands.pluginRunCommand).mockResolvedValue({ status: "error", error: { kind: "internal", message } });
  button.click();
  await vi.waitFor(() => expect(notify).toHaveBeenCalled());
  expect(notify).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: expect.stringContaining("Settings › Plugins › Installed") }),
  );
  expect(notify).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: expect.stringContaining("Permissions › process:git-ai › Choose executable…") }),
  );
  expect(create).not.toHaveBeenCalled();
});

describe("authentication recovery through the attribution hover", () => {
  const notify = vi.fn();
  const openTask = vi.fn();
  let unregister: (() => void)[];
  let locale: "en" | "zh";
  const authMessage = {
    en: "Conversation handoff requires authentication. On the execution host, use the updated git-ai CLI to run git-ai login and sign in again to the currently configured server, then reopen the hover. No task was created.",
    zh: "生成会话交接需要认证。请在执行主机上使用更新后的 git-ai CLI 运行 git-ai login，重新登录当前配置的服务器，然后重新打开悬浮框。未创建任务。",
  };

  beforeEach(async () => {
    locale = "en";
    await setLocale(locale);
    notify.mockClear();
    openTask.mockClear();
    provideNotificationService({ notify });
    // Exercise the real logger; capture only its external console sink.
    vi.mocked(errorLog.logError).mockRestore();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(commands, "cancelRequest").mockResolvedValue(undefined);
    vi.spyOn(commands, "agentProviders").mockResolvedValue({ status: "ok", data: [provider("chosen")] });
    vi.spyOn(commands, "agentCreate").mockResolvedValue({ status: "ok", data: { id: "independent-task" } as never });
    unregister = [
      registerAction(importGeneratedConversationAction),
      registerAction({ id: "agents.openTask", title: "Open task", run: openTask }),
    ];
    render(
      createElement(Fragment, null, createElement(dialogs.InputDialogsHost), createElement(messages.MessagesHost)),
    );
  });

  afterEach(async () => {
    unregister.forEach((off) => off());
    await setLocale("en");
  });

  type Phase = "export" | "verify";
  const phases = ["export", "verify"] as const;
  const defaultReply = (op: string) => ({
    status: "ok" as const,
    data: JSON.stringify(op === "resolve" ? { schema: "git-ai.handoff.v1", source } : receipt),
  });

  function replyAt(phase: Phase, reply: () => ReturnType<typeof commands.pluginRunCommand>) {
    vi.mocked(commands.pluginRunCommand).mockImplementation(async (_plugin, _command, arg) => {
      const op = JSON.parse(arg!).op;
      return op === phase ? reply() : defaultReply(op);
    });
  }

  async function beginImport() {
    const card = await openHover();
    const button = within(card).getByRole("button", {
      name: locale === "zh" ? "导入生成会话…" : "Import generated conversation…",
    });
    expect(button).toBeEnabled();
    await act(async () => fireEvent.click(button));
    const picker = await screen.findByRole("dialog");
    await act(async () =>
      fireEvent.click(within(picker).getByRole("button", { name: locale === "zh" ? "确定" : "OK" })),
    );
    return button;
  }

  async function approveImport(accept = true) {
    const approval = await screen.findByRole("dialog");
    expect(approval.textContent).toContain(receipt.history.sha256);
    expect(commands.agentCreate).not.toHaveBeenCalled();
    const label = accept
      ? locale === "zh"
        ? "创建任务并发送"
        : "Create task and send"
      : locale === "zh"
        ? "取消"
        : "Cancel";
    await act(async () => fireEvent.click(within(approval).getByRole("button", { name: label })));
  }

  async function importFailure(phase: Phase, error: IdeError) {
    replyAt(phase, async () => ({ status: "error", error }));
    await beginImport();
    if (phase === "verify") await approveImport();
    await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
  }

  const authCases = [
    { language: "en", phase: "export" },
    { language: "en", phase: "verify" },
    { language: "zh", phase: "export" },
    { language: "zh", phase: "verify" },
  ] as const;
  it.each(authCases)(
    "offers $language login recovery for $phase authentication failure without creating a task",
    async ({ language, phase }) => {
      locale = language;
      await act(async () => setLocale(locale));
      await importFailure(phase, {
        kind: "internal",
        message: `Generation context ${phase} failed: CAS_AUTH_REQUIRED`,
      });
      expect(notify).toHaveBeenCalledExactlyOnceWith({ level: "error", group: "plugins", title: authMessage[locale] });
      expect(commands.agentCreate).not.toHaveBeenCalled();
      expect(openTask).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledExactlyOnceWith("git-ai conversation handoff", {
        phase,
        kind: "auth-required",
      });
      expect(vi.mocked(commands.pluginRunCommand).mock.calls.map((c) => JSON.parse(c[2]!).op)).toEqual(
        phase === "export" ? ["resolve", "export"] : ["resolve", "export", "verify"],
      );
    },
  );

  describe.each(phases)("%s protocol boundaries", (phase) => {
    const exact = `Generation context ${phase} failed: CAS_AUTH_REQUIRED`;
    it.each([
      { label: "bare code", message: "CAS_AUTH_REQUIRED" },
      { label: "prefix", message: `prefix ${exact}` },
      { label: "suffix", message: `${exact} suffix` },
      { label: "newline", message: `${exact}\n` },
      { label: "CRLF", message: `${exact}\r\n` },
      { label: "NUL", message: `${exact}\0` },
      { label: "unknown phase", message: "Generation context resolve failed: CAS_AUTH_REQUIRED" },
      { label: "case change", message: `Generation context ${phase.toUpperCase()} failed: CAS_AUTH_REQUIRED` },
      { label: "code suffix", message: `${exact}_OTHER` },
      { label: "lowercase code", message: `Generation context ${phase} failed: cas_auth_required` },
      { label: "other failure", message: `Generation context ${phase} failed: CAS_UNAVAILABLE` },
      { label: "mixed messages", message: `${exact}\nGeneration context verify failed: CAS_AUTH_REQUIRED` },
      { label: "long suffix", message: exact + " ".repeat(4096) + "PRIVATE_STDERR_TOKEN" },
      {
        label: "raw receipt",
        message: JSON.stringify({ ...receipt, code: "CAS_AUTH_REQUIRED", secret: "PRIVATE_STDOUT_TOKEN" }),
      },
    ])("keeps $label unknown without exposing raw details", async ({ message }) => {
      await importFailure(phase, {
        kind: "internal",
        message,
        data: {
          type: "tool",
          tool: JSON.stringify({ source, receipt, token: "PRIVATE_CREDENTIAL_TOKEN" }),
          missing: false,
        },
      });
      expect(notify).toHaveBeenCalledExactlyOnceWith({
        level: "error",
        group: "plugins",
        title: "Conversation handoff failed. Check the approved git-ai CLI and IDE log. No task was created.",
      });
      expect(console.error).toHaveBeenCalledExactlyOnceWith("git-ai conversation handoff", { phase, kind: "unknown" });
      expect(commands.agentCreate).not.toHaveBeenCalled();
      expect(openTask).not.toHaveBeenCalled();
    });

    it.each([
      { kind: "permissionDenied", expected: "permission", hint: "plugin permissions" },
      { kind: "outOfSync", expected: "stale", hint: "code source or execution environment changed" },
      { kind: "timedOut", expected: "timeout", hint: "timed out" },
      { kind: "cancelled", expected: "cancelled", hint: "" },
    ] as const)("preserves typed $kind ahead of authentication recovery", async ({ kind, expected, hint }) => {
      await importFailure(phase, { kind, message: exact });
      expect(console.error).toHaveBeenCalledExactlyOnceWith("git-ai conversation handoff", { phase, kind: expected });
      if (kind === "cancelled") expect(notify).not.toHaveBeenCalled();
      else
        expect(notify).toHaveBeenCalledExactlyOnceWith({
          level: kind === "outOfSync" ? "warning" : "error",
          group: "plugins",
          title: expect.stringContaining(hint),
        });
      expect(commands.agentCreate).not.toHaveBeenCalled();
      expect(openTask).not.toHaveBeenCalled();
    });

    it("rejects a malformed receipt without exposing its body", async () => {
      replyAt(phase, async () => ({ status: "ok", data: '{"PRIVATE_RECEIPT_TOKEN":' }));
      await beginImport();
      if (phase === "verify") await approveImport();
      await vi.waitFor(() =>
        expect(console.error).toHaveBeenCalledExactlyOnceWith("git-ai conversation handoff", {
          phase,
          kind: "invalid-response",
        }),
      );
      expect(notify).toHaveBeenCalledExactlyOnceWith({
        level: "error",
        group: "plugins",
        title:
          "Conversation handoff failed validation. No task was created. Refresh attribution and check the approved git-ai CLI and IDE log before trying again.",
      });
      expect(commands.agentCreate).not.toHaveBeenCalled();
      expect(openTask).not.toHaveBeenCalled();
    });
  });
  it("creates exactly one independent task only after confirmation and matching verification", async () => {
    let finish!: (value: Awaited<ReturnType<typeof commands.pluginRunCommand>>) => void;
    replyAt(
      "verify",
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const button = await beginImport();
    const approval = await screen.findByRole("dialog");
    expect(approval.textContent).toContain("agent reading is unverified");
    expect(commands.agentCreate).not.toHaveBeenCalled();
    expect(vi.mocked(commands.pluginRunCommand).mock.calls.map((c) => JSON.parse(c[2]!).op)).toEqual([
      "resolve",
      "export",
    ]);
    await approveImport();
    expect(commands.agentCreate).not.toHaveBeenCalled();
    expect(vi.mocked(commands.pluginRunCommand).mock.calls.map((c) => JSON.parse(c[2]!).op)).toEqual([
      "resolve",
      "export",
      "verify",
    ]);
    await act(async () => fireEvent.click(button));
    await act(async () => finish(defaultReply("verify")));
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledExactlyOnceWith({
        level: "info",
        group: "plugins",
        title: "Independent task created; agent history reading is unverified.",
        body: "/p · independent-task",
      }),
    );
    await act(async () => fireEvent.click(button));
    expect(commands.agentCreate).toHaveBeenCalledExactlyOnceWith({
      projectRoot: "/p",
      provider: "chosen",
      config: [],
      isolation: "local",
      base: null,
      prompt: { text: expect.stringContaining(receipt.history.sha256), files: [], images: [] },
    });
    expect(openTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arg: "independent-task" }));
    expect(console.error).not.toHaveBeenCalled();
  });

  it("does not verify or create after the user cancels confirmation", async () => {
    replyAt("export", async () => defaultReply("export"));
    await beginImport();
    await approveImport(false);
    await vi.waitFor(() =>
      expect(console.error).toHaveBeenCalledExactlyOnceWith("git-ai conversation handoff", {
        phase: "confirmation",
        kind: "cancelled",
      }),
    );
    expect(vi.mocked(commands.pluginRunCommand).mock.calls.map((c) => JSON.parse(c[2]!).op)).toEqual([
      "resolve",
      "export",
    ]);
    expect(notify).not.toHaveBeenCalled();
    expect(commands.agentCreate).not.toHaveBeenCalled();
    expect(openTask).not.toHaveBeenCalled();
  });

  it("rejects a valid but changed verification receipt after confirmation", async () => {
    replyAt("verify", async () => ({
      status: "ok",
      data: JSON.stringify({ ...receipt, history: { ...receipt.history, sha256: "c".repeat(64) } }),
    }));
    await beginImport();
    await approveImport();
    await vi.waitFor(() =>
      expect(console.error).toHaveBeenCalledExactlyOnceWith("git-ai conversation handoff", {
        phase: "verify",
        kind: "invalid-response",
      }),
    );
    expect(commands.agentCreate).not.toHaveBeenCalled();
    expect(openTask).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledExactlyOnceWith({
      level: "error",
      group: "plugins",
      title: expect.stringContaining("failed validation"),
    });
  });

  it.each(phases)("ignores late %s authentication failure after the project changes", async (phase) => {
    let finish!: (value: Awaited<ReturnType<typeof commands.pluginRunCommand>>) => void;
    replyAt(
      phase,
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await beginImport();
    if (phase === "verify") await approveImport();
    await act(async () => {
      useProject.setState({ project: { root: "/other", trusted: true } as never });
      finish({
        status: "error",
        error: { kind: "internal", message: `Generation context ${phase} failed: CAS_AUTH_REQUIRED` },
      });
    });
    await vi.waitFor(() =>
      expect(console.error).toHaveBeenCalledExactlyOnceWith("git-ai conversation handoff", { phase, kind: "stale" }),
    );
    expect(notify).toHaveBeenCalledExactlyOnceWith({
      level: "warning",
      group: "plugins",
      title: expect.stringContaining("code source or execution environment changed"),
    });
    expect(commands.agentCreate).not.toHaveBeenCalled();
    expect(openTask).not.toHaveBeenCalled();
  });
});
