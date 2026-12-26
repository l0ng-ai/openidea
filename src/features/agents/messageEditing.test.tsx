import { conversationOf } from "@/test/conversation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AgentEntry, AgentTask } from "@/bindings";
import { useFormFactor } from "@/platform/formFactor";
import { useProject } from "@/platform/project";

const ipc = vi.hoisted(() => ({
  rollback: vi.fn(),
  image: vi.fn(),
  prompt: vi.fn(),
  cancel: vi.fn(),
  confirm: vi.fn(),
}));
vi.mock("@/workbench/messages", () => ({ confirm: ipc.confirm }));
const entries: AgentEntry[] = [
  {
    type: "user",
    text: "Original message",
    attachments: [],
    sentMs: 1,
    doneMs: 2,
    steered: false,
  },
  { type: "agent", text: "Original answer" },
];

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: {
    get agentConversation() {
      return conversationOf(this.agentEntries);
    },
    agentEntries: async () => ({ status: "ok", data: entries }),
    agentChanges: async () => ({ status: "ok", data: [] }),
    agentGroupedChanges: async () => ({
      status: "ok",
      data: { uncommitted: [], commits: [] },
    }),
    vcsBranchInfo: async () => ({ status: "ok", data: { head: "main" } }),
    agentRollback: ipc.rollback,
    agentEntryImage: ipc.image,
    agentPrompt: ipc.prompt,
    agentCancel: ipc.cancel,
  },
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: () => Promise.resolve(() => {}),
  }),
}));

import { ContextMenuHost } from "@/ui";
import { SessionEditor } from "./SessionEditor";
import styles from "./Session.module.css";
import { textOf, typeIn } from "./composerTesting";
import { registerActions } from "@/platform/actions";
import { composerDraft, rollBackTo, rerunFrom, sendMessage, updateComposer, useAgents } from "./store";
import { bindMobileImages, clearMobileImages } from "./mobileImages";
import { replyActions } from "./replyActions";

const task: AgentTask = {
  id: "editing",
  title: "Test task",
  provider: "codex",
  status: "ready",
  isolation: "local",
  model: null,
  cwd: "/project",
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 0,
  updatedMs: 0,
  config: [],
  commands: [],
  usage: null,
  queue: [],
  capabilities: { fork: true, rollback: true, steer: true, images: true },
};

let returnDispose: () => void;
afterEach(() => returnDispose());

beforeEach(() => {
  const dispose = registerActions(replyActions);
  returnDispose = dispose;
  ipc.confirm.mockReset().mockResolvedValue(true);
  ipc.rollback.mockReset().mockResolvedValue({ status: "ok", data: null });
  ipc.prompt.mockReset().mockResolvedValue({ status: "ok", data: null });
  ipc.cancel.mockReset().mockResolvedValue({ status: "ok", data: null });
  useAgents.setState({
    loaded: true,
    tasks: new Map([[task.id, task]]),
    entries: new Map(),
    composers: new Map(),
    focus: null,
  });
});

it("keeps the transcript and running session when a fresh-session rerun is cancelled", async () => {
  ipc.confirm.mockResolvedValue(false);
  useAgents.setState({
    tasks: new Map([[task.id, { ...task, status: "running" }]]),
    entries: new Map([[task.id, entries]]),
  });
  await rerunFrom(task.id, 0, "Replacement");
  expect(ipc.confirm).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringContaining("clears the entire conversation"),
    }),
  );
  expect(ipc.cancel).not.toHaveBeenCalled();
  expect(ipc.rollback).not.toHaveBeenCalled();
  expect(ipc.prompt).not.toHaveBeenCalled();
  expect(useAgents.getState().entries.get(task.id)).toEqual(entries);
});

it("confirms before rerunning a later turn when confirmRewind is requested", async () => {
  ipc.confirm.mockResolvedValue(false);
  expect(await rerunFrom(task.id, 1, "Follow up", [], { title: "Run Again From Here", later: true })).toBe(false);
  expect(ipc.confirm).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "Run Again From Here",
      message: expect.stringContaining("files the agent changed since"),
    }),
  );
  expect(ipc.rollback).not.toHaveBeenCalled();
  expect(ipc.prompt).not.toHaveBeenCalled();
});

