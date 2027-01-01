import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteSession, Settings } from "@/platform/ipc";

const closed = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@tauri-apps/api/event", () => ({ emitTo: () => Promise.resolve(), listen: () => Promise.resolve(() => {}) }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    label: "settings-main",
    listen: () => Promise.resolve(() => {}),
    onCloseRequested: () => Promise.resolve(() => {}),
    close: closed,
    setTitle: () => Promise.resolve(),
  }),
}));
vi.mock("../dialog/LazySettingsDialog", () => ({
  LazySettingsDialog: () => null,
  LazyProjectStructureDialog: () => null,
  loadBuiltinPages: () => Promise.resolve(() => {}),
  preloadBuiltinRegistry: () => Promise.resolve(),
  unloadBuiltinPages: () => {},
}));

const { activateSettingsWindow } = await import("..");
const { disableRemote, enableRemote } = await import("@/platform/remote");
const { addLocalSshConfig } = await import("@/platform/sshSessions");
const { DEFAULT_SSH_CONFIG } = await import("@/platform/remoteSettings");
const { useProject } = await import("@/platform/project");
const { ContextMenuHost } = await import("@/ui");
const { PageContext } = await import("../components/context");
const { useSshConfigs } = await import("../components/SshConfigSelect");
const { SettingsFooter } = await import("../dialog/SettingsDialog");
const { setAt } = await import("../model/schema");
const { closeSettings, openSettings, useSettingsDialog } = await import("../model/staging");
const { preloadBuiltinPage } = await import("../pages/lazyPage");
const { SSH_PAGES } = await import("../pages/ssh");

const PAGE = "tools.sshConfigurations";
const HOST = "dev@build.example.com:22";
const CONTEXT = { pageId: PAGE, scope: "global" } as const;
const option = SSH_PAGES[0]!.sections![0]!.options[0]!;
if (option.kind !== "custom") throw new Error("SSH editor missing");
const Editor = option.component;

type Machine = "desktop" | "host";
type Args = Record<string, unknown>;
const entry = (id: string, more: object = {}) => ({
  ...DEFAULT_SSH_CONFIG,
  id,
  name: id,
  host: `${id}.example`,
  ...more,
});
const settings = (...configs: ReturnType<typeof entry>[]) => ({ ssh: { configs } }) as unknown as Settings;

let stores: Record<Machine, Settings>;
/** Every command that names a connection, and the machine that ran it. */
let ran: string[];
/** How the host answers a command. */
let hostAnswers: (cmd: string) => Promise<unknown>;
/** What one of this computer's commands waits for. */
let desktopAnswers: (cmd: string) => Promise<unknown>;
let dispose = () => {};

const saved = (machine: Machine) => stores[machine].ssh?.configs?.map((c) => `${c.name}@${c.host}`);

function answer(machine: Machine, cmd: string, args: Args): unknown {
  if (cmd === "settings_get_global" || cmd === "settings_get") return stores[machine];
  if (cmd === "project_current")
    return { root: "/srv/shop", name: "shop", displayName: "shop", settings: stores[machine] };
  if (cmd === "settings_set") {
    stores[machine] = setAt(stores[machine], args.key as string, JSON.parse(args.value as string));
    return stores[machine];
  }
  if (cmd.startsWith("ssh_") || cmd === "remote_list") {
    const { id, key, config, connection } = args as { [name: string]: { id?: string; ssh?: string } | string };
    const named = id ?? key ?? (config as { id: string } | undefined)?.id ?? (connection as { ssh: string })?.ssh;
    ran.push(`${machine} ${cmd} ${String(named)}`);
  }
  if (cmd === "ssh_test") return "Connected";
  if (cmd === "remote_list") return [];
  return cmd === "ssh_password_saved" || cmd === "ssh_needs_secret" ? false : null;
}

async function open() {
  dispose = activateSettingsWindow("main");
  await waitFor(() => expect(useSettingsDialog.getState().pagesLoading).toBe(false));
  render(
    <PageContext.Provider value={CONTEXT}>
      <Editor />
      <SettingsFooter />
      <ContextMenuHost />
    </PageContext.Provider>,
  );
}
const answered = () => waitFor(() => expect(useSettingsDialog.getState().globalLoad).toBeUndefined());
const group = (name: string) => screen.getByRole("group", { name });
const rows = (name: string) =>
  within(group(name))
    .queryAllByRole("option")
    .map((o) => o.firstElementChild!.textContent);
