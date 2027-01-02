import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { keyboardDispatchSuspended } from "@/platform/keymap";
import type { PluginInfo, RemoteSession } from "@/bindings";
import { useRemote } from "@/platform/remote";
import {
  notifyHttpEnvironmentChanged,
  provideAgentsService,
  provideHttpClientEnvironmentService,
  provideNotificationService,
  useConsoleRules,
  useStatusInfo,
} from "@/workbench/contributions";
import { MessagesHost } from "@/workbench/messages";
import { StatusInfo } from "@/workbench/StatusBar";
import { createMemoryPluginsBackend, setPluginsBackend, type PluginsBackend } from "./backend";
import { handlePluginRequest, handleRuntimeEvent, refreshEventKinds, startRuntimeUi } from "./runtimeUi";
import { usePlugins } from "./store";

const URL_FROM_SERVER = "https://example.com/login?state=abc&redirect=https%3A%2F%2Fexample.org%2Fcallback";
const remote: RemoteSession = {
  target: { kind: "ssh", config: "box" },
  root: "/srv/app",
  host: "box",
  os: "linux",
  commands: [],
};

describe("links and clipboard writes from a remote plugin", () => {
  let open: ReturnType<typeof vi.spyOn>;
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    open = vi.spyOn(window, "open").mockImplementation(() => null);
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    useRemote.setState({ session: remote });
    render(<MessagesHost />);
  });

  afterEach(() => {
    open.mockRestore();
    useRemote.setState({ session: null });
  });

  it("opens a link only after the user confirms its full address", async () => {
    act(() => void handleRuntimeEvent({ type: "openUrl", pluginId: "p", url: URL_FROM_SERVER }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(URL_FROM_SERVER);
    expect(open).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(within(dialog).getByRole("button", { name: "Open" })));
    expect(open).toHaveBeenCalledWith(URL_FROM_SERVER, "_blank", "noopener");
  });

  it("opens nothing when the user cancels", async () => {
    act(() => void handleRuntimeEvent({ type: "openUrl", pluginId: "p", url: URL_FROM_SERVER }));
    const dialog = await screen.findByRole("dialog");
    await act(async () => void fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" })));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("does not ask about addresses it would never open", async () => {
    act(() => void handleRuntimeEvent({ type: "openUrl", pluginId: "p", url: "file:///etc/passwd" }));
    await act(async () => {});
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("copies only after the user confirms the text", async () => {
    act(() => void handleRuntimeEvent({ type: "copyToClipboard", pluginId: "p", text: "token-123" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("token-123");
    expect(writeText).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(within(dialog).getByRole("button", { name: "Copy" })));
    expect(writeText).toHaveBeenCalledWith("token-123");
  });

  it("copies nothing when the user cancels", async () => {
    act(() => void handleRuntimeEvent({ type: "copyToClipboard", pluginId: "p", text: "token-123" }));
    const dialog = await screen.findByRole("dialog");
    await act(async () => void fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" })));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("previews long text shortened, and copies all of it", async () => {
    const text = `${"a".repeat(2000)}TAIL`;
    act(() => void handleRuntimeEvent({ type: "copyToClipboard", pluginId: "p", text }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).not.toHaveTextContent("TAIL");
    expect(dialog).toHaveTextContent(/2,?004 characters in total/);
    await act(async () => void fireEvent.click(within(dialog).getByRole("button", { name: "Copy" })));
    expect(writeText).toHaveBeenCalledWith(text);
  });

  it("acts at once for plugins running on this machine", () => {
    useRemote.setState({ session: null });
    handleRuntimeEvent({ type: "copyToClipboard", pluginId: "p", text: "local" });
    handleRuntimeEvent({ type: "openUrl", pluginId: "p", url: "https://example.com/" });
    expect(writeText).toHaveBeenCalledWith("local");
    expect(open).toHaveBeenCalledWith("https://example.com/", "_blank", "noopener");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("clipboard reads for a plugin command", () => {
  let answerClipboard: ReturnType<typeof vi.fn<PluginsBackend["answerClipboard"]>>;
  let readText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    answerClipboard = vi.fn<PluginsBackend["answerClipboard"]>().mockResolvedValue(undefined);
    setPluginsBackend({ ...createMemoryPluginsBackend(), answerClipboard });
    readText = vi.fn().mockResolvedValue("curl https://example.com");
    Object.defineProperty(navigator, "clipboard", { value: { readText }, configurable: true });
    render(<MessagesHost />);
  });

  afterEach(() => {
    setPluginsBackend(null);
    useRemote.setState({ session: null });
  });

  const request = (requestId: string) =>
    act(() => void handleRuntimeEvent({ type: "clipboardRequested", pluginId: "p", requestId }));

  it("answers at once with this machine's clipboard for plugins running here", async () => {
    request("1");
    await vi.waitFor(() =>
      expect(answerClipboard).toHaveBeenCalledWith("1", {
        kind: "content",
        text: "curl https://example.com",
        png: null,
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("answers an empty clipboard as empty, and a failed read as failed", async () => {
    readText.mockResolvedValueOnce("");
    request("2");
    await vi.waitFor(() =>
      expect(answerClipboard).toHaveBeenCalledWith("2", { kind: "content", text: null, png: null }),
    );
    readText.mockRejectedValueOnce(new Error("Read permission denied."));
    request("3");
    await vi.waitFor(() =>
      expect(answerClipboard).toHaveBeenCalledWith("3", { kind: "failed", message: "Read permission denied." }),
    );
  });

  it("reads for a remote plugin only after the user allows it", async () => {
    useRemote.setState({ session: remote });
    request("4");
    let dialog = await screen.findByRole("dialog");
    expect(readText).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" })));
    await vi.waitFor(() => expect(answerClipboard).toHaveBeenCalledWith("4", { kind: "refused" }));
    expect(readText).not.toHaveBeenCalled();

    request("5");
    dialog = await screen.findByRole("dialog");
    await act(async () => void fireEvent.click(within(dialog).getByRole("button", { name: "Allow" })));
    await vi.waitFor(() =>
      expect(answerClipboard).toHaveBeenCalledWith("5", {
        kind: "content",
        text: "curl https://example.com",
        png: null,
      }),
    );
  });

  it("closes the question when the plugin stops waiting", async () => {
    useRemote.setState({ session: remote });
    request("6");
    await screen.findByRole("dialog");
    act(() => void handleRuntimeEvent({ type: "promptClosed", promptId: "6" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(answerClipboard).not.toHaveBeenCalled();
  });
});

describe("agent task handoff from a plugin", () => {
  afterEach(() => provideAgentsService(undefined));

  it("opens the task with its prompt through the agents service", () => {
    const openTaskWithPrompt = vi.fn();
    provideAgentsService({ openTaskWithPrompt });
    expect(handleRuntimeEvent({ type: "openAgentTask", taskId: "t1", prompt: "Summarize the diff" })).toBe(true);
    expect(openTaskWithPrompt).toHaveBeenCalledWith("t1", "Summarize the diff");
  });

  it("is handled gracefully when this window has no agents service", () => {
    provideAgentsService(undefined);
    expect(handleRuntimeEvent({ type: "openAgentTask", taskId: "t1", prompt: "Summarize the diff" })).toBe(true);
  });
});

describe("console rules from a plugin", () => {
  it("replace that plugin's rules and go away with an empty list", () => {
    const rule = {
      pattern: "JOB-\\d+",
      ignoreCase: false,
      foreground: "cyan",
      background: null,
      styles: [],
      wholeLine: false,
      enabled: true,
    };
    expect(handleRuntimeEvent({ type: "consoleRulesChanged", pluginId: "acme.grep", rules: [rule] })).toBe(true);
    expect(useConsoleRules.getState().providers.get("acme.grep")).toEqual([rule]);
    handleRuntimeEvent({ type: "consoleRulesChanged", pluginId: "acme.grep", rules: [] });
    expect(useConsoleRules.getState().providers.has("acme.grep")).toBe(false);
  });
});

describe("HTTP client environment sync with a plugin", () => {
  const envs: Record<string, string> = {};

  beforeEach(() => {
    for (const k of Object.keys(envs)) delete envs[k];
    provideHttpClientEnvironmentService({
      environmentsByFile: () => ({ ...envs }),
      setEnvironment: (path, environment) => {
        if (environment) envs[path] = environment;
        else delete envs[path];
        notifyHttpEnvironmentChanged(path, environment);
      },
    });
  });

  afterEach(() => {
    provideHttpClientEnvironmentService(undefined);
    setPluginsBackend(createMemoryPluginsBackend());
  });

  it("updates native HTTP client environment when a plugin requests a change", () => {
    const file = "/work/demo.http";
    expect(
      handleRuntimeEvent({
        type: "httpEnvironmentChanged",
        pluginId: "openidea.http-client",
        path: file,
        environment: "pre",
      }),
    ).toBe(true);
    expect(envs[file]).toBe("pre");

    handleRuntimeEvent({
      type: "httpEnvironmentChanged",
      pluginId: "openidea.http-client",
      path: file,
      environment: null,
    });
    expect(envs[file]).toBeUndefined();
  });

  it("emits httpEnvironmentChanged workbench event when native HTTP environment changes", async () => {
    const postEvents = vi.fn().mockResolvedValue(undefined);
    const base = createMemoryPluginsBackend();
    setPluginsBackend({
      ...base,
      eventKinds: vi.fn().mockResolvedValue(["http-environment-changed"]),
      postEvents,
    });

    const stop = startRuntimeUi();
    try {
      refreshEventKinds();
      await Promise.resolve();
      await Promise.resolve();

      notifyHttpEnvironmentChanged("/work/demo.http", "fat");
      await vi.waitFor(() =>
        expect(postEvents).toHaveBeenCalledWith(
          expect.arrayContaining([
            { kind: "httpEnvironmentChanged", value: { path: "/work/demo.http", environment: "fat" } },
          ]),
        ),
      );
    } finally {
      stop();
    }
  });
});

describe("plugin notification muting scope", () => {
  const notify = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    provideNotificationService({ notify });
  });

  afterEach(() => {
    provideNotificationService({ notify: () => {} });
  });

  it("keys a plugin balloon per plugin so one plugin's mute cannot silence another's", () => {
    act(
      () =>
        void handlePluginRequest({
          type: "notification",
          pluginId: "alpha",
          level: "info",
          title: "Sync done",
          body: "ok",
          actions: [],
        }),
    );
    act(
      () =>
        void handlePluginRequest({
          type: "notification",
          pluginId: "beta",
          level: "info",
          title: "Sync done",
          body: "ok",
          actions: [],
        }),
    );
    expect(notify.mock.calls.map((c) => (c[0] as { muteId?: string }).muteId)).toEqual([
      "plugins:alpha:Sync done",
      "plugins:beta:Sync done",
    ]);
  });
});

describe("plugin read-key prompt", () => {
  let answerPrompt: ReturnType<typeof vi.fn<PluginsBackend["answerPrompt"]>>;
  let views: EditorView[] = [];

  beforeEach(() => {
    answerPrompt = vi.fn<PluginsBackend["answerPrompt"]>().mockResolvedValue(undefined);
    setPluginsBackend({ ...createMemoryPluginsBackend(), answerPrompt });
    usePlugins.setState({ plugins: [{ id: "p", name: "Lint" } as PluginInfo] });
    useStatusInfo.setState({ text: null, seq: 0 });
    views = [];
  });

  afterEach(() => {
    for (const view of views.splice(0)) {
      view.destroy();
      view.dom.remove();
    }
    _setActiveEditor(null);
    usePlugins.setState({ plugins: [] });
    useStatusInfo.setState({ text: null, seq: 0 });
    setPluginsBackend(null);
    vi.restoreAllMocks();
  });

  function focusedEditor(doc = "abc") {
    const view = new EditorView({ doc, parent: document.body });
    views.push(view);
    _setActiveEditor({ view, ctx: {} as TextEditorHandle["ctx"] });
    view.focus();
    expect(view.hasFocus).toBe(true);
    return view;
  }

  const request = (promptId: string) =>
    act(
      () =>
        void handleRuntimeEvent({
          type: "promptRequested",
          pluginId: "p",
          promptId,
          prompt: { kind: "readKey" },
        }),
    );

  it("consumes the next key of the focused editor and answers with KeyboardEvent.key", async () => {
    const view = focusedEditor();
    render(<StatusInfo />);
    const reachedEditor = vi.fn();
    view.contentDOM.addEventListener("keydown", reachedEditor);
    request("1");
    expect(keyboardDispatchSuspended()).toBe(true);
    expect(await screen.findByRole("status")).toHaveTextContent("Lint is waiting for a key press");
    let event: KeyboardEvent | undefined;
    act(() => {
      event = new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true });
      view.contentDOM.dispatchEvent(event);
    });
    await vi.waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("1", ["Backspace"]));
    await vi.waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(event?.defaultPrevented).toBe(true);
    expect(reachedEditor).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("abc");
    expect(keyboardDispatchSuspended()).toBe(false);
  });

  it("ignores auto-repeat, IME composition and bare modifier keys", async () => {
    const view = focusedEditor();
    request("2");
    act(() => {
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key: "a", repeat: true, bubbles: true, cancelable: true }),
      );
      const composing = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
      Object.defineProperty(composing, "isComposing", { value: true });
      view.contentDOM.dispatchEvent(composing);
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Process", bubbles: true, cancelable: true }));
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Shift", shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    await Promise.resolve();
    expect(answerPrompt).not.toHaveBeenCalled();
    act(() => {
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("2", ["Enter"]));

    answerPrompt.mockClear();
    request("2b");
    act(() => {
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("2b", ["Escape"]));
  });

  it("answers null when no editor is focused or focus leaves it", async () => {
    render(<StatusInfo />);
    request("3");
    await vi.waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("3", null));
    expect(screen.queryByRole("status")).toBeNull();
    answerPrompt.mockClear();

    const view = focusedEditor();
    request("4");
    expect(keyboardDispatchSuspended()).toBe(true);
    expect(await screen.findByRole("status")).toHaveTextContent("Lint is waiting for a key press");
    act(() => view.contentDOM.blur());
    await vi.waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("4", null));
    await vi.waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(keyboardDispatchSuspended()).toBe(false);
  });

  it("stops waiting and resumes keys when the prompt is closed", async () => {
    const view = focusedEditor();
    render(<StatusInfo />);
    request("5");
    expect(keyboardDispatchSuspended()).toBe(true);
    expect(await screen.findByRole("status")).toHaveTextContent("Lint is waiting for a key press");
    act(() => void handleRuntimeEvent({ type: "promptClosed", promptId: "5" }));
    expect(keyboardDispatchSuspended()).toBe(false);
    await vi.waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    act(() => {
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }));
    });
    await Promise.resolve();
    expect(answerPrompt).not.toHaveBeenCalled();
  });

  it("clears the status hint when prompt setup fails", async () => {
    const view = focusedEditor();
    render(<StatusInfo />);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(view.contentDOM, "addEventListener").mockImplementationOnce(() => {
      throw new Error("listener setup failed");
    });
    request("6");
    await vi.waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("6", null));
    expect(screen.queryByRole("status")).toBeNull();
    expect(keyboardDispatchSuspended()).toBe(false);
    expect(warn).toHaveBeenCalled();
  });
});
