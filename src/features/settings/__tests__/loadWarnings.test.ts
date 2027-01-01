import { expect, it, vi } from "vitest";
import { commands, type ProjectInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications, provideNotificationService, type NotificationService } from "@/workbench/contributions";
import { startSettingsWarnings } from "../loadWarnings";
import { openFileFromSettings } from "../window/bridge";

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: { settingsTakeWarnings: vi.fn() },
  isTauri: () => true,
  ideEventsReady: async () => {},
}));
vi.mock("../window/bridge", () => ({ openFileFromSettings: vi.fn() }));

it("groups invalid settings into one warning per file and opens the file that supplied them", async () => {
  const previous = notifications();
  const notify = vi.fn<NotificationService["notify"]>();
  provideNotificationService({ notify });
  const global = "/config/settings.toml";
  const project = "/demo/.openidea/settings.toml";
  const message = "invalid type: integer `30`, expected a string";
  const take = vi.mocked(commands.settingsTakeWarnings);
  take
    .mockResolvedValueOnce({
      status: "ok",
      data: [
        {
          file: global,
          scope: "global",
          invalid: [
            { path: ["terminal", "maxFps"], message },
            { path: ["keymapOverrides", "editor.action"], message: "expected a sequence" },
          ],
        },
      ],
    })
    .mockResolvedValueOnce({
      status: "ok",
      data: [{ file: project, scope: "project", invalid: [{ path: ["editor", "tabSize"], message: "expected u8" }] }],
    });
  const dispose = startSettingsWarnings();
  try {
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    const first = notify.mock.calls[0]![0];
    expect(first).toMatchObject({ level: "warning", title: "Invalid settings in settings.toml" });
    expect(first.body).toContain(`terminal.maxFps — ${message}`);
    expect(first.body).toContain('keymapOverrides."editor.action" — expected a sequence');
    expect(first.actions?.[0]?.label).toBe("Open settings.toml");
    first.actions![0]!.run();
    expect(openFileFromSettings).toHaveBeenCalledWith(global, { focus: true });

    useProject.setState({ project: { root: "/demo" } as ProjectInfo });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
    const second = notify.mock.calls[1]![0];
    expect(second.title).toContain(".openidea/settings.toml");
    expect(second.body).toContain("Using global settings or defaults");
    second.actions![0]!.run();
    expect(openFileFromSettings).toHaveBeenCalledWith(project, { focus: true });
    useProject.setState({ project: { root: "/demo" } as ProjectInfo });
    expect(take).toHaveBeenCalledTimes(2);
  } finally {
    dispose();
    provideNotificationService(previous);
    useProject.setState({ project: null });
  }
});
