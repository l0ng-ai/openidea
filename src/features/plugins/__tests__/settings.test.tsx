import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentType } from "react";
import { MessagesHost } from "@/workbench/messages";
import { SettingsFormContext, SettingsPageFocusContext, useSettingsPages } from "@/workbench/contributions";
import { useSettingsFormFor } from "@/features/settings/components/context";
import {
  applySettings,
  closeSettings,
  openSettings,
  resetPage,
  stagedValue,
  useSettingsDialog,
} from "@/features/settings/model/staging";
import { useI18n } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { projectSettings, type SettingsDecl } from "../settings";

const profile = {
  key: "profiles",
  title: "Model profiles",
  type: "array",
  group: "Provider",
  default: [],
  items: {
    key: "item",
    title: "item",
    type: "object",
    default: { name: "Local", enabled: true, limit: 5 },
    properties: [
      { key: "name", title: "Name", type: "string", default: "Local" },
      { key: "enabled", title: "Enabled", type: "boolean", default: true },
      { key: "limit", title: "Token limit", type: "integer", default: 5 },
    ],
  },
} as const;
const declaration: SettingsDecl = {
  title: "Helper",
  properties: [],
  pages: [
    {
      id: "templates",
      title: "Commit Template",
      properties: [
        {
          key: "types",
          title: "Allowed types",
          type: "array",
          default: ["feat", "fix"],
          items: { key: "item", title: "item", type: "string", default: "" },
        },
      ],
    },
    {
      id: "llm",
      title: "LLM Settings",
      properties: [JSON.parse(JSON.stringify(profile))],
      actions: [{ title: "Test", command: "test" }],
    },
    {
      id: "defaults",
      title: "Defaults",
      properties: [
        { key: "enabled", title: "Enabled", type: "boolean", default: false },
        { key: "name", title: "Name", type: "string", default: "" },
      ],
    },
    {
      id: "server",
      title: "Server",
      properties: [{ key: "server", title: "Server", type: "string", default: "" }],
    },
  ],
};
let dispose: () => void;
const run = vi.fn(async () => null);
beforeEach(() => {
  useProject.setState({ settings: null, project: null });
  openSettings();
  run.mockReset().mockResolvedValue(null);
  setPluginsBackend({ ...createMemoryPluginsBackend([]), runCommand: run });
  dispose = projectSettings("example.helper", declaration);
});
afterEach(() => {
  dispose();
  closeSettings();
  setPluginsBackend(null);
});

function Harness({
  page,
  apply,
  scope = "global",
}: {
  page?: string;
  apply?: () => Promise<boolean>;
  scope?: "global" | "project";
}) {
  const id = page ? `plugins.example-helper.settings:${page}` : "plugins.example-helper";
  const form = useSettingsFormFor(id, scope);
  const Component = useSettingsPages.getState().pages.get(id)!.component as ComponentType;
  return (
    <SettingsFormContext.Provider value={apply ? { ...form, apply } : form}>
      <Component />
    </SettingsFormContext.Provider>
  );
}

it("registers searchable child pages and removes all of them on unload", () => {
  const pages = useSettingsPages.getState().pages;
  expect(pages.get("plugins.example-helper")!.component).toBeUndefined();
  const page = pages.get("plugins.example-helper.settings:llm")!;
  expect(page.title).toBe("LLM Settings");
  expect(page.keywords).toEqual(expect.arrayContaining(["Provider", "Name", "Token limit", "Test"]));
  dispose();
  expect([...useSettingsPages.getState().pages.keys()].some((k) => k.startsWith("plugins.example-helper"))).toBe(false);
});

it("runs single-schema field and footer actions on the plugin node in project scope", async () => {
  dispose();
  dispose = projectSettings("example.helper", {
    title: "Helper",
    properties: [
      { key: "enabled", title: "Enabled", type: "boolean", default: false },
      { key: "server", title: "Server", type: "string", default: "", when: { key: "enabled", equals: true } },
    ],
    actions: [
      { title: "Connect", command: "connect", key: "server" },
      { title: "Reset credentials", command: "reset" },
    ],
  });
  const pages = useSettingsPages.getState().pages;
  expect([...pages.keys()].filter((id) => id.startsWith("plugins.example-helper"))).toEqual(["plugins.example-helper"]);
  expect(pages.get("plugins.example-helper")!.keywords).toEqual(
    expect.arrayContaining(["Connect", "Reset credentials"]),
  );
  const apply = vi.fn(async () => true);
  render(<Harness scope="project" apply={apply} />);
  expect(screen.queryByRole("button", { name: "Connect" })).not.toBeInTheDocument();
  const reset = screen.getByRole("button", { name: "Reset credentials" });
  fireEvent.click(screen.getByRole("checkbox", { name: "Enabled" }));
  const field = screen.getByRole("textbox", { name: "Server" }).closest("[data-setting-key]");
  const connect = screen.getByRole("button", { name: "Connect" });
  expect(field).toContainElement(connect);
  expect(field).not.toContainElement(reset);
  run.mockRejectedValueOnce(new Error("Offline"));
  fireEvent.click(connect);
  expect(field).toContainElement(await screen.findByRole("alert"));
  expect(apply).toHaveBeenCalledBefore(run);
  expect(run).toHaveBeenCalledWith("example.helper", "connect", null, null, [], "project");
  fireEvent.click(reset);
  await waitFor(() => expect(run).toHaveBeenCalledWith("example.helper", "reset", null, null, [], "project"));
});

