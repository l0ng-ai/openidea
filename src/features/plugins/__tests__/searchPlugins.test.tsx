import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PluginInfo } from "@/bindings";
import { deferred } from "@/test/deferred";
import { MessagesHost } from "@/workbench/messages";
import { provideNotificationService, useSearchPlugins, type NotificationService } from "@/workbench/contributions";
import { createMemoryPluginsBackend, setPluginsBackend, type PluginsBackend } from "../backend";
import { selectedIconTheme, useIconThemes } from "../iconThemes";
import { searchablePlugin, startSearchPlugins } from "../searchPlugins";
import { refreshPlugins, usePlugins } from "../store";

type Note = Parameters<NotificationService["notify"]>[0];
let notes: Note[];
let stops: Array<() => void>;

function plugin(partial: Partial<PluginInfo> & Pick<PluginInfo, "id">): PluginInfo {
  return {
    name: partial.id,
    version: "1.0.0",
    description: "",
    authors: [],
    homepage: null,
    changeNotes: null,
    icon: null,
    javaAgent: null,
    source: "installed",
    path: `/plugins/${partial.id}`,
    enabled: true,
    status: "active",
    error: null,
    hasCode: true,
    capabilities: [],
    netHosts: [],
    netSettings: [],
    fsReadSettings: [],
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
    ...partial,
  };
}

beforeEach(() => {
  notes = [];
  stops = [];
  provideNotificationService({ notify: (n) => void notes.push(n) });
  setPluginsBackend(createMemoryPluginsBackend());
  usePlugins.setState({
    plugins: [],
    ui: [],
    activeTheme: null,
    loaded: false,
    loading: false,
    error: null,
    busy: {},
    installing: false,
    catalog: null,
    catalogError: null,
  });
  useIconThemes.setState({ override: undefined });
});

afterEach(() => {
  act(() => {
    for (const stop of stops.splice(0)) stop();
    usePlugins.setState({ plugins: [], ui: [], loaded: false, busy: {} });
    useIconThemes.setState({ override: undefined });
  });
  setPluginsBackend(null);
});

describe("searchablePlugin", () => {
  it("maps plugin fields, searchable text and busy state from the store", () => {
    const mapped = searchablePlugin(
      plugin({
        id: "alpha",
        name: "Alpha",
        version: "2.1.0",
        description: "Handles Markdown",
        descriptionLocales: { "zh-CN": "处理 Markdown" },
        authors: ["Ada", "Bob"],
        contributions: [
          { point: "commands", label: "Alpha: Format" },
          { point: "languages", label: "Alpha Lang" },
        ],
        source: "dev",
        enabled: false,
        projectOverride: false,
        status: "disabled",
      }),
      { alpha: true },
    );
    expect(mapped).toEqual({
      id: "alpha",
      name: "Alpha",
      version: "2.1.0",
      searchText: ["alpha", "Handles Markdown", "处理 Markdown", "Ada", "Bob", "Alpha: Format", "Alpha Lang"]
        .join("\n")
        .toLowerCase(),
      description: "Handles Markdown",
      enabled: false,
      busy: true,
    });
    expect(searchablePlugin(plugin({ id: "plain", name: "Plain", source: "linked" }))).toMatchObject({
      id: "plain",
      name: "Plain",
      enabled: true,
      busy: false,
    });
    const busy = searchablePlugin(plugin({ id: "busy", projectOverride: true, enabled: false }), { busy: true });
    expect(busy).toMatchObject({ enabled: false, busy: true });
  });
});