describe("rolling back to a message", () => {
  const waiting = { ...task, status: "needsInput" as const };
  const ended = { ...waiting, turnEnded: true };

  it.each([
    ["rollback", 0],
    ["rollback", 1],
    ["rerun", 1],
  ] as const)("does not cancel an ended turn before %s at turn %i", async (action, turn) => {
    useAgents.setState({ tasks: new Map([[task.id, ended]]) });
    const running = action === "rollback" ? rollBackTo(task.id, turn, "Original") : rerunFrom(task.id, turn, "Edited");
    try {
      await waitFor(() => expect(ipc.cancel.mock.calls.length + ipc.rollback.mock.calls.length).toBeGreaterThan(0));
      expect(ipc.cancel).not.toHaveBeenCalled();
      expect(ipc.rollback).toHaveBeenCalledExactlyOnceWith(task.id, turn, true);
      if (action === "rerun") {
        await running;
        expect(ipc.prompt).toHaveBeenCalledExactlyOnceWith(task.id, { text: "Edited", files: [], images: [] }, false);
        expect(ipc.rollback).toHaveBeenCalledBefore(ipc.prompt);
      }
    } finally {
      useAgents.setState({ tasks: new Map([[task.id, task]]) });
      await running;
    }
  });

  it("continues rollback when a waiting turn ends after cancellation", async () => {
    useAgents.setState({ tasks: new Map([[task.id, waiting]]) });
    const running = rollBackTo(task.id, 1, "Original");
    try {
      await waitFor(() => expect(ipc.cancel).toHaveBeenCalledExactlyOnceWith(task.id, null));
      expect(ipc.rollback).not.toHaveBeenCalled();
      useAgents.setState({ tasks: new Map([[task.id, ended]]) });
      await waitFor(() => expect(ipc.rollback).toHaveBeenCalledExactlyOnceWith(task.id, 1, true));
    } finally {
      useAgents.setState({ tasks: new Map([[task.id, task]]) });
      await running;
    }
  });

  it("requires the original image before removing its source turn on a phone", async () => {
    const image = { mimeType: "image/png", data: "", name: "shot.png" };
    bindMobileImages(
      task.id,
      null,
      [{ type: "user", text: "Original", images: [image], attachments: ["shot.png"] }],
      [{ entry: 4, index: 0, hash: "shot", width: 10, height: 10 }],
      4,
    );
    ipc.image.mockRejectedValueOnce(new Error("Disconnected"));
    await expect(rollBackTo(task.id, 1, "Original", [image])).rejects.toThrow("Disconnected");
    expect(ipc.rollback).not.toHaveBeenCalled();
    ipc.image.mockResolvedValueOnce({ status: "ok", data: "AAA" });
    await rollBackTo(task.id, 1, "Original", [image]);
    expect(ipc.rollback).toHaveBeenCalledExactlyOnceWith(task.id, 1, true);
    expect(composerDraft(task.id).images).toEqual([{ ...image, data: "AAA" }]);
    clearMobileImages();
  });

  it.each([0, 1])("stops before rollback and restores text/images without sending (turn %s)", async (turn) => {
    const image = { mimeType: "image/png", data: "AAA", name: "shot.png" };
    useAgents.setState({
      tasks: new Map([[task.id, { ...task, status: "running" }]]),
    });
    updateComposer(task.id, { text: "Draft" });
    const running = rollBackTo(task.id, turn, "Original", [image]);
    await waitFor(() => expect(ipc.cancel).toHaveBeenCalledTimes(1));
    expect(ipc.rollback).not.toHaveBeenCalled();
    useAgents.setState({ tasks: new Map([[task.id, task]]) });
    await running;
    expect(ipc.rollback).toHaveBeenCalledExactlyOnceWith(task.id, turn, true);
    expect(ipc.prompt).not.toHaveBeenCalled();
    expect(composerDraft(task.id)).toEqual({
      text: "Original\nDraft",
      images: [image],
      files: [],
    });
    expect(useAgents.getState().focus?.key).toBe(task.id);
  });

  it("keeps the draft and avoids rollback when the agent does not stop in time", async () => {
    vi.useFakeTimers();
    try {
      useAgents.setState({
        tasks: new Map([[task.id, { ...task, status: "running" }]]),
      });
      const result = expect(rollBackTo(task.id, 1, "Original")).rejects.toThrow("The agent is still stopping");
      await vi.advanceTimersByTimeAsync(15_000);
      await result;
      expect(ipc.rollback).not.toHaveBeenCalled();
      expect(composerDraft(task.id).text).toBe("Original");
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers the original prompt when rollback fails", async () => {
    ipc.rollback.mockResolvedValue({
      status: "error",
      error: { kind: "internal", message: "Rollback failed" },
    });
    await expect(rollBackTo(task.id, 1, "Original")).rejects.toThrow("Rollback failed");
    expect(composerDraft(task.id).text).toBe("Original");
    expect(ipc.prompt).not.toHaveBeenCalled();
  });

  it("confirms before rolling back and guards repeated clicks", async () => {
    const transcript = [...entries, { ...entries[0]!, text: "Follow up" } as AgentEntry, entries[1]!];
    useAgents.setState({ entries: new Map([[task.id, transcript]]) });
    let answer!: (ok: boolean) => void;
    ipc.confirm.mockReturnValue(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
    );
    render(<SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />);
    const user = userEvent.setup();
    const retract = screen.getAllByRole("button", {
      name: "Roll Back to Here",
    })[0]!;
    await user.click(retract);
    await user.click(retract);
    expect(ipc.confirm).toHaveBeenCalledTimes(1);
    expect(ipc.rollback).not.toHaveBeenCalled();
    await act(async () => answer(false));
    expect(useAgents.getState().entries.get(task.id)).toEqual(transcript);
    ipc.confirm.mockResolvedValue(true);
    await user.click(retract);
    await waitFor(() => expect(ipc.rollback).toHaveBeenCalledExactlyOnceWith(task.id, 0, true));
    expect(composerDraft(task.id).text).toBe("Original message");
  });

  it("labels an expired file checkpoint and keeps a later turn available", async () => {
    const transcript = [...entries, { ...entries[0]!, text: "Follow up" } as AgentEntry, entries[1]!];
    useAgents.setState({
      tasks: new Map([[task.id, { ...task, expiredCheckpoints: { baseline: true, turns: 1 } }]]),
      entries: new Map([[task.id, transcript]]),
    });
    render(<SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />);
    const unavailable = await screen.findByRole("button", {
      name: "File rollback is unavailable because this checkpoint expired.",
    });
    expect(unavailable).toBeDisabled();
    expect(screen.getByRole("button", { name: "Roll Back to Here" })).toBeEnabled();
    await userEvent.click(unavailable);
    expect(ipc.rollback).not.toHaveBeenCalled();
    expect(useAgents.getState().entries.get(task.id)).toEqual(transcript);
  });
});

it("quotes an own message in the composer, after what is typed there", async () => {
  useAgents.setState({ entries: new Map([[task.id, entries]]) });
  updateComposer(task.id, { text: "Typed" });
  render(<SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />);
  await userEvent.click(screen.getAllByRole("button", { name: "Quote" })[0]!);
  expect(composerDraft(task.id).text.trim()).toBe("Typed\n\n> Original message");
});

it("opens the original message for editing and still confirms rollback from the phone menu", async () => {
  const initial = useFormFactor.getState();
  useFormFactor.setState({ formFactor: "phone", touch: true });
  try {
    useAgents.setState({ entries: new Map([[task.id, entries]]) });
    ipc.confirm.mockResolvedValue(false);
    render(<SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />);
    const user = userEvent.setup();
    const more = await screen.findByRole("button", { name: "Message Actions" });
    await user.click(more);
    await user.click(screen.getByRole("menuitem", { name: "Roll Back to Here" }));
    await waitFor(() => expect(ipc.confirm).toHaveBeenCalledOnce());
    expect(ipc.rollback).not.toHaveBeenCalled();
    await user.click(more);
    await user.click(screen.getByRole("menuitem", { name: "Edit" }));
    expect(textOf(screen.getAllByRole("textbox", { name: "Message" })[0]!)).toBe("Original message");
    expect(screen.queryByRole("button", { name: "Message Actions" })).toBeNull();
    expect(ipc.prompt).not.toHaveBeenCalled();
  } finally {
    act(() => useFormFactor.setState(initial));
  }
});

async function edit() {
  render(<SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Edit" }));
  const box = screen.getAllByRole("textbox", { name: "Message" })[0]!;
  typeIn(box, "Edited message");
  return {
    user,
    box,
    send: screen.getAllByRole("button", { name: "Send" })[0]!,
  };
}

it.each([false, true])("recovers images after failed regeneration (new draft: %s)", async (draft) => {
  const image = { mimeType: "image/png", data: "AAA", name: "shot.png" };
  const added = { mimeType: "image/png", data: "BBB", name: "added.png" };
  useAgents.setState({
    entries: new Map([
      [
        task.id,
        [
          {
            type: "user",
            text: "Original message",
            attachments: [image.name],
            images: [image],
            steered: false,
          },
          entries[1]!,
        ],
      ],
    ]),
  });
  ipc.rollback.mockImplementation(async () => {
    useAgents.setState({ entries: new Map([[task.id, []]]) });
    return { status: "ok", data: null };
  });
  let finish!: (value: unknown) => void;
  ipc.prompt.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  const running = replyActions
    .find((a) => a.id === "agents.regenerateReply")!
    .run({ ctx: {}, arg: { task: task.id, turn: 0 } });
  await waitFor(() => expect(ipc.prompt).toHaveBeenCalledTimes(1));
  const files = draft ? [{ path: "/project/a.ts", rel: "a.ts" }] : [];
  if (draft)
    updateComposer(task.id, {
      text: "Another draft @a.ts",
      files,
      images: [added],
    });
  finish({
    status: "error",
    error: { kind: "internal", message: "Send failed" },
  });
  await running;
  const expected = {
    text: draft ? "Original message\nAnother draft @a.ts" : "Original message",
    files,
    images: draft ? [image, added] : [image],
  };
  expect(composerDraft(task.id)).toEqual(expected);
  expect(useAgents.getState().focus?.key).toBe(task.id);
  await sendMessage(task.id, false);
  expect(ipc.prompt).toHaveBeenLastCalledWith(task.id, { ...expected, files: files.map((f) => f.path) }, false);
  expect(ipc.rollback).toHaveBeenCalledTimes(1);
});

describe("a sent message with images", () => {
  afterEach(() => {
    entries[0] = {
      type: "user",
      text: "Original message",
      attachments: [],
      sentMs: 1,
      doneMs: 2,
      steered: false,
    };
  });

  it("shows the images and lists only the files as chips", async () => {
    entries[0] = {
      type: "user",
      text: "Look",
      attachments: ["a.ts", "shot.png"],
      images: [{ mimeType: "image/png", data: "AAA", name: "shot.png" }],
      sentMs: 1,
      doneMs: 2,
      steered: false,
    };
    render(<SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />);
    const img = await screen.findByRole("img", { name: "shot.png" });
    expect(img).toHaveAttribute("src", "data:image/png;base64,AAA");
    expect(screen.getByText("a.ts")).toBeInTheDocument();
    expect(screen.queryByText("shot.png")).not.toBeInTheDocument();
    entries[0] = {
      type: "user",
      text: "Original message",
      attachments: [],
      sentMs: 1,
      doneMs: 2,
      steered: false,
    };
  });

  it("opens an image in a dialog and keeps the images when editing, minus the removed ones", async () => {
    entries[0] = {
      type: "user",
      text: "Look",
      attachments: ["a.png", "b.png"],
      images: [
        { mimeType: "image/png", data: "AAA", name: "a.png" },
        { mimeType: "image/png", data: "BBB", name: "b.png" },
      ],
      sentMs: 1,
      doneMs: 2,
      steered: false,
    };
    render(<SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "a.png" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getAllByRole("img", { name: "a.png" })).toHaveLength(2);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getAllByRole("button", { name: "Remove Image" })).toHaveLength(2);
    await user.click(screen.getAllByRole("button", { name: "Remove Image" })[0]!);
    expect(screen.getAllByRole("button", { name: "Remove Image" })).toHaveLength(1);
    expect(screen.queryByRole("img", { name: "a.png" })).not.toBeInTheDocument();
    await user.click(screen.getAllByRole("button", { name: "Send" })[0]!);
    await waitFor(() => expect(ipc.prompt).toHaveBeenCalledTimes(1));
    expect(ipc.prompt.mock.calls[0]![1].images).toEqual([{ mimeType: "image/png", data: "BBB", name: "b.png" }]);
    entries[0] = {
      type: "user",
      text: "Original message",
      attachments: [],
      sentMs: 1,
      doneMs: 2,
      steered: false,
    };
  });
});

describe("editing a sent agent message", () => {
  it("names the icon-only edit-and-resend action and disables empty edits", async () => {
    const { box, send } = await edit();
    expect(send.textContent).toBe("");
    expect(send).toHaveAttribute("data-tooltip", "Send");
    expect(send).toBeEnabled();
    typeIn(box, "");
    expect(send).toBeDisabled();
  });

  it("keeps Enter, Shift+Enter and IME confirmation for editing", async () => {
    const { box } = await edit();
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true, isComposing: true });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true, keyCode: 229 });
    expect(ipc.rollback).not.toHaveBeenCalled();
    expect(textOf(box)).toBe("Edited message\n\n");
  });

  it("keeps the draft and shows a rollback failure beside it", async () => {
    ipc.rollback.mockResolvedValue({
      status: "error",
      error: { kind: "internal", message: "Rollback failed" },
    });
    const { user, box, send } = await edit();
    await user.click(send);
    expect(await screen.findByRole("alert")).toHaveTextContent("Rollback failed");
    expect(textOf(box)).toBe("Edited message");
    expect(box).toBeInTheDocument();
    expect(send).toBeEnabled();
    expect(ipc.prompt).not.toHaveBeenCalled();
    ipc.rollback.mockResolvedValue({ status: "ok", data: null });
    await user.click(send);
    await waitFor(() => expect(ipc.prompt).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("rolls back before sending the edited text when Send is clicked", async () => {
    let finish!: (value: unknown) => void;
    ipc.rollback.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { user, box, send } = await edit();
    await user.click(send);
    expect(ipc.rollback).toHaveBeenCalledWith(task.id, 0, true);
    expect(ipc.prompt).not.toHaveBeenCalled();
    expect(send).toBeDisabled();
    expect(send).toHaveAccessibleName("Send");
    expect(send.textContent).toBe("");
    expect(send.querySelector('[role="status"]')).toBeInTheDocument();
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    expect(ipc.rollback).toHaveBeenCalledTimes(1);
    await act(async () => finish({ status: "ok", data: null }));
    await waitFor(() =>
      expect(ipc.prompt).toHaveBeenCalledWith(task.id, { text: "Edited message", files: [], images: [] }, false),
    );
  });

  it.each(["", "Another draft"])("recovers the edit after rollback if sending fails (draft: %j)", async (draft) => {
    ipc.rollback.mockImplementation(async () => {
      // The backend emits Truncated before replying, removing the inline editor.
      useAgents.setState({ entries: new Map([[task.id, []]]) });
      return { status: "ok", data: null };
    });
    let finish!: (value: unknown) => void;
    ipc.prompt.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { user, box, send } = await edit();
    act(() => updateComposer(task.id, { text: draft }));
    await user.click(send);
    expect(box).not.toBeInTheDocument();
    await act(async () =>
      finish({
        status: "error",
        error: { kind: "internal", message: "Send failed" },
      }),
    );
    expect(textOf(screen.getByRole("textbox", { name: "Message" }))).toBe(
      draft ? `Edited message\n${draft}` : "Edited message",
    );
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
    ipc.prompt.mockResolvedValue({ status: "ok", data: null });
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(ipc.prompt).toHaveBeenCalledTimes(2);
    expect(ipc.rollback).toHaveBeenCalledTimes(1);
  });

  it.each([{ metaKey: true }, { ctrlKey: true }])("still sends with modified Enter (%j)", async (modifier) => {
    const { box } = await edit();
    fireEvent.keyDown(box, { key: "Enter", ...modifier });
    await waitFor(() => expect(ipc.prompt).toHaveBeenCalledTimes(1));
  });

  it("waits for a running turn to stop before rolling it back", async () => {
    useAgents.setState({
      tasks: new Map([[task.id, { ...task, status: "running" }]]),
    });
    const { user, send } = await edit();
    await user.click(send);
    expect(ipc.cancel).toHaveBeenCalledWith(task.id, null);
    expect(ipc.rollback).not.toHaveBeenCalled();
    act(() => useAgents.setState({ tasks: new Map([[task.id, task]]) }));
    await waitFor(() => expect(ipc.prompt).toHaveBeenCalledTimes(1));
  });

  it.each(["Cancel", "Escape"])(
    "%s restores the message and discards edits without touching the conversation",
    async (method) => {
      const { user, box } = await edit();
      if (method === "Cancel") await user.click(screen.getByRole("button", { name: "Cancel" }));
      else fireEvent.keyDown(box, { key: "Escape" });
      expect(box).not.toBeInTheDocument();
      expect(screen.getByText("Original message")).toBeInTheDocument();
      expect(screen.getByText("Original answer")).toBeInTheDocument();
      expect(ipc.rollback).not.toHaveBeenCalled();
      expect(ipc.prompt).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Edit" }));
      expect(textOf(screen.getAllByRole("textbox", { name: "Message" })[0]!)).toBe("Original message");
    },
  );

  it("edits in place inside the user message header and preserves the bubble width", async () => {
    const { container } = render(
      <SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />,
    );
    const user = userEvent.setup();
    const editButton = await screen.findByRole("button", { name: "Edit" });
    const bubble = container.querySelector<HTMLElement>(`.${styles.user}`)!;
    vi.spyOn(bubble, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 50, 272, 32));
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
    try {
      await user.click(editButton);
      const message = container.querySelector(`.${styles.userMessage}`)!;
      expect(message).toBeInTheDocument();
      expect(message.querySelector(`.${styles.messageHead}`)).toBeInTheDocument();
      expect(message.querySelector(`.${styles.role}`)).toHaveTextContent("You");
      const card = message.querySelector<HTMLElement>(`.${styles.editCard}`)!;
      expect(card).toBeInTheDocument();
      expect(card.style.getPropertyValue("--edit-width")).toBe("272px");
      const box = screen.getAllByRole("textbox", { name: "Message" })[0]!;
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
      expect(textOf(box)).toBe("Original message");
    } finally {
      focusSpy.mockRestore();
    }
  });
});