it("orders child pages as the manifest lists them, not by title", () => {
  const pages = useSettingsPages.getState().pages;
  const order = (page: string) => pages.get(`plugins.example-helper.settings:${page}`)!.order;
  expect(["templates", "llm", "defaults", "server"].map(order)).toEqual([0, 1, 2, 3]);
});

it("stages table edits, keeps changes between pages and discards them on Cancel", () => {
  const view = render(<Harness page="llm" />);
  expect(screen.getByRole("heading", { name: "Provider" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Model profiles: Name 1" }), { target: { value: "Cloud" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "Model profiles: Enabled 1" }));
  fireEvent.change(screen.getByRole("spinbutton", { name: "Model profiles: Token limit 1" }), {
    target: { value: "7.9" },
  });
  expect(useProject.getState().settings).toBeNull();
  view.rerender(<Harness page="templates" />);
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  view.rerender(<Harness page="llm" />);
  expect(screen.getByRole("textbox", { name: "Model profiles: Name 1" })).toHaveValue("Cloud");
  const pending = stagedValue(useSettingsDialog.getState(), "global", "plugins");
  expect(pending).toMatchObject({
    "example.helper": { profiles: [{ name: "Cloud", enabled: false, limit: 7 }], types: ["feat", "fix", ""] },
  });
  act(() => {
    closeSettings();
    openSettings();
  });
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
});

it("adds, edits, reorders and removes list entries", () => {
  render(<Harness page="templates" />);
  const table = within(screen.getByRole("table", { name: "Allowed types" }));
  fireEvent.click(table.getAllByRole("button", { name: "Move Down" })[0]!);
  expect(table.getAllByRole("textbox")[0]).toHaveValue("fix");
  fireEvent.change(table.getAllByRole("textbox")[0]!, { target: { value: "docs" } });
  fireEvent.click(table.getAllByRole("button", { name: "Move Up" })[1]!);
  expect(table.getAllByRole("textbox")[0]).toHaveValue("feat");
  fireEvent.click(table.getAllByRole("button", { name: "Remove" })[0]!);
  expect(table.getAllByRole("textbox")).toHaveLength(1);
  expect(table.getByRole("textbox")).toHaveValue("docs");
});

it("applies pending values before a command reads them and shows command errors inline", async () => {
  run.mockImplementation(async () => {
    expect(useProject.getState().settings).toMatchObject({
      plugins: { "example.helper": { profiles: [{ name: "Local" }] } },
    });
    throw new Error("Connection refused");
  });
  render(<Harness page="llm" />);
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Connection refused"));
  expect(run).toHaveBeenCalledWith("example.helper", "test", null, null, [], "global");
  expect(useSettingsDialog.getState().staged).toEqual({});
  act(() => closeSettings());
  expect(useProject.getState().settings).toMatchObject({
    plugins: { "example.helper": { profiles: [{ name: "Local" }] } },
  });
});

it("does not run a command when applying settings fails", async () => {
  render(<Harness page="llm" apply={async () => false} />);
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Could not apply settings."));
  expect(run).not.toHaveBeenCalled();
});

it("refuses a host value that is not a host when it is staged", async () => {
  const { usePlugins } = await import("../store");
  act(() => {
    usePlugins.setState({
      plugins: [
        {
          id: "example.helper",
          name: "Helper",
          capabilities: [
            { id: "net:setting:server", risk: "medium", description: "Connect", optional: true, granted: true },
          ],
        } as never,
      ],
    });
  });
  render(<Harness page="server" />);
  const field = screen.getByRole("textbox", { name: "Server" });
  fireEvent.change(field, { target: { value: "not a host!" } });
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/Enter a host/));
  expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toEqual({});
  fireEvent.change(field, { target: { value: "jira.corp.example" } });
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
    "example.helper": { server: "jira.corp.example" },
  });
});

async function grantServerHost() {
  const { usePlugins } = await import("../store");
  act(() => {
    usePlugins.setState({
      plugins: [
        {
          id: "example.helper",
          name: "Helper",
          netSettings: [],
          capabilities: [
            { id: "net:setting:server", risk: "medium", description: "Connect", optional: true, granted: true },
          ],
        } as never,
      ],
    });
  });
}