describe("startSearchPlugins", () => {
  it("contributes the plugin store reactively through late registration, busy state and disposal", async () => {
    const base = createMemoryPluginsBackend([
      plugin({
        id: "hello",
        name: "Hello",
        version: "2.1.0",
        description: "Greets",
        descriptionLocales: { "zh-CN": "问候" },
        authors: ["Ada"],
        contributions: [{ point: "commands", label: "Say hello" }],
      }),
      plugin({
        id: "toy",
        name: "Toy Language",
        version: "0.3.0",
        enabled: false,
        source: "linked",
        status: "disabled",
        projectOverride: false,
      }),
      plugin({ id: "dev", name: "Dev Tool", source: "dev" }),
    ]);
    setPluginsBackend(base);
    const { result } = renderHook(() => useSearchPlugins());
    expect(result.current.ready).toBe(false);
    expect(result.current.plugins).toEqual([]);

    await act(async () => {
      await refreshPlugins();
    });
    expect(usePlugins.getState().loaded).toBe(true);
    expect(result.current.ready).toBe(false);

    act(() => {
      stops.push(startSearchPlugins());
    });
    expect(result.current.ready).toBe(true);
    expect(result.current.plugins.map((p) => p.id)).toEqual(["hello", "toy", "dev"]);
    expect(result.current.plugins[0]).toMatchObject({
      id: "hello",
      name: "Hello",
      version: "2.1.0",
      description: "Greets",
      enabled: true,
      busy: false,
    });
    expect(result.current.plugins[0]!.searchText).toContain("say hello");
    expect(result.current.plugins[0]!.searchText).toContain("问候");
    expect(result.current.plugins[1]).toMatchObject({ enabled: false, busy: false });

    act(() => {
      usePlugins.setState({ busy: { hello: true } });
    });
    expect(result.current.plugins.find((p) => p.id === "hello")?.busy).toBe(true);

    act(() => {
      stops.pop()!();
    });
    expect(result.current.ready).toBe(false);
    expect(result.current.plugins).toEqual([]);
    act(() => {
      usePlugins.setState({ plugins: [plugin({ id: "late" })], loaded: true, busy: {} });
    });
    expect(result.current.plugins).toEqual([]);
    expect(result.current.ready).toBe(false);
  });

  it("toggles a global plugin globally and a project override in project scope", async () => {
    const base = createMemoryPluginsBackend([
      plugin({ id: "plain", name: "Plain" }),
      plugin({ id: "project", name: "Project", enabled: true, globalEnabled: false, projectOverride: true }),
    ]);
    const setEnabled = vi.fn(async (id: string, enabled: boolean) => base.setEnabled(id, enabled));
    const setProjectEnabled = vi.fn(async (id: string, enabled: boolean | null, onlyThisProject?: boolean) =>
      base.setProjectEnabled(id, enabled, onlyThisProject),
    );
    setPluginsBackend({ ...base, setEnabled, setProjectEnabled } as PluginsBackend);
    await refreshPlugins();
    stops.push(startSearchPlugins());
    const { result } = renderHook(() => useSearchPlugins());
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.toggle("plain", false);
    });
    expect(setEnabled).toHaveBeenCalledWith("plain", false);
    expect(setProjectEnabled).not.toHaveBeenCalled();
    expect(usePlugins.getState().plugins.find((p) => p.id === "plain")?.enabled).toBe(false);

    await act(async () => {
      await result.current.toggle("project", false);
    });
    expect(setProjectEnabled).toHaveBeenCalledWith("project", false, false);
    expect(setEnabled).toHaveBeenCalledTimes(1);
    expect(usePlugins.getState().plugins.find((p) => p.id === "project")?.enabled).toBe(false);
  });

  it("asks before disabling a plugin that enabled plugins need", async () => {
    const calls: Array<[string, boolean]> = [];
    const base = createMemoryPluginsBackend([
      plugin({ id: "base", name: "Base", dependents: [{ id: "plus", name: "Plus", enabled: true }] }),
    ]);
    setPluginsBackend({
      ...base,
      setEnabled: async (id, enabled) => {
        calls.push([id, enabled]);
        await base.setEnabled(id, enabled);
      },
    });
    await refreshPlugins();
    stops.push(startSearchPlugins());
    const { result } = renderHook(() => useSearchPlugins());
    render(<MessagesHost />);
    await waitFor(() => expect(result.current.ready).toBe(true));
    const user = userEvent.setup();

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.toggle("base", false);
    });
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Plus needs Base and stops while it is disabled. Disable it anyway?");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await act(async () => {
      await pending;
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls).toEqual([]);
    expect(usePlugins.getState().plugins[0]?.enabled).toBe(true);

    act(() => {
      pending = result.current.toggle("base", false);
    });
    const confirmed = await screen.findByRole("dialog");
    await user.click(within(confirmed).getByRole("button", { name: "Disable" }));
    await act(async () => {
      await pending;
    });
    expect(calls).toEqual([["base", false]]);
    expect(usePlugins.getState().plugins[0]?.enabled).toBe(false);
  });

  it("marks a plugin busy during a toggle, ignores another toggle and clears busy afterwards", async () => {
    const base = createMemoryPluginsBackend([plugin({ id: "alpha", name: "Alpha" })]);
    const realSetEnabled = base.setEnabled.bind(base);
    const gate = deferred<void>();
    const setEnabled = vi.fn(async (id: string, enabled: boolean) => {
      await gate.promise;
      await realSetEnabled(id, enabled);
    });
    setPluginsBackend({ ...base, setEnabled });
    await refreshPlugins();
    stops.push(startSearchPlugins());
    const { result } = renderHook(() => useSearchPlugins());
    await waitFor(() => expect(result.current.ready).toBe(true));

    let first!: Promise<void>;
    act(() => {
      first = result.current.toggle("alpha", false);
    });
    await waitFor(() => expect(result.current.plugins[0]?.busy).toBe(true));
    expect(setEnabled).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.toggle("alpha", true);
    });
    expect(setEnabled).toHaveBeenCalledTimes(1);
    expect(result.current.plugins[0]?.busy).toBe(true);

    await act(async () => {
      gate.resolve();
      await first;
    });
    await waitFor(() => expect(result.current.plugins[0]?.busy).toBe(false));
    expect(result.current.plugins[0]?.enabled).toBe(false);
  });

  it("notifies on a failed toggle and clears the busy state", async () => {
    const base = createMemoryPluginsBackend([plugin({ id: "alpha", name: "Alpha" })]);
    setPluginsBackend({
      ...base,
      setEnabled: async () => {
        throw new Error("host refused");
      },
    });
    await refreshPlugins();
    stops.push(startSearchPlugins());
    const { result } = renderHook(() => useSearchPlugins());
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.toggle("alpha", false);
    });
    expect(notes.at(-1)).toMatchObject({
      group: "plugins",
      level: "error",
      title: "Could not disable Alpha",
      body: "host refused",
    });
    expect(result.current.plugins.find((p) => p.id === "alpha")?.busy).toBe(false);
    expect(result.current.plugins.find((p) => p.id === "alpha")?.enabled).toBe(true);
  });

  it("enables failed and needs-consent plugins through setPluginEnabled, not reload", async () => {
    const base = createMemoryPluginsBackend([
      plugin({ id: "failed", name: "Failed Plugin", enabled: false, status: "failed", error: "boom" }),
      plugin({ id: "consent", name: "Consent Plugin", enabled: false, status: "needsConsent" }),
    ]);
    const setEnabled = vi.fn(async (id: string, enabled: boolean) => base.setEnabled(id, enabled));
    const reload = vi.fn(async (id: string) => base.reload(id));
    setPluginsBackend({ ...base, setEnabled, reload });
    await refreshPlugins();
    stops.push(startSearchPlugins());
    const { result } = renderHook(() => useSearchPlugins());
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.toggle("failed", true);
      await result.current.toggle("consent", true);
    });
    expect(setEnabled).toHaveBeenCalledWith("failed", true);
    expect(setEnabled).toHaveBeenCalledWith("consent", true);
    expect(reload).not.toHaveBeenCalled();
    expect(result.current.plugins.find((p) => p.id === "failed")?.enabled).toBe(true);
    expect(result.current.plugins.find((p) => p.id === "consent")?.enabled).toBe(true);
  });

  it("adopts the first icon theme of a plugin when enabling it", async () => {
    const base = createMemoryPluginsBackend([
      plugin({ id: "icons", name: "Icons", enabled: false, status: "disabled", hasCode: false }),
    ]);
    setPluginsBackend({
      ...base,
      list: async () => {
        const snapshot = await base.list();
        return {
          ...snapshot,
          ui: [{ pluginId: "icons", point: "iconThemes", key: "dark", decl: { id: "dark", label: "Dark" } }],
        };
      },
    });
    await refreshPlugins();
    stops.push(startSearchPlugins());
    const { result } = renderHook(() => useSearchPlugins());
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(selectedIconTheme()).toBeNull();

    await act(async () => {
      await result.current.toggle("icons", true);
    });
    expect(selectedIconTheme()).toBe("icons/dark");
  });
});