const pick = (name: string, row: string) => fireEvent.mouseDown(within(group(name)).getByText(row));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const add = async (machine: string) => {
  press("Add");
  fireEvent.click(await screen.findByRole("menuitem", { name: machine }));
};
const idle = () => waitFor(() => expect(useSettingsDialog.getState().saving).toBe(false));
const ok = async () => {
  await idle();
  closed.mockClear();
  press("OK");
  await waitFor(() => expect(closed).toHaveBeenCalled());
};
const gate = () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  return { held, release };
};
const never = () => new Promise<never>(() => {});

beforeAll(() => preloadBuiltinPage(PAGE));
beforeEach(() => {
  stores = { desktop: settings(entry("laptop"), entry("gpu")), host: settings(entry("inner")) };
  ran = [];
  hostAnswers = () => Promise.resolve();
  desktopAnswers = () => Promise.resolve();
  vi.stubGlobal("__TAURI_INTERNALS__", {
    transformCallback: () => 1,
    unregisterCallback: () => {},
    metadata: { currentWindow: { label: "settings-main" }, currentWebview: { label: "settings-main" } },
    invoke: async (cmd: string, args: Args) => {
      if (cmd === "window_take_settings_init")
        return {
          launch: { settingsPage: PAGE, newProjects: false },
          remote: {
            target: { kind: "ssh", config: "laptop" },
            root: "/srv/shop",
            host: HOST,
            os: "linux",
            commands: [
              "project_current",
              "remote_list",
              "settings_get",
              "settings_get_global",
              "settings_set",
              "ssh_needs_secret",
              "ssh_password_saved",
              "ssh_set_secret",
              "ssh_test",
              "ssh_trust_host",
            ],
          },
          project: null,
          globalSettings: stores.desktop,
          updates: false,
        };
      if (cmd !== "remote_invoke") {
        await desktopAnswers(cmd);
        return structuredClone(answer("desktop", cmd, args));
      }
      await hostAnswers(args.cmd as string);
      return JSON.stringify(answer("host", args.cmd as string, JSON.parse(args.args as string)));
    },
  });
});
afterEach(() => {
  cleanup();
  dispose();
  closeSettings();
  disableRemote();
  useProject.setState({ project: null, settings: null });
  vi.unstubAllGlobals();
});