it("keeps a URL typed into a host field character by character, staging it once it is a host (#11648)", async () => {
  const user = userEvent.setup();
  await grantServerHost();
  render(<Harness page="server" />);
  const field = screen.getByRole("textbox", { name: "Server" });
  await user.type(field, "https://gitlab.example.com");
  expect(field).toHaveValue("https://gitlab.example.com");
  await waitFor(() =>
    expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
      "example.helper": { server: "https://gitlab.example.com" },
    }),
  );
  expect(screen.queryByRole("alert")).toBeNull();
});

it("shows a host error without reverting the text, and clears it once the text is a host", async () => {
  const user = userEvent.setup();
  await grantServerHost();
  render(<Harness page="server" />);
  const field = screen.getByRole("textbox", { name: "Server" });
  await user.type(field, "https:/");
  expect(await screen.findByRole("alert")).toHaveTextContent(/Enter a host/);
  expect(field).toHaveValue("https:/");
  await user.type(field, "/gitlab.example.com");
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(field).toHaveValue("https://gitlab.example.com");
  expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
    "example.helper": { server: "https://gitlab.example.com" },
  });
  // Clearing still stages the empty value.
  await user.clear(field);
  await waitFor(() =>
    expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
      "example.helper": { server: "" },
    }),
  );
  expect(field).toHaveValue("");
});

it("stages the latest text of a host field when the answers about it arrive out of order", async () => {
  const answers = new Map<string, { resolve(host: string): void; reject(error: Error): void }>();
  const memory = createMemoryPluginsBackend([]);
  setPluginsBackend({
    ...memory,
    netSettingHost: (_id, _setting, value) =>
      new Promise<string>((resolve, reject) => answers.set(value, { resolve, reject })),
  });
  await grantServerHost();
  render(<Harness page="server" />);
  const field = screen.getByRole("textbox", { name: "Server" });
  fireEvent.change(field, { target: { value: "gitlab.example.co" } });
  fireEvent.change(field, { target: { value: "gitlab.example.com" } });
  fireEvent.change(field, { target: { value: "gitlab.example.com:" } });
  await act(async () => answers.get("gitlab.example.com:")!.reject(new Error("not a host")));
  await act(async () => answers.get("gitlab.example.com")!.resolve("gitlab.example.com"));
  await act(async () => answers.get("gitlab.example.co")!.resolve("gitlab.example.co"));
  expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toEqual({});
  expect(field).toHaveValue("gitlab.example.com:");
  fireEvent.blur(field);
  expect(screen.getByRole("alert")).toHaveTextContent(/Enter a host/);
});

it("asks about the host when a net:setting value is applied; deny leaves it unapproved", async () => {
  const user = userEvent.setup();
  const approveNetSetting = vi.fn(async () => ({}) as never);
  setPluginsBackend({ ...createMemoryPluginsBackend([]), approveNetSetting });
  const { usePlugins } = await import("../store");
  const plugin = {
    id: "example.helper",
    name: "Helper",
    version: "1.0.0",
    description: "",
    authors: [],
    homepage: null,
    changeNotes: null,
    icon: null,
    javaAgent: null,
    source: "installed",
    path: "/plugins/helper",
    enabled: true,
    status: "active",
    error: null,
    hasCode: true,
    capabilities: [{ id: "net:setting:server", risk: "medium", description: "Connect", optional: true, granted: true }],
    netHosts: [],
    netSettings: [],
    contributions: [],
    activation: [],
    warnings: [],
    stats: {
      activations: 0,
      activationMs: 0,
      calls: 0,
      errors: 0,
      maxCallMs: 0,
      p95CallMs: 0,
      slowCalls: 0,
      crashes: 0,
      reclaims: 0,
    },
    publisher: null,
    previousVersion: null,
    depends: [],
    dependents: [],
    extensionPoints: [],
  };
  act(() => {
    usePlugins.setState({ plugins: [plugin as never] });
  });
  render(
    <>
      <MessagesHost />
      <Harness page="server" />
    </>,
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Server" }), {
    target: { value: "https://jira.corp.example/" },
  });
  await waitFor(() =>
    expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
      "example.helper": { server: "https://jira.corp.example/" },
    }),
  );
  // Applying asks; the answer resolves the apply.
  const applying = applySettings();
  await user.click(await screen.findByRole("button", { name: "Deny" }));
  await act(() => applying);
  await waitFor(() => expect(approveNetSetting).not.toHaveBeenCalled());
  // The value itself was saved; only the approval was withheld.
  expect(useProject.getState().settings).toMatchObject({
    plugins: { "example.helper": { server: "https://jira.corp.example/" } },
  });
});