describe("session composer submission", () => {
  it.each(["click", "Enter"])("keeps an accessible icon-only Send action with %s submission", async (method) => {
    let finish!: (value: unknown) => void;
    ipc.prompt.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    render(
      <SessionEditor
        input={{
          kind: "agent-session",
          key: task.id,
          data: { task: task.id },
        }}
      />,
    );
    const send = screen.getByRole("button", { name: "Send" });
    expect(send.textContent).toBe("");
    expect(send).toHaveAttribute("data-tooltip", "Send");
    expect(send).toBeDisabled();
    const box = screen.getByRole("textbox", { name: "Message" });
    typeIn(box, "Follow up");
    expect(send).toBeEnabled();
    if (method === "click") fireEvent.click(send);
    else fireEvent.keyDown(box, { key: "Enter" });
    expect(ipc.prompt).toHaveBeenCalledExactlyOnceWith(task.id, { text: "Follow up", files: [], images: [] }, false);
    expect(send).toBeDisabled();
    await act(async () => finish({ status: "ok", data: null }));
    expect(textOf(box)).toBe("");
  });

  it("keeps Stop dedicated beside Queue while working and guards repeat clicks with Stopping…", async () => {
    useAgents.setState({
      tasks: new Map([[task.id, { ...task, status: "running" }]]),
    });
    render(
      <>
        <SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />
        <ContextMenuHost />
      </>,
    );
    const stop = screen.getByRole("button", { name: "Stop" });
    expect(stop.textContent).toBe("");
    expect(stop).toHaveAttribute("data-tooltip", "Stop");
    expect(stop).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Queue" })).toBeNull();

    // Typing a draft shows Queue next to Stop without hiding Stop inside another menu.
    const box = screen.getByRole("textbox", { name: "Message" });
    typeIn(box, "Follow up");
    const queue = screen.getByRole("button", { name: "Queue" });
    expect(queue).toBeEnabled();
    expect(screen.getByRole("button", { name: "Stop" })).toBe(stop);

    // Holding Cmd/Ctrl flips Queue to Steer live (this agent takes messages mid-turn), and the
    // tooltip points back to ↵ to queue (not inverted).
    expect(queue).toHaveAttribute("data-tooltip", "Queue (⌘↵ to steer)");
    fireEvent.keyDown(window, { key: "Meta", metaKey: true, ctrlKey: true });
    const steer = screen.getByRole("button", { name: "Steer" });
    expect(steer).toBeEnabled();
    expect(steer).toHaveAttribute("data-tooltip", "Steer (↵ to queue)");
    fireEvent.keyUp(window, { key: "Meta", metaKey: false, ctrlKey: false });
    expect(screen.getByRole("button", { name: "Queue" })).toBeEnabled();

    // An agent that can't be steered sends now by stopping the turn: named Send now.
    act(() => {
      useAgents.setState({
        tasks: new Map([
          [task.id, { ...task, status: "running", capabilities: { ...task.capabilities, steer: false } }],
        ]),
      });
    });
    fireEvent.keyDown(window, { key: "Meta", metaKey: true, ctrlKey: true });
    const sendNow = screen.getByRole("button", { name: "Send now" });
    expect(sendNow).toHaveAttribute("data-tooltip", "Send now (↵ to queue)");
    fireEvent.keyUp(window, { key: "Meta", metaKey: false, ctrlKey: false });

    // Clicking Stop transitions to disabled Stopping… and invokes cancel once.
    fireEvent.click(stop);
    await waitFor(() => expect(ipc.cancel).toHaveBeenCalledWith(task.id, null));
    expect(screen.getByRole("button", { name: "Stopping…" })).toBeDisabled();
    expect(textOf(box)).toBe("Follow up");
    await screen.findByText("Original message");
  });

  it("preserves in-progress inline message edits when parent re-renders", async () => {
    useAgents.setState({ entries: new Map([[task.id, entries]]) });
    render(<SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const editBox = screen.getAllByRole("textbox", { name: "Message" })[0]!;
    typeIn(editBox, "Unsent in-progress edit");
    expect(textOf(editBox)).toBe("Unsent in-progress edit");

    // Trigger a parent re-render by updating task metadata and appending a new entry.
    act(() => {
      useAgents.setState({
        tasks: new Map([[task.id, { ...task, updatedMs: 999 }]]),
        entries: new Map([[task.id, [...entries, { type: "agent", text: "Streaming update" }]]]),
      });
    });
    expect(textOf(editBox)).toBe("Unsent in-progress edit");
  });

  it("ignores bare Shift in modEnter mode and resets alternate modifier when task goes idle", () => {
    useProject.setState({ settings: { agents: { sendWith: "modEnter", whileRunning: "queue" } } as never });
    try {
      useAgents.setState({
        tasks: new Map([[task.id, { ...task, status: "running" }]]),
      });
      render(<SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />);
      const box = screen.getByRole("textbox", { name: "Message" });
      typeIn(box, "Draft");
      expect(screen.getByRole("button", { name: "Queue" })).toBeEnabled();

      // Bare Shift (typing capitals/symbols) must NOT flip Queue to Steer in modEnter mode.
      fireEvent.keyDown(window, { key: "Shift", shiftKey: true, metaKey: false, ctrlKey: false });
      expect(screen.getByRole("button", { name: "Queue" })).toBeEnabled();
      expect(screen.queryByRole("button", { name: "Steer" })).toBeNull();

      // Mod+Shift DOES flip Queue to Steer.
      fireEvent.keyDown(window, { key: "Shift", shiftKey: true, metaKey: true, ctrlKey: true });
      expect(screen.getByRole("button", { name: "Steer" })).toBeEnabled();

      // Transitioning to idle and back to running without a keyup must NOT keep altHeld stuck true.
      act(() => {
        useAgents.setState({ tasks: new Map([[task.id, { ...task, status: "ready" }]]) });
      });
      act(() => {
        useAgents.setState({ tasks: new Map([[task.id, { ...task, status: "running" }]]) });
      });
      expect(screen.getByRole("button", { name: "Queue" })).toBeEnabled();
    } finally {
      useProject.setState({ settings: null });
    }
  });

  it("steers when clicking the submit button if whileRunning is steer and the agent supports it", async () => {
    useProject.setState({ settings: { agents: { whileRunning: "steer" } } as never });
    try {
      useAgents.setState({
        tasks: new Map([
          [
            task.id,
            {
              ...task,
              status: "running",
              capabilities: { steer: true, images: true, backgroundTasks: false },
            },
          ],
        ]),
      });
      ipc.prompt.mockResolvedValue({ status: "ok", data: null });
      render(<SessionEditor input={{ kind: "agent-session", key: task.id, data: { task: task.id } }} />);
      const box = screen.getByRole("textbox", { name: "Message" });
      typeIn(box, "Steer now");
      const steerBtn = screen.getByRole("button", { name: "Steer" });
      expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
      fireEvent.click(steerBtn);
      await waitFor(() =>
        expect(ipc.prompt).toHaveBeenCalledExactlyOnceWith(task.id, { text: "Steer now", files: [], images: [] }, true),
      );
    } finally {
      useProject.setState({ settings: null });
    }
  });
});