describe("SSH Configurations of a remote window", () => {
  it("lists this computer's and the host's apart, and OK changes neither (#15775)", async () => {
    const before = structuredClone(stores);
    await open();
    await answered();
    expect(rows("This Computer")).toEqual(["laptop", "gpu"]);
    expect(rows(HOST)).toEqual(["inner"]);
    await ok();
    expect(stores).toEqual(before);
  });

  it("saves what is added, changed and removed only on the machine it was listed under", async () => {
    // Every save used to copy the list, so both machines often have one connection, and it may differ.
    stores.desktop = settings(entry("gpu", { host: "gpu.example" }), entry("old"));
    stores.host = settings(entry("gpu", { host: "10.0.0.7", keyFile: "/srv/deploy" }), entry("old"));
    await open();
    await answered();
    pick("This Computer", "gpu");
    type("Name", "renamed");
    pick("This Computer", "old");
    press("Remove");
    await add("This Computer");
    type("Name", "here");
    await ok();
    expect(saved("desktop")).toEqual(["renamed@gpu.example", "here@"]);
    expect(saved("host")).toEqual(["gpu@10.0.0.7", "old@old.example"]);

    act(() => useSettingsDialog.setState({ open: true }));
    pick(HOST, "old");
    press("Remove");
    await add(HOST);
    type("Name", "there");
    await ok();
    expect(saved("desktop")).toEqual(["renamed@gpu.example", "here@"]);
    expect(saved("host")).toEqual(["gpu@10.0.0.7", "there@"]);
    expect(stores.host.ssh?.configs?.[0]?.keyFile).toBe("/srv/deploy");
  });

  it("removes the one that was picked when the settings files have no ids", async () => {
    stores = {
      desktop: settings(entry("", { name: "A" })),
      host: settings(entry("", { name: "X" }), entry("", { name: "Y" })),
    };
    await open();
    await answered();
    pick(HOST, "X");
    press("Remove");
    await ok();
    expect([saved("desktop"), saved("host")]).toEqual([["A@.example"], ["Y@.example"]]);
  });

  it("keeps an edit made before the host answers, and saves it once however often Apply is pressed", async () => {
    const answers = gate();
    hostAnswers = () => answers.held;
    await open();
    expect(within(group(HOST)).getByText("Loading…")).toBeInTheDocument();
    pick("This Computer", "gpu");
    type("Name", "renamed");
    press("Apply");
    await waitFor(() => expect(saved("desktop")).toEqual(["laptop@laptop.example", "renamed@gpu.example"]));
    type("Name", "again");
    answers.release();
    await answered();
    expect(rows("This Computer")).toEqual(["laptop", "again"]);
    expect(rows(HOST)).toEqual(["inner"]);
    press("Apply");
    await idle();
    press("Apply");
    await ok();
    expect(saved("desktop")).toEqual(["laptop@laptop.example", "again@gpu.example"]);
    expect(saved("host")).toEqual(["inner@inner.example"]);
  });

  it.each([
    ["never answers", never],
    ["is gone", () => Promise.reject({ kind: "unavailable", message: `Lost the connection to ${HOST}` })],
  ])("saves here, with the password, and closes when the host %s", async (_, host) => {
    stores.desktop = settings(entry("laptop"), entry("gpu", { auth: "password" }));
    hostAnswers = host;
    await open();
    pick("This Computer", "gpu");
    type("Host", "10.0.0.2");
    type("Password", "typed");
    await ok();
    expect(saved("desktop")).toEqual(["laptop@laptop.example", "gpu@10.0.0.2"]);
    expect(ran.filter((r) => r.includes("set_secret"))).toEqual(["desktop ssh_set_secret gpu"]);
    expect(useSettingsDialog.getState().error).toBeNull();
  });

  it.each([
    ["hangs", never],
    ["fails", () => Promise.reject({ kind: "unavailable", message: "offline" })],
  ])("gives this computer its passwords also when saving on the host %s", async (_, host) => {
    const proxy = { kind: "socks", host: "proxy", port: 1080, login: "me" };
    stores.desktop = settings(entry("gpu", { auth: "password", proxy }));
    await open();
    await answered();
    pick(HOST, "inner");
    type("Name", "changed");
    pick("This Computer", "gpu");
    type("Name", "renamed");
    type("Password", "typed");
    type("Proxy password", "also");
    hostAnswers = host;
    press("OK");
    await waitFor(() => expect(ran).toContain("desktop ssh_set_secret ssh-proxy:gpu"));
    expect(ran).toContain("desktop ssh_set_secret gpu");
    expect([saved("desktop"), saved("host")]).toEqual([["renamed@gpu.example"], ["inner@inner.example"]]);
  });

  it.each(["Apply", "OK"])(
    "saves on the host what was there at %s, not what is typed or removed meanwhile",
    async (button) => {
      stores = {
        desktop: settings(entry("gpu", { auth: "password" })),
        host: settings(entry("inner", { auth: "password" }), entry("other")),
      };
      // Unlocking this computer's credential store can take as long as it takes.
      const store = gate();
      desktopAnswers = (cmd) => (cmd === "ssh_set_secret" ? store.held : Promise.resolve());
      await open();
      await answered();
      pick(HOST, "inner");
      type("Name", "wanted");
      pick("This Computer", "gpu");
      type("Password", "typed");
      press(button);
      await waitFor(() => expect(useSettingsDialog.getState().stagedSecrets).not.toEqual({}));
      pick(HOST, "wanted");
      type("Password", "half");
      pick(HOST, "other");
      press("Remove");
      store.release();
      await idle();
      press("Cancel");
      expect(saved("host")).toEqual(["wanted@inner.example", "other@other.example"]);
      expect(ran.filter((r) => r.includes("set_secret"))).toEqual(["desktop ssh_set_secret gpu"]);
    },
  );

  it("saves nothing more after Cancel, also when Settings is open again", async () => {
    stores.desktop = settings(entry("gpu", { auth: "password" }));
    const store = gate();
    desktopAnswers = (cmd) => (cmd === "ssh_set_secret" ? store.held : Promise.resolve());
    await open();
    await answered();
    pick(HOST, "inner");
    type("Name", "changed");
    pick("This Computer", "gpu");
    type("Password", "typed");
    press("OK");
    await waitFor(() => expect(useSettingsDialog.getState().saving).toBe(true));
    press("Cancel");
    act(() => openSettings(PAGE));
    await answered();
    pick(HOST, "inner");
    press("Remove");
    await act(async () => {
      store.release();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(saved("host")).toEqual(["inner@inner.example"]);
    expect(useSettingsDialog.getState().open).toBe(true);
  });

  it("keeps the passwords of connections apart whatever their ids are", async () => {
    const proxy = { kind: "socks", host: "proxy", port: 1080, login: "me" };
    stores.desktop = settings(entry("box", { auth: "password", proxy }));
    stores.host = settings(
      entry("desktop|box", { auth: "password", proxy }),
      entry("global|box", { auth: "password" }),
    );
    await open();
    await answered();
    pick(HOST, "desktop|box");
    type("Password", "typed");
    type("Proxy password", "also");
    pick(HOST, "global|box");
    type("Password", "typed");
    pick("This Computer", "box");
    expect(screen.getByLabelText("Password")).toHaveValue("");
    await ok();
    expect(ran.filter((r) => r.includes("set_secret"))).toEqual([
      "host ssh_set_secret desktop|box",
      "host ssh_set_secret global|box",
      "host ssh_set_secret ssh-proxy:desktop|box",
    ]);
  });

  it("shows a connection when the lists arrive after the page, as with Settings in the main window", async () => {
    enableRemote({
      target: { kind: "ssh", config: "laptop" },
      root: "/srv/shop",
      host: HOST,
      os: "linux",
      commands: ["settings_get_global"],
    } as unknown as RemoteSession);
    openSettings(PAGE);
    render(
      <PageContext.Provider value={CONTEXT}>
        <Editor />
      </PageContext.Provider>,
    );
    expect(await screen.findByLabelText("Name")).toHaveValue("laptop");
  });

  it("offers nothing to edit on a host whose list can't be read", async () => {
    hostAnswers = () => Promise.reject({ kind: "unavailable", message: "gone" });
    await open();
    expect(await within(group(HOST)).findByText(/Could not load the SSH configurations on dev@build/)).toBeVisible();
    press("Add");
    fireEvent.click(await screen.findByRole("menuitem", { name: HOST }));
    expect(useSettingsDialog.getState().staged).toEqual({});
    expect(saved("host")).toEqual(["inner@inner.example"]);
  });

  it("saves here even when saving on the host fails, and takes back an addition before the next try", async () => {
    await open();
    await answered();
    await add("This Computer");
    type("Name", "here");
    await add(HOST);
    type("Name", "typo");
    hostAnswers = (cmd) =>
      cmd === "settings_set" ? Promise.reject({ kind: "unavailable", message: "offline" }) : Promise.resolve();
    press("OK");
    expect(await screen.findByText(/Could not save: ssh.configs: offline/)).toBeInTheDocument();
    expect(saved("desktop")).toContain("here@");
    hostAnswers = () => Promise.resolve();
    press("Remove");
    await add(HOST);
    type("Name", "there");
    await ok();
    expect(saved("desktop")).toEqual(["laptop@laptop.example", "gpu@gpu.example", "here@"]);
    expect(saved("host")).toEqual(["inner@inner.example", "there@"]);
  });

  it.each([
    ["This Computer", "desktop"],
    [HOST, "host"],
  ] as const)("tests, browses and keeps passwords of %s's connections on that machine", async (title, machine) => {
    const proxy = { kind: "socks", host: "proxy", port: 1080, login: "me" };
    const same = settings(entry("same", { auth: "password", proxy }));
    stores = { desktop: same, host: structuredClone(same) };
    // This computer's don't need the host at all.
    if (machine === "desktop") hostAnswers = never;
    await open();
    if (machine === "host") await answered();
    pick("This Computer", "same");
    await act(async () => {});
    ran = [];
    pick(title, "same");
    if (machine === "desktop") {
      // Shown already: ask again as a newly picked one does.
      press("Copy");
      pick(title, "same");
    }
    await waitFor(() => expect(ran).toContain(`${machine} ssh_needs_secret same`));
    await waitFor(() => expect(ran).toContain(`${machine} ssh_password_saved ssh-proxy:same`));
    fireEvent.click(screen.getAllByRole("button", { name: "Browse" }).at(-1)!);
    await waitFor(() => expect(ran).toContain(`${machine} remote_list same`));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    type("Password", "typed");
    type("Proxy password", "also");
    press("Test Connection");
    expect(await screen.findByText("Connected")).toBeInTheDocument();
    press("Apply");
    await waitFor(() => expect(ran).toContain(`${machine} ssh_set_secret ssh-proxy:same`));
    expect(ran).toEqual(expect.arrayContaining([`${machine} ssh_test same`, `${machine} ssh_set_secret same`]));
    expect(ran.filter((r) => r.includes(" same") && !r.startsWith(machine))).toEqual([]);
  });

  it("offers deployment servers and run targets the host's", async () => {
    await open();
    await answered();
    expect(renderHook(useSshConfigs).result.current.map((c) => c.name)).toEqual(["inner"]);
  });

  it("adds a host picked in Remote Development to this computer's list as it is saved now", async () => {
    await open();
    await answered();
    stores.desktop = settings(entry("laptop"), entry("from-another-window"));
    await addLocalSshConfig(entry("devbox"));
    expect(stores.desktop.ssh?.configs?.map((c) => c.id)).toEqual(["laptop", "from-another-window", "devbox"]);
    expect(saved("host")).toEqual(["inner@inner.example"]);
  });
});