it("asks once for distinct pending hosts and keeps an existing approval", async () => {
  const user = userEvent.setup();
  const approveNetSetting = vi.fn(async () => ({}) as never);
  const forgetNetSetting = vi.fn(async () => ({}) as never);
  setPluginsBackend({ ...createMemoryPluginsBackend([]), approveNetSetting, forgetNetSetting });
  const { usePlugins } = await import("../store");
  const plugin = {
    id: "example.helper",
    name: "Helper",
    netSettings: [{ setting: "server", http: false, host: "kept.example", pending: null }],
    capabilities: [{ id: "net:setting:server", risk: "medium", description: "Connect", optional: true, granted: true }],
  };
  act(() => {
    usePlugins.setState({ plugins: [plugin as never] });
  });
  render(
    <>
      <MessagesHost />
      <Harness page="server" />
    </>,
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Server" }), {
    target: { value: "kept.example https://A.example/path b.example a.example" },
  });
  await waitFor(() =>
    expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
      "example.helper": { server: "kept.example https://A.example/path b.example a.example" },
    }),
  );
  const applying = applySettings();
  const allow = await screen.findByRole("button", { name: "Allow" });
  expect(screen.getByText(/a\.example.*b\.example/)).toBeInTheDocument();
  await user.click(allow);
  await act(() => applying);
  expect(approveNetSetting.mock.calls).toEqual([
    ["example.helper", "server", false, "a.example"],
    ["example.helper", "server", false, "b.example"],
  ]);
  expect(forgetNetSetting).not.toHaveBeenCalled();
});

it("records the approval when the applied host is allowed, and forgets it when cleared", async () => {
  const user = userEvent.setup();
  const approveNetSetting = vi.fn(async () => ({}) as never);
  const forgetNetSetting = vi.fn(async () => ({}) as never);
  setPluginsBackend({ ...createMemoryPluginsBackend([]), approveNetSetting, forgetNetSetting });
  const { usePlugins } = await import("../store");
  const plugin = {
    id: "example.helper",
    name: "Helper",
    netSettings: [],
    capabilities: [{ id: "net:setting:server", risk: "medium", description: "Connect", optional: true, granted: true }],
  };
  act(() => {
    usePlugins.setState({ plugins: [plugin as never] });
  });
  render(
    <>
      <MessagesHost />
      <Harness page="server" />
    </>,
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Server" }), { target: { value: "jira.corp.example" } });
  await waitFor(() =>
    expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
      "example.helper": { server: "jira.corp.example" },
    }),
  );
  const applying = applySettings();
  await user.click(await screen.findByRole("button", { name: "Allow" }));
  await act(() => applying);
  await waitFor(() =>
    expect(approveNetSetting).toHaveBeenCalledWith("example.helper", "server", false, "jira.corp.example"),
  );

  // Denying another host drops the approval of the earlier one.
  fireEvent.change(screen.getByRole("textbox", { name: "Server" }), { target: { value: "other.corp.example" } });
  await waitFor(() =>
    expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
      "example.helper": { server: "other.corp.example" },
    }),
  );
  const denying = applySettings();
  await user.click(await screen.findByRole("button", { name: "Deny" }));
  await act(() => denying);
  expect(forgetNetSetting).toHaveBeenCalledTimes(1);

  // Clearing the value forgets the approval without a dialog.
  fireEvent.change(screen.getByRole("textbox", { name: "Server" }), { target: { value: "" } });
  await waitFor(() =>
    expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
      "example.helper": { server: "" },
    }),
  );
  await act(() => applySettings());
  await waitFor(() => expect(forgetNetSetting).toHaveBeenCalledTimes(2));
  expect(forgetNetSetting).toHaveBeenLastCalledWith("example.helper", "server", false);
  expect(screen.queryByText(/Allow Helper to connect/)).toBeNull();
});

it("asks about URI-column hosts when a net:setting table is applied", async () => {
  const user = userEvent.setup();
  const approveNetSetting = vi.fn(async () => ({}) as never);
  setPluginsBackend({ ...createMemoryPluginsBackend([]), approveNetSetting });
  dispose();
  dispose = projectSettings("example.helper", {
    title: "Helper",
    properties: [
      {
        key: "servers",
        title: "Servers",
        type: "array",
        default: [],
        items: {
          key: "item",
          title: "item",
          type: "object",
          default: { url: "", username: "", password: "" },
          properties: [
            { key: "url", title: "URL", type: "string", default: "", format: "uri" },
            { key: "username", title: "Username", type: "string", default: "" },
            { key: "password", title: "Password", type: "string", default: "" },
          ],
        },
      },
    ],
  });
  const { usePlugins } = await import("../store");
  act(() => {
    usePlugins.setState({
      plugins: [
        {
          id: "example.helper",
          name: "Helper",
          netSettings: [],
          capabilities: [
            { id: "net:setting:servers", risk: "medium", description: "Connect", optional: true, granted: true },
          ],
        } as never,
      ],
    });
  });
  render(
    <>
      <MessagesHost />
      <Harness />
    </>,
  );
  await user.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Servers: URL 1" }), {
    target: { value: "https://jira.corp.example/" },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Servers: Username 1" }), {
    target: { value: "alice.example" },
  });
  await waitFor(() =>
    expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
      "example.helper": {
        servers: [{ url: "https://jira.corp.example/", username: "alice.example", password: "" }],
      },
    }),
  );
  const applying = applySettings();
  await user.click(await screen.findByRole("button", { name: "Allow" }));
  await act(() => applying);
  expect(approveNetSetting).toHaveBeenCalledWith("example.helper", "servers", false, "jira.corp.example");
  expect(approveNetSetting).not.toHaveBeenCalledWith("example.helper", "servers", false, "alice.example");
});

