import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PluginEvent } from "@/bindings";
import { provideNotificationService, type NotificationService } from "@/workbench/contributions";
import { InputDialogsHost } from "@/workbench/inputDialogs";
import { createMemoryPluginsBackend, setPluginsBackend, type PluginsBackend } from "../backend";
import { activateSettingsPages } from "../settingsPages";
import { clearUiContributions } from "../projection";

type Note = Parameters<NotificationService["notify"]>[0];

describe("the actions of a plugin settings page", () => {
  let notes: Note[];
  let listeners: Set<(e: PluginEvent) => void>;
  let answerPrompt: Mock<PluginsBackend["answerPrompt"]>;
  let dispose: (() => void) | undefined;

  beforeEach(() => {
    notes = [];
    listeners = new Set();
    provideNotificationService({ notify: (n) => void notes.push(n) });
    answerPrompt = vi.fn().mockResolvedValue(undefined);
    setPluginsBackend({
      ...createMemoryPluginsBackend(),
      answerPrompt,
      onEvent: (l) => {
        listeners.add(l);
        return () => void listeners.delete(l);
      },
    });
    render(<InputDialogsHost />);
    dispose = activateSettingsPages();
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    clearUiContributions();
    setPluginsBackend(createMemoryPluginsBackend());
  });

  const ask = (e: PluginEvent) => {
    for (const l of [...listeners]) l(e);
  };

  it("opens the quick pick an action asks for and reports the choice", async () => {
    const user = userEvent.setup();
    await act(async () =>
      ask({
        type: "promptRequested",
        pluginId: "local.code2api",
        promptId: "7",
        prompt: {
          kind: "quickPick",
          title: "Which Apifox project?",
          multiple: false,
          anchor: null,
          items: [
            { key: "1024", label: "Shop (1024)", description: null },
            { key: "2048", label: "Demo (2048)", description: "Team 1" },
          ],
        },
      }),
    );
    await user.click(await screen.findByRole("option", { name: /Demo \(2048\)/ }, { timeout: 10_000 }));
    await waitFor(() => expect(answerPrompt).toHaveBeenCalledWith("7", ["2048"]));
  });

  it("shows the balloon an action answers with", async () => {
    ask({
      type: "notification",
      pluginId: "local.code2api",
      level: "info",
      title: "code2api",
      body: "The token works",
      actions: [],
    });
    await waitFor(() =>
      expect(notes).toEqual([
        {
          muteId: "plugins:local.code2api:code2api",
          group: "plugins",
          level: "info",
          title: "code2api",
          body: "The token works",
          verbatim: true,
          actions: [],
        },
      ]),
    );
  });
});
