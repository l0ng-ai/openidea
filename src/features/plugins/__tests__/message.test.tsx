import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { NotificationLevel } from "@/bindings";
import { setLocale } from "@/platform/i18n";
import { usePlatform } from "@/platform/platformInfo";
import dialogStyles from "@/ui/Dialog.module.css";
import { MessagesHost } from "@/workbench/messages";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { handleRuntimeEvent } from "../runtimeUi";

const answerPrompt = vi.fn().mockResolvedValue(undefined);
const initialOs = usePlatform.getState().os;

beforeEach(async () => {
  await setLocale("en");
  usePlatform.setState({ os: "windows" });
  answerPrompt.mockClear();
  setPluginsBackend({ ...createMemoryPluginsBackend(), answerPrompt });
});

afterEach(async () => {
  await act(async () => void handleRuntimeEvent({ type: "promptClosed", promptId: "message" }));
  cleanup();
  setPluginsBackend(null);
  usePlatform.setState({ os: initialOs });
  await setLocale("en");
});

function showMessage(level: NotificationLevel = "error", title = "Run failed", message = "Compilation failed.") {
  act(() => {
    handleRuntimeEvent({
      type: "promptRequested",
      pluginId: "test.message",
      promptId: "message",
      prompt: { kind: "message", level, title, message },
    });
  });
}

describe("plugin message dialogs", () => {
  it.each(["info", "warning", "error"] as const)(
    "shows a message dialog with the %s icon and only OK",
    async (level) => {
      render(<MessagesHost />);
      showMessage(level);
      const dialog = await screen.findByRole("dialog", { name: "Run failed" });
      expect(within(dialog).getByText("Compilation failed.")).toBeInTheDocument();
      expect(dialog.querySelector(`svg.${dialogStyles.messageIcon}`)).toHaveClass(dialogStyles[level]!);
      const footer = dialog.querySelector<HTMLElement>("[data-dialog-footer]")!;
      expect(within(footer).getAllByRole("button")).toHaveLength(1);
      const ok = within(dialog).getByRole("button", { name: "OK" });
      expect(ok).toHaveFocus();
      await act(async () => void fireEvent.click(ok));
      await waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("message", []));
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it.each(["windows", "linux", "macos"] as const)(
    "keeps platform-specific message chrome without a title bar on %s",
    async (os) => {
      usePlatform.setState({ os });
      render(
        <>
          <button>Run</button>
          <MessagesHost />
        </>,
      );
      const opener = screen.getByRole("button", { name: "Run" });
      opener.focus();
      showMessage();
      const dialog = await screen.findByRole("dialog", { name: "Run failed" });
      expect(dialog.querySelector("[data-dialog-titlebar]")).toBeNull();
      expect(within(dialog).getByRole("button", { name: "OK" })).toHaveFocus();
      const close = within(dialog).queryByRole("button", { name: "Close" });
      if (os === "macos") {
        expect(close).toBeNull();
        await act(async () => void fireEvent.keyDown(document.body, { key: "Escape" }));
      } else {
        expect(close).toBeInTheDocument();
        await act(async () => void fireEvent.click(close!));
      }
      await waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("message", null));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(opener).toHaveFocus();
    },
  );

  it("closes on Enter or Escape and restores focus", async () => {
    render(
      <>
        <button>Run</button>
        <MessagesHost />
      </>,
    );
    const opener = screen.getByRole("button", { name: "Run" });
    opener.focus();
    showMessage();
    await screen.findByRole("dialog");
    await act(async () => void fireEvent.keyDown(document.body, { key: "Enter" }));
    await waitFor(() => expect(answerPrompt).toHaveBeenLastCalledWith("message", []));
    expect(opener).toHaveFocus();

    showMessage();
    await screen.findByRole("dialog");
    await act(async () => void fireEvent.keyDown(document.body, { key: "Escape" }));
    await waitFor(() => expect(answerPrompt).toHaveBeenLastCalledWith("message", null));
    expect(opener).toHaveFocus();
  });

  it("keeps plugin text as written while translating the IDE's buttons", async () => {
    await setLocale("zh");
    render(<MessagesHost />);
    showMessage("info", "Pick", "Refresh");
    const dialog = await screen.findByRole("dialog", { name: "Pick" });
    expect(within(dialog).getByText("Refresh")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "关闭" })).toBeInTheDocument();
    await act(async () => void fireEvent.click(within(dialog).getByRole("button", { name: "确定" })));
    await waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("message", []));
  });

  it("closes without answering after the host cancels the prompt", async () => {
    render(<MessagesHost />);
    showMessage();
    await screen.findByRole("dialog");
    await act(async () => void handleRuntimeEvent({ type: "promptClosed", promptId: "message" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(answerPrompt).not.toHaveBeenCalled();
  });

  it("keeps confirm as a question with OK and Cancel", async () => {
    render(<MessagesHost />);
    act(() => {
      handleRuntimeEvent({
        type: "promptRequested",
        pluginId: "test.message",
        promptId: "message",
        prompt: { kind: "confirm", title: "Continue?", message: "Apply changes?" },
      });
    });
    const dialog = await screen.findByRole("dialog", { name: "Continue?" });
    expect(dialog.style.width).toBe("460px");
    expect(within(dialog).queryByRole("button", { name: "Close" })).toBeNull();
    expect(dialog.querySelector(`svg.${dialogStyles.messageIcon}`)).toHaveAttribute("width", "32");
    expect(dialog.querySelector(`svg.${dialogStyles.messageIcon}`)).toHaveClass(dialogStyles.question!);
    expect(within(dialog).getByRole("button", { name: "OK" })).toBeInTheDocument();
    await act(async () => void fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" })));
    await waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("message", null));
  });
});