it("approves a fs.read:setting folder when applied and forgets it when cleared", async () => {
  const user = userEvent.setup();
  const approveFsReadSetting = vi.fn(async () => ({}) as never);
  const forgetFsReadSetting = vi.fn(async () => ({}) as never);
  setPluginsBackend({ ...createMemoryPluginsBackend([]), approveFsReadSetting, forgetFsReadSetting });
  const { usePlugins } = await import("../store");
  const plugin = {
    id: "example.helper",
    name: "Helper",
    netSettings: [],
    fsReadSettings: [],
    capabilities: [
      {
        id: "fs.read:setting:server",
        risk: "high",
        description: "Read files under the folder set in the `server` setting, outside the project",
        optional: true,
        granted: true,
      },
    ],
  };
  act(() => {
    usePlugins.setState({ plugins: [plugin as never] });
  });
  render(
    <>
      <MessagesHost />
      <Harness page="server" />
    </>,
  );
  // Folder picker button is offered next to the setting input.
  expect(screen.getByRole("button", { name: "Browse…" })).toBeInTheDocument();

  fireEvent.change(screen.getByRole("textbox", { name: "Server" }), { target: { value: "/Users/me/uploads" } });
  await waitFor(() =>
    expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
      "example.helper": { server: "/Users/me/uploads" },
    }),
  );
  const applying = applySettings();
  await user.click(await screen.findByRole("button", { name: "Allow" }));
  await act(() => applying);
  await waitFor(() =>
    expect(approveFsReadSetting).toHaveBeenCalledWith("example.helper", "server", "/Users/me/uploads"),
  );

  // Denying another folder drops the approval of the earlier one.
  fireEvent.change(screen.getByRole("textbox", { name: "Server" }), { target: { value: "/Users/me/other" } });
  await waitFor(() =>
    expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
      "example.helper": { server: "/Users/me/other" },
    }),
  );
  const denying = applySettings();
  await user.click(await screen.findByRole("button", { name: "Deny" }));
  await act(() => denying);
  expect(forgetFsReadSetting).toHaveBeenCalledTimes(1);
  expect(approveFsReadSetting).toHaveBeenCalledTimes(1);

  // Clearing the value forgets the approval without a dialog.
  fireEvent.change(screen.getByRole("textbox", { name: "Server" }), { target: { value: "" } });
  await waitFor(() =>
    expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
      "example.helper": { server: "" },
    }),
  );
  await act(() => applySettings());
  await waitFor(() => expect(forgetFsReadSetting).toHaveBeenCalledTimes(2));
  expect(forgetFsReadSetting).toHaveBeenLastCalledWith("example.helper", "server");
  expect(screen.queryByText(/Allow Helper to read files under/)).toBeNull();
});

it("lists the plugin's declared secrets on its settings page", async () => {
  setPluginsBackend({
    ...createMemoryPluginsBackend([]),
    list: async () => ({
      plugins: [{ id: "example.helper" } as never],
      activeTheme: null,
      ui: [
        { pluginId: "example.helper", point: "secrets", key: "api-key", decl: { name: "api-key", label: "API key" } },
      ],
    }),
  });
  const { refreshPlugins } = await import("../store");
  await refreshPlugins();
  render(<Harness page="llm" />);
  expect(screen.getByRole("heading", { name: "Secrets" })).toBeInTheDocument();
  expect(await screen.findByLabelText("Value of API key")).toBeInTheDocument();
});

it("preserves the legacy single-schema page", () => {
  const remove = projectSettings("legacy", {
    title: "Legacy",
    properties: [{ key: "enabled", title: "Enabled", type: "boolean", default: true }],
  });
  const Component = useSettingsPages.getState().pages.get("plugins.legacy")!.component!;
  function Legacy() {
    const form = useSettingsFormFor("plugins.legacy", "global");
    return (
      <SettingsFormContext.Provider value={form}>
        <Component />
      </SettingsFormContext.Provider>
    );
  }
  render(<Legacy />);
  expect(screen.getByRole("checkbox", { name: "Enabled" })).toBeChecked();
  remove();
});

it("loads saved plugin settings into the dialog, including dotted plugin ids and keys", () => {
  useProject.setState({
    settings: {
      plugins: { "example.helper": { profiles: [{ name: "Saved", enabled: true, limit: 3 }], "custom.key": ["x"] } },
    } as never,
  });
  openSettings();
  render(<Harness page="llm" />);
  expect(screen.getByRole("textbox", { name: "Model profiles: Name 1" })).toHaveValue("Saved");
});

