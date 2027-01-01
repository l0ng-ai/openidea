import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DEPLOYMENT_SERVER } from "@/platform/remoteSettings";
import { useProject } from "@/platform/project";
import { PageContext } from "../components/context";
import { validateSettings } from "../model/schema";
import { applySettings, openSettings, useSettingsDialog } from "../model/staging";
import { DEPLOYMENT_PAGES } from "../pages/deployment";
import { preloadBuiltinPage } from "../pages/lazyPage";

const mocks = vi.hoisted(() => ({ store: vi.fn(), saved: vi.fn(), test: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      settingsGetGlobal: async () => ({}),
      sshSetSecret: mocks.store,
      sshPasswordSaved: mocks.saved,
      deployTestConnection: mocks.test,
    },
  };
});

const option = DEPLOYMENT_PAGES[0]!.sections![0]!.options[0]!;
if (option.kind !== "custom") throw new Error("Deployment editor missing");
const Editor = option.component;
const savedDialog = useSettingsDialog.getState();
const savedProject = useProject.getState();
const PAGE = DEPLOYMENT_PAGES[0]!.id;
const DEPLOYMENT_CONTEXT = { pageId: PAGE, scope: "global" } as const;
const PROJECT_CONTEXT = { pageId: PAGE, scope: "project" } as const;

beforeAll(() => preloadBuiltinPage(PAGE));
beforeEach(() => {
  vi.resetAllMocks();
  mocks.store.mockResolvedValue(undefined);
  mocks.saved.mockResolvedValue(false);
  mocks.test.mockResolvedValue({ status: "ok", data: null });
});
afterEach(() => {
  cleanup();
  useSettingsDialog.setState(savedDialog, true);
  useProject.setState(savedProject, true);
});

function mount(project = false, legacy = false) {
  const server = {
    ...DEFAULT_DEPLOYMENT_SERVER,
    id: "srv",
    name: "Web",
    kind: "ftp",
    ftp: { host: "ftp.example.com", port: null, user: "web", passive: true },
  };
  const settings = validateSettings({ deployment: { servers: [server] } });
  const deployment = settings.deployment;
  useProject.setState({
    settings:
      project && !legacy
        ? { ...settings, deployment: { ...deployment, project: { serverCount: 1, groups: [], defaultServer: null } } }
        : settings,
    project: project ? ({ root: "/example" } as NonNullable<typeof savedProject.project>) : null,
  });
  openSettings(PAGE, project ? { globalBase: validateSettings({}) } : {});
  if (legacy) useSettingsDialog.setState({ globalLoad: "failed" });
  return render(
    <PageContext.Provider value={project ? PROJECT_CONTEXT : DEPLOYMENT_CONTEXT}>
      <Editor />
    </PageContext.Provider>,
  );
}

describe("FTP deployment password", () => {
  it("tests the connection with the typed password and saves it on Apply", async () => {
    mount();
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "s3cret" } });
    fireEvent.click(screen.getByText("Test Connection"));
    await waitFor(() => expect(mocks.test).toHaveBeenCalled());
    expect(mocks.test.mock.calls[0]![2]).toBe("s3cret");
    expect(mocks.store).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("Save password"));
    expect(await applySettings()).toBe(true);
    expect(mocks.store).toHaveBeenCalledWith("ftp:srv", "s3cret", true);
  });

  it("moves the server without changing its saved password or writing it to settings", async () => {
    mocks.saved.mockResolvedValue(true);
    mount(true);
    await waitFor(() => expect(screen.getByLabelText("Save password")).toBeChecked());
    fireEvent.click(screen.getByLabelText("Visible only for this project"));
    expect(screen.getByLabelText("Save password")).toBeChecked();
    const set = vi.fn(async () => ({}));
    expect(await applySettings({ set, reload: async () => {}, setSecret: vi.fn(), backend: true })).toBe(true);
    expect(set).toHaveBeenCalledWith("global", "deployment.servers", expect.stringContaining('"id":"srv"'));
    expect(set).toHaveBeenCalledWith("project", "deployment.servers", "null");
    expect(JSON.stringify(set.mock.calls)).not.toMatch(/password|secret/i);
    expect(mocks.saved).toHaveBeenCalledWith("ftp:srv");
    expect(mocks.store).not.toHaveBeenCalled();
  });

  it("shows the existing list on an older remote host without global settings", () => {
    mount(true, true);
    expect(screen.getByRole("option", { name: /Web/ })).toBeVisible();
    expect(screen.queryByLabelText("Visible only for this project")).not.toBeInTheDocument();
  });

  it("shows a stored password and forgets it when Save password is cleared", async () => {
    mocks.saved.mockResolvedValue(true);
    mount();
    await waitFor(() =>
      expect(screen.getByLabelText("Password").getAttribute("placeholder")).toBe("Password already stored"),
    );
    const save = screen.getByLabelText("Save password") as HTMLInputElement;
    expect(save.checked).toBe(true);
    fireEvent.click(save);
    expect(await applySettings()).toBe(true);
    expect(mocks.store).toHaveBeenCalledWith("ftp:srv", null, false);
  });
});