it.each([{ profiles: [null] }, { profiles: [{}] }, { profiles: [1] }, { profiles: "invalid" }])(
  "falls back from malformed stored tables: %j",
  ({ profiles }) => {
    useProject.setState({ settings: { plugins: { "example.helper": { profiles } } } as never });
    openSettings();
    render(<Harness page="llm" />);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add" })).toBeEnabled();
  },
);

it("keeps Reset ownership on each page while merging plugin map writes", () => {
  const view = render(<Harness page="templates" />);
  fireEvent.change(screen.getAllByRole("textbox")[0]!, { target: { value: "docs" } });
  view.rerender(<Harness page="llm" />);
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(new Set(Object.values(useSettingsDialog.getState().staged).map((c) => c.page)).size).toBe(2);
  act(() => resetPage("plugins.example-helper.settings:templates"));
  expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
    "example.helper": { profiles: [{ name: "Local" }] },
  });
  expect(
    (stagedValue(useSettingsDialog.getState(), "global", "plugins") as Record<string, Record<string, unknown>>)[
      "example.helper"
    ]!.types,
  ).toBeUndefined();
  act(() => resetPage("plugins.example-helper.settings:llm"));
  expect(useSettingsDialog.getState().staged).toEqual({});
});

it.each(["llm", "templates"])("rejects oversized %s edits without discarding other rows", (page) => {
  render(<Harness page={page} />);
  if (page === "llm") {
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
  }
  const inputs = screen.getAllByRole("textbox");
  const prior = inputs[0]!.getAttribute("value");
  fireEvent.change(inputs[0]!, { target: { value: "é".repeat(32769) } });
  expect(screen.getByRole("alert")).toHaveTextContent("The value exceeds this setting’s limits.");
  expect(inputs[0]).toHaveValue(prior);
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(screen.getAllByRole("row")).toHaveLength(4);
  expect(screen.getAllByRole("textbox")[0]).toHaveValue(prior);
});

it.each(["global", "project"] as const)("passes %s scope to the settings command", async (scope) => {
  render(<Harness page="llm" scope={scope} />);
  fireEvent.click(screen.getByRole("button", { name: "Test" }));
  await waitFor(() => expect(run).toHaveBeenCalledWith("example.helper", "test", null, null, [], scope));
});

it("indexes string-list enum options", () => {
  dispose();
  dispose = projectSettings("example.helper", {
    title: "Helper",
    properties: [],
    pages: [
      {
        id: "list",
        title: "Types",
        properties: [
          {
            key: "types",
            title: "Types",
            type: "array",
            default: [],
            items: {
              key: "item",
              title: "Item",
              type: "string",
              default: "feature",
              options: ["feature", "documentation"],
            },
          },
        ],
      },
    ],
  });
  expect(useSettingsPages.getState().pages.get("plugins.example-helper.settings:list")!.keywords).toContain(
    "documentation",
  );
});

it("keeps values that equal the setting's default instead of dropping them", () => {
  useProject.setState({
    settings: { plugins: { "example.helper": { enabled: true, name: "Custom" } } } as never,
  });
  openSettings();
  render(<Harness page="defaults" />);
  fireEvent.click(screen.getByRole("checkbox", { name: "Enabled" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "" } });
  expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toMatchObject({
    "example.helper": { enabled: false, name: "" },
  });
});

it("shows the plugin's setting titles as the plugin wrote them, keeping the IDE's own words translated", () => {
  const previous = useI18n.getState().texts;
  useI18n.setState({ texts: { ...previous, Enabled: "已启用", "Move Up": "上移" } });
  try {
    render(<Harness page="defaults" />);
    expect(screen.getByRole("checkbox", { name: "Enabled" })).toBeInTheDocument();
    expect(screen.queryByText("已启用")).not.toBeInTheDocument();
  } finally {
    useI18n.setState({ texts: previous });
  }
});

it("opens Settings at a plugin's node, one of its pages, a specific setting field, or its permissions", async () => {
  const { registerActions } = await import("@/platform/actions");
  const { openPluginSettings } = await import("../settings");
  const opened: unknown[] = [];
  const unregister = registerActions([
    { id: "file.settings", title: "Settings", run: ({ arg }) => void opened.push(arg) },
  ]);
  try {
    openPluginSettings("acme.models", null, false);
    openPluginSettings("acme.models", "llm", false);
    openPluginSettings("acme.models", "#defaultChatFontSize", false);
    openPluginSettings("acme.models", "llm#profiles", false);
    openPluginSettings("acme.models", null, true);
    await waitFor(() => expect(opened).toHaveLength(5));
    // A separate Settings window gets the plugin or setting key to select as the page's focus.
    expect(opened).toEqual([
      "plugins.acme-models",
      "plugins.acme-models.settings:llm",
      "plugins.acme-models#defaultChatFontSize",
      "plugins.acme-models.settings:llm#profiles",
      "plugins#permissions:acme.models",
    ]);
  } finally {
    unregister();
  }
});

it("scrolls to and focuses the targeted plugin setting field when opened with a #key focus", async () => {
  const scrollIntoView = vi.fn();
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scrollIntoView;
  const consume = vi.fn();
  try {
    const id = "plugins.example-helper.settings:defaults";
    const Component = useSettingsPages.getState().pages.get(id)!.component as ComponentType;
    function FocusHarness() {
      const form = useSettingsFormFor(id, "global");
      return (
        <SettingsFormContext.Provider value={form}>
          <SettingsPageFocusContext.Provider value={{ focus: "name", consume }}>
            <Component />
          </SettingsPageFocusContext.Provider>
        </SettingsFormContext.Provider>
      );
    }
    render(<FocusHarness />);
    const input = screen.getByRole("textbox", { name: "Name" });
    expect(consume).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", inline: "nearest" });
    await waitFor(() => expect(input).toHaveFocus());
  } finally {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  }
});

it("places settings under Languages & Frameworks or Tools without reordering top-level groups, keeping Plugins as default", async () => {
  const { registerSettingsPages } = await import("@/workbench/contributions");
  const { breadcrumb, buildPageTree, filterPageTree } = await import("@/features/settings/model/pages");
  const cleanupBuiltins = registerSettingsPages([
    { id: "appearance", title: "Appearance", group: "Appearance & Behavior", order: 0 },
    { id: "plugins", title: "Plugins", order: 250 },
    { id: "build.compiler", title: "Compiler", group: "Build, Execution, Deployment", order: 355 },
    { id: "languages.go", title: "Go", group: "Languages & Frameworks", order: 390 },
    { id: "languages.zig", title: "Zig", group: "Languages & Frameworks", order: 406 },
    { id: "agents.cli", title: "Agents", group: "Agents", order: 450 },
    { id: "tools.terminal", title: "Terminal", group: "Tools", order: 600 },
  ]);
  const removePerl = projectSettings("acme.perl", {
    title: "Perl",
    group: "languages",
    properties: [],
    pages: [
      {
        id: "general",
        title: "General",
        properties: [{ key: "perlPath", title: "Perl path", type: "string", default: "/usr/bin/perl" }],
      },
      {
        id: "formatting",
        title: "Formatting",
        properties: [{ key: "indent", title: "Indent size", type: "integer", default: 4 }],
      },
    ],
  });
  const removeElixir = projectSettings("acme.elixir", {
    title: "Elixir",
    group: "languages",
    properties: [{ key: "mix", title: "Mix path", type: "string", default: "mix" }],
  });
  const removeDocker = projectSettings("acme.docker", {
    title: "Docker CLI",
    group: "tools",
    properties: [{ key: "context", title: "Context", type: "string", default: "default" }],
  });
  const removeExplicitPlugins = projectSettings("acme.explicit", {
    title: "Explicit Plugins",
    group: "plugins",
    properties: [{ key: "flag", title: "Flag", type: "boolean", default: true }],
  });
  try {
    const tree = buildPageTree(useSettingsPages.getState().pages.values());
    // Root group order is preserved: neither Languages & Frameworks nor Tools moves above Plugins.
    expect(tree.map((n) => n.title)).toEqual([
      "Appearance & Behavior",
      "Plugins",
      "Build, Execution, Deployment",
      "Languages & Frameworks",
      "Agents",
      "Tools",
    ]);

    const languages = tree.find((n) => n.title === "Languages & Frameworks")!;
    expect(languages.children.map((n) => n.title)).toEqual(["Go", "Zig", "Elixir", "Perl"]);
    const perl = languages.children.find((n) => n.title === "Perl")!;
    expect(perl.key).toBe("languages.plugin-acme-perl");
    expect(perl.children.map((n) => [n.key, n.title])).toEqual([
      ["languages.plugin-acme-perl.settings:general", "General"],
      ["languages.plugin-acme-perl.settings:formatting", "Formatting"],
    ]);
    expect(breadcrumb(tree, "languages.plugin-acme-perl.settings:general")).toEqual([
      "Languages & Frameworks",
      "Perl",
      "General",
    ]);

    const tools = tree.find((n) => n.title === "Tools")!;
    expect(tools.children.map((n) => [n.key, n.title])).toEqual([
      ["tools.terminal", "Terminal"],
      ["tools.plugin-acme-docker", "Docker CLI"],
    ]);
    expect(breadcrumb(tree, "tools.plugin-acme-docker")).toEqual(["Tools", "Docker CLI"]);

    const plugins = tree.find((n) => n.key === "plugins")!;
    expect(plugins.children.map((n) => n.key)).toEqual(
      expect.arrayContaining(["plugins.example-helper", "plugins.acme-explicit"]),
    );
    expect(plugins.children.map((n) => n.key)).not.toContain("languages.plugin-acme-perl");

    // Settings search finds the moved page and its setting keywords under Languages & Frameworks.
    const hits = filterPageTree(tree, "Perl path");
    expect(hits.map((n) => n.title)).toEqual(["Languages & Frameworks"]);
    expect(hits[0]!.children.map((n) => n.title)).toEqual(["Perl"]);
    expect(hits[0]!.children[0]!.children.map((n) => n.key)).toEqual(["languages.plugin-acme-perl.settings:general"]);

    // Search Everywhere indexes moved plugin pages with their new breadcrumbs.
    const { settingsSearchEntries } = await import("@/features/settings/searchIndex");
    const entries = await settingsSearchEntries();
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pageId: "languages.plugin-acme-perl",
          title: "Perl",
          path: ["Languages & Frameworks"],
        }),
        expect.objectContaining({
          pageId: "languages.plugin-acme-perl.settings:general",
          title: "General",
          path: ["Languages & Frameworks", "Perl"],
        }),
        expect.objectContaining({
          pageId: "tools.plugin-acme-docker",
          title: "Docker CLI",
          path: ["Tools"],
        }),
      ]),
    );
  } finally {
    removePerl();
    removeElixir();
    removeDocker();
    removeExplicitPlugins();
    cleanupBuiltins();
  }
});

it("keeps stored plugin values and Global / This project scopes after moving to Languages & Frameworks", () => {
  useProject.setState({
    project: { root: "/work", name: "work", trusted: true, isGit: false, settings: {} } as never,
    settings: { plugins: { "acme.perl": { perlPath: "/opt/perl/bin/perl" } } } as never,
  });
  openSettings();
  const remove = projectSettings("acme.perl", {
    title: "Perl",
    group: "languages",
    properties: [],
    pages: [
      {
        id: "general",
        title: "General",
        properties: [{ key: "perlPath", title: "Perl executable", type: "string", default: "/usr/bin/perl" }],
      },
    ],
  });
  try {
    const id = "languages.plugin-acme-perl.settings:general";
    const page = useSettingsPages.getState().pages.get(id)!;
    expect(page.projectScope).toBe(true);
    const Component = page.component as ComponentType;
    function ProjectHarness() {
      const form = useSettingsFormFor(id, "project");
      return (
        <SettingsFormContext.Provider value={form}>
          <Component />
        </SettingsFormContext.Provider>
      );
    }
    render(<ProjectHarness />);
    const input = screen.getByRole("textbox", { name: "Perl executable" });
    expect(input).toHaveValue("/opt/perl/bin/perl");
    fireEvent.change(input, { target: { value: "/usr/local/bin/perl" } });
    expect(stagedValue(useSettingsDialog.getState(), "project", "plugins")).toMatchObject({
      "acme.perl": { perlPath: "/usr/local/bin/perl" },
    });
  } finally {
    remove();
  }
});

it("routes openPluginSettings to the plugin's declared group and keeps permissions on Plugins", async () => {
  const { registerActions } = await import("@/platform/actions");
  const { openPluginSettings } = await import("../settings");
  const { usePlugins } = await import("../store");
  const opened: unknown[] = [];
  const unregister = registerActions([
    { id: "file.settings", title: "Settings", run: ({ arg }) => void opened.push(arg) },
  ]);
  const removePerl = projectSettings("acme.perl", {
    title: "Perl",
    group: "languages",
    properties: [],
    pages: [{ id: "general", title: "General", properties: [] }],
  });
  const previousUi = usePlugins.getState().ui;
  // Also verify lookup from `usePlugins.ui` when not directly projected via `projectSettings`.
  usePlugins.setState({
    ui: [{ pluginId: "acme.docker", point: "settings", key: "settings", decl: { title: "Docker", group: "tools" } }],
  });
  try {
    openPluginSettings("acme.perl", null, false);
    openPluginSettings("acme.perl", "general", false);
    openPluginSettings("acme.perl", "#perlPath", false);
    openPluginSettings("acme.perl", "general#perlPath", false);
    openPluginSettings("acme.perl", null, true);
    openPluginSettings("acme.docker", null, false);
    openPluginSettings("acme.docker", "daemon", false);
    await waitFor(() => expect(opened).toHaveLength(7));
    expect(opened).toEqual([
      "languages.plugin-acme-perl",
      "languages.plugin-acme-perl.settings:general",
      "languages.plugin-acme-perl#perlPath",
      "languages.plugin-acme-perl.settings:general#perlPath",
      "plugins#permissions:acme.perl",
      "tools.plugin-acme-docker",
      "tools.plugin-acme-docker.settings:daemon",
    ]);

    // Disposing removes the remembered group so a reloaded plugin without `group` falls back to Plugins.
    removePerl();
    openPluginSettings("acme.perl", null, false);
    await waitFor(() => expect(opened).toHaveLength(8));
    expect(opened[7]).toBe("plugins.acme-perl");
  } finally {
    removePerl();
    usePlugins.setState({ ui: previousUi });
    unregister();
  }
});
