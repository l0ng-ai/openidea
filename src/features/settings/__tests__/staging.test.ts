import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "@/platform/ipc";
import { DEFAULT_SSH_CONFIG } from "@/platform/remoteSettings";
import { SUPPORTED_LOCALES } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { registerActions } from "@/platform/actions";
import { DEFAULT_SETTINGS, getAt, setAt, validateSettings } from "../model/schema";
import { DEFAULT_PAGE } from "../model/staging";
import { lastSettingsPage, rememberSettingsPage } from "../model/lastPage";
import {
  applySettings,
  closeSettings,
  openSettings,
  selectNextPage,
  selectPage,
  selectPreviousPage,
  pendingChanges,
  persistChanges,
  resetPage,
  stage,
  stageSshSecret,
  stageMapEntry,
  SSH_SETTINGS_PAGE,
  stagedValue,
  useSettingsDialog,
  type PersistDeps,
} from "../model/staging";

function fakeBackend(fail?: string) {
  let current: Settings = structuredClone(useProject.getState().settings) as Settings;
  const set = vi.fn(async (_scope: string, key: string, json: string) => {
    if (key === fail) throw new Error("invalid value");
    current = setAt(current, key, JSON.parse(json));
    return current;
  });
  const reload = vi.fn(async () => useProject.setState({ settings: current }));
  const setSecret = vi.fn(async (_id: string, _secret: string, _save: boolean) => {});
  return { deps: { set, setSecret, reload, backend: true } satisfies PersistDeps, set, setSecret, reload };
}

describe("settings staging", () => {
  beforeEach(() => {
    useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS) as Settings, project: null });
    openSettings("editor.general");
  });

  it("checks for updates once an applied channel change is saved", async () => {
    const run = vi.fn();
    const off = registerActions([{ id: "app.checkForUpdates", title: "Check", run }]);
    stage("general.updates", "global", "general.autoCheckUpdates", false);
    await applySettings(fakeBackend().deps);
    expect(run).not.toHaveBeenCalled();

    const channel = useSettingsDialog.getState().base.general.updateChannel === "stable" ? "nightly" : "stable";
    stage("general.updates", "global", "general.updateChannel", channel);
    await applySettings(fakeBackend().deps);
    expect(run).toHaveBeenCalledTimes(1);
    off();
  });

  it("stages edits without writing and shows staged values", () => {
    stage("editor.general", "global", "editor.showWhitespace", true);
    const s = useSettingsDialog.getState();
    expect(stagedValue(s, "global", "editor.showWhitespace")).toBe(true);
    expect(stagedValue(s, "project", "editor.showWhitespace")).toBe(false);
    expect(useProject.getState().settings?.editor?.showWhitespace).toBe(false);
  });

  it("compares the Global scope with the global layer, not the project's values", () => {
    const projectValue = setAt(useSettingsDialog.getState().base, "editor.tabSize", 8);
    useSettingsDialog.setState({ base: projectValue });
    const s = () => useSettingsDialog.getState();
    expect(stagedValue(s(), "global", "editor.tabSize")).toBe(4);
    expect(stagedValue(s(), "project", "editor.tabSize")).toBe(8);
    // 8 is new for the global layer even though the project already has it.
    stage("editor.general", "global", "editor.tabSize", 8);
    expect(pendingChanges(s())).toEqual([{ scope: "global", key: "editor.tabSize", value: 8, page: "editor.general" }]);
    stage("editor.general", "project", "editor.tabSize", 8);
    expect(pendingChanges(s())).toHaveLength(1);
  });

  it("stages entries of map settings and fields inside them", () => {
    const page = "languages.servers";
    const s = () => useSettingsDialog.getState();
    // A field of an entry nobody has set yet; reading the map shows it.
    stage(page, "global", "languageServers.rust-analyzer.args", ["--log"]);
    expect(stagedValue(s(), "global", "languageServers")).toEqual({ "rust-analyzer": { args: ["--log"] } });
    // Cleared again: nothing to write.
    stage(page, "global", "languageServers.rust-analyzer.args", null);
    expect(pendingChanges(s())).toEqual([]);

    // A new entry, then an edit inside it: one write of the whole entry.
    stage(page, "global", "languageServers.ruff", { command: "ruff", languages: ["python"] });
    stage(page, "global", "languageServers.ruff.args", ["server"]);
    stage(page, "global", "languageServers.ruff.command", null);
    expect(stagedValue(s(), "global", "languageServers.ruff.args")).toEqual(["server"]);
    expect(pendingChanges(s()).map((c) => [c.key, c.value])).toEqual([
      ["languageServers.ruff", { languages: ["python"], args: ["server"] }],
    ]);

    // Removing an entry drops the edits staged inside it.
    stage(page, "global", "languageServers.gopls.env", { GOFLAGS: "-mod=mod" });
    stage(page, "global", "languageServers.gopls", null);
    stage(page, "global", "languageServers.ruff", null);
    expect(pendingChanges(s())).toEqual([]);
    expect(stagedValue(s(), "global", "languageServers")).toEqual({});
  });

  it("opens Settings for New Projects on request", () => {
    expect(useSettingsDialog.getState().newProjects).toBe(false);
    openSettings("languages.java", { newProjects: true });
    expect(useSettingsDialog.getState()).toMatchObject({ newProjects: true, pageId: "languages.java" });
    openSettings();
    expect(useSettingsDialog.getState().newProjects).toBe(false);
  });

  it("drops edits that return to the effective value", () => {
    stage("editor.general", "global", "editor.tabSize", 2);
    stage("editor.general", "global", "editor.tabSize", 4);
    expect(pendingChanges(useSettingsDialog.getState())).toEqual([]);
  });

  it("diffs into one settingsSet call per changed key, global before project", async () => {
    stage("editor.font", "project", "editor.fontSize", 15);
    stage("editor.general", "global", "editor.showWhitespace", true);
    stage("editor.files", "global", "files.exclude", ["**/dist"]);
    stage("keymap", "global", "keymapOverrides", { "file.save": ["Ctrl+S"] });
    const { deps, set, reload } = fakeBackend();
    expect(await applySettings(deps)).toBe(true);
    expect(set.mock.calls).toEqual([
      ["global", "editor.showWhitespace", "true"],
      ["global", "files.exclude", '["**/dist"]'],
      ["global", "keymapOverrides", '{"file.save":["Ctrl+S"]}'],
      ["project", "editor.fontSize", "15"],
    ]);
    expect(reload).toHaveBeenCalledOnce();
    const s = useSettingsDialog.getState();
    expect(s.staged).toEqual({});
    expect(s.base.editor.showWhitespace).toBe(true);
    expect(useProject.getState().settings?.files?.exclude).toEqual(["**/dist"]);
  });

  it("keeps failed and unsent edits staged and reports the error", async () => {
    stage("appearance", "global", "appearance.theme", "dark");
    stage("editor.general", "global", "editor.showWhitespace", true);
    const { deps, set } = fakeBackend("editor.showWhitespace");
    expect(await applySettings(deps)).toBe(false);
    expect(set).toHaveBeenCalledTimes(2);
    const s = useSettingsDialog.getState();
    expect(s.error).toMatch(/editor\.showWhitespace: invalid value/);
    expect(Object.values(s.staged).map((c) => c.key)).toEqual(["editor.showWhitespace"]);
    expect(s.base.appearance.theme).toBe("dark");
  });

  it("Reset discards one page's edits", () => {
    stage("appearance", "global", "appearance.theme", "light");
    stage("editor.general", "global", "editor.showWhitespace", true);
    resetPage("appearance");
    expect(Object.values(useSettingsDialog.getState().staged).map((c) => c.page)).toEqual(["editor.general"]);
    closeSettings();
    expect(useSettingsDialog.getState()).toMatchObject({ open: false, staged: {} });
  });

  it("applies to the session when there is no backend", async () => {
    const r = await persistChanges([{ scope: "global", key: "appearance.uiFontSize", value: 14, page: "appearance" }], {
      set: vi.fn(),
      setSecret: vi.fn(),
      reload: vi.fn(),
      backend: false,
    });
    expect(r).toEqual({ written: ["global|appearance.uiFontSize"], error: null });
    expect(useProject.getState().settings?.appearance?.uiFontSize).toBe(14);
  });
});

describe("SSH secret staging", () => {
  const id = "ssh-staging";
  let secret: string;
  beforeEach(() => {
    secret = crypto.randomUUID();
    useProject.setState({
      settings: validateSettings({ ssh: { configs: [{ ...DEFAULT_SSH_CONFIG, id, auth: "password" }] } }),
      project: null,
    });
    openSettings(SSH_SETTINGS_PAGE);
  });

  it.each([false, true])("writes only the final value once, after settings, with Save=%s", async (saveSecret) => {
    const { deps, set, setSecret } = fakeBackend();
    stageSshSecret(id, crypto.randomUUID());
    stageSshSecret(id, secret);
    const configs = useSettingsDialog.getState().globalBase.ssh.configs.map((c) => ({ ...c, saveSecret }));
    stage(SSH_SETTINGS_PAGE, "global", "ssh.configs", configs);
    expect(setSecret).not.toHaveBeenCalled();
    expect(await applySettings(deps)).toBe(true);
    expect(setSecret).toHaveBeenCalledOnce();
    const args = setSecret.mock.calls[0]!;
    expect(args[0]).toBe(id);
    expect(args[1] === secret).toBe(true);
    expect(args[2]).toBe(saveSecret);
    if (set.mock.calls.length) {
      expect(set.mock.invocationCallOrder[0]! < setSecret.mock.invocationCallOrder[0]!).toBe(true);
    }
    expect(useSettingsDialog.getState().stagedSecrets).toEqual({});
    expect(JSON.stringify(useProject.getState().settings).includes(secret)).toBe(false);
    expect(await applySettings(deps)).toBe(true);
    expect(setSecret).toHaveBeenCalledOnce();
  });

  it("saves a new configuration before its credential", async () => {
    const config = useSettingsDialog.getState().globalBase.ssh.configs[0]!;
    useProject.setState({ settings: validateSettings(undefined) });
    openSettings(SSH_SETTINGS_PAGE);
    const { deps, setSecret } = fakeBackend();
    stage(SSH_SETTINGS_PAGE, "global", "ssh.configs", [config]);
    stageSshSecret(id, secret);
    setSecret.mockImplementation(async () => {
      expect(useProject.getState().settings?.ssh?.configs?.some((c) => c.id === id)).toBe(true);
    });
    expect(await applySettings(deps)).toBe(true);
    expect(setSecret).toHaveBeenCalledOnce();
  });

  it("Cancel discards the credential without writing it", async () => {
    const { deps, setSecret } = fakeBackend();
    stageSshSecret(id, secret);
    closeSettings();
    openSettings(SSH_SETTINGS_PAGE);
    expect(useSettingsDialog.getState().stagedSecrets).toEqual({});
    expect(await applySettings(deps)).toBe(true);
    expect(setSecret).not.toHaveBeenCalled();
  });

  it("Reset clears only this page's credentials, and an empty field leaves storage untouched", async () => {
    const { deps, setSecret } = fakeBackend();
    stageSshSecret(id, secret);
    resetPage("appearance");
    expect(useSettingsDialog.getState().stagedSecrets[`global|${id}`] === secret).toBe(true);
    resetPage(SSH_SETTINGS_PAGE);
    expect(useSettingsDialog.getState().stagedSecrets).toEqual({});
    stageSshSecret(id, secret);
    stageSshSecret(id, "");
    expect(useSettingsDialog.getState().stagedSecrets).toEqual({});
    expect(await applySettings(deps)).toBe(true);
    expect(setSecret).not.toHaveBeenCalled();
  });

  it("retains a failed write for retry without reapplying successful settings", async () => {
    const { deps, set, setSecret } = fakeBackend();
    setSecret.mockRejectedValueOnce(new Error("Unavailable"));
    stageSshSecret(id, secret);
    stage("editor.general", "global", "editor.tabSize", 2);
    expect(await applySettings(deps)).toBe(false);
    expect(useSettingsDialog.getState().stagedSecrets[`global|${id}`] === secret).toBe(true);
    expect(useSettingsDialog.getState()).toMatchObject({ error: "SSH secret: Unavailable", saving: false, staged: {} });
    expect(await applySettings(deps)).toBe(true);
    expect(set).toHaveBeenCalledOnce();
    expect(setSecret).toHaveBeenCalledTimes(2);
    expect(useSettingsDialog.getState().stagedSecrets).toEqual({});
    expect(useSettingsDialog.getState().error).toBeNull();
  });

  it("does not write credentials when settings fail", async () => {
    const { deps, setSecret } = fakeBackend("ssh.configs");
    stageSshSecret(id, secret);
    stage(SSH_SETTINGS_PAGE, "global", "ssh.configs", []);
    expect(await applySettings(deps)).toBe(false);
    expect(setSecret).not.toHaveBeenCalled();
    expect(useSettingsDialog.getState().stagedSecrets[`global|${id}`] === secret).toBe(true);
  });

  it("does not write a credential for a configuration removed before Apply", async () => {
    const { deps, setSecret } = fakeBackend();
    stageSshSecret(id, secret);
    stage(SSH_SETTINGS_PAGE, "global", "ssh.configs", []);
    expect(await applySettings(deps)).toBe(true);
    expect(setSecret).not.toHaveBeenCalled();
    expect(useSettingsDialog.getState().stagedSecrets).toEqual({});
  });
});

describe("validateSettings", () => {
  it("defaults focus synchronization on and preserves an explicit opt-out", () => {
    expect(validateSettings({ files: {} }).files.syncOnFocus).toBe(true);
    expect(validateSettings({ files: { syncOnFocus: false } }).files.syncOnFocus).toBe(false);
  });

  it("fills defaults for missing or malformed values", () => {
    expect(validateSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(validateSettings("garbage")).toEqual(DEFAULT_SETTINGS);
    const v = validateSettings({
      appearance: { theme: "neon", accent: "red", uiFontSize: 400, locale: "xx" },
      editor: { fontSize: "big", tabSize: 2.6, lineHeight: -1, softWrap: "yes", fontFamily: "  " },
      files: { exclude: ["**/a", 3, "", null] },
      keymap: 12,
      keymapOverrides: { "file.save": ["Ctrl+S", 1], bad: "Meta+S" },
      general: null,
    });
    expect(v.appearance).toMatchObject({ theme: "light", accent: "#3871e1", uiFontSize: 18, locale: "en", zoom: 100 });
    expect(v.editor).toMatchObject({
      fontSize: 13,
      tabSize: 3,
      lineHeight: 8,
      softWrap: true,
      fontFamily: "JetBrains Mono",
    });
    expect(v.files.exclude).toEqual(["**/a"]);
    expect(v.keymap).toBe("intellij-macos");
    expect(v.keymapOverrides).toEqual({ "file.save": ["Ctrl+S"] });
    expect(v.general).toEqual(DEFAULT_SETTINGS.general);
  });

  it("normalizes action abbreviations", () => {
    const v = validateSettings({
      actionAbbreviations: { " file.save ": [" cp ", "", "cp", 3], "test.empty": ["  "], "bad.id": "cp" },
    });
    expect(v.actionAbbreviations).toEqual({ "file.save": ["cp"] });
    expect(validateSettings({ actionAbbreviations: "cp" }).actionAbbreviations).toEqual({});
  });

  it("keeps valid values, including dark-hc", () => {
    const v = validateSettings({ appearance: { theme: "dark-hc", accent: "#C9A080", locale: "zh" } });
    expect(v.appearance).toMatchObject({ theme: "dark-hc", accent: "#c9a080", locale: "zh" });
    for (const locale of SUPPORTED_LOCALES)
      expect(validateSettings({ appearance: { locale } }).appearance.locale).toBe(locale);
  });

  it("reads and writes dotted keys immutably", () => {
    const src = { editor: { fontSize: 13 } };
    const out = setAt(src, "editor.fontSize", 14);
    expect(src.editor.fontSize).toBe(13);
    expect(getAt(out, "editor.fontSize")).toBe(14);
    expect(getAt(out, "editor.nope.deeper")).toBeUndefined();
  });
});

describe("literal map entry staging", () => {
  beforeEach(() => {
    useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS) as Settings, project: null });
    openSettings();
  });
  it("preserves literal dots, per-page ownership, and merges one write per scope", async () => {
    stageMapEntry("templates", "global", "plugins", ["example.helper", "prompt.with.dots"], ["one"]);
    stageMapEntry("llm", "global", "plugins", ["example.helper", "profiles"], [{ name: "Local" }]);
    stageMapEntry("other", "project", "plugins", ["other.plugin", "enabled"], true);
    expect(pendingChanges(useSettingsDialog.getState())).toHaveLength(2);
    resetPage("llm");
    expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toEqual({
      "example.helper": { "prompt.with.dots": ["one"] },
    });
    const backend = fakeBackend();
    expect(await applySettings(backend.deps)).toBe(true);
    expect(backend.set.mock.calls.map((c) => [c[0], c[1], JSON.parse(c[2])])).toEqual([
      ["global", "plugins", { "example.helper": { "prompt.with.dots": ["one"] } }],
      ["project", "plugins", { "other.plugin": { enabled: true } }],
    ]);
    expect(useSettingsDialog.getState().staged).toEqual({});
  });
  it("removes only its own override and clears a reverted edit", () => {
    const base = validateSettings({ plugins: { "example.helper": { "a.b": 1, keep: true } } });
    useSettingsDialog.setState({ base, globalBase: base });
    stageMapEntry("a", "global", "plugins", ["example.helper", "a.b"], null);
    expect(stagedValue(useSettingsDialog.getState(), "global", "plugins")).toEqual({
      "example.helper": { keep: true },
    });
    stageMapEntry("a", "global", "plugins", ["example.helper", "a.b"], 1);
    expect(useSettingsDialog.getState().staged).toEqual({});
  });
});

describe("reopening Settings", () => {
  beforeEach(() => {
    localStorage.clear();
    useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS) as Settings, project: null });
    useSettingsDialog.setState({ pageId: DEFAULT_PAGE, newProjects: false });
  });

  it("reopens on the page the last session left", () => {
    openSettings();
    selectPage("editor.general");
    closeSettings();
    // A new session starts from the default page; the remembered one has to win.
    useSettingsDialog.setState({ pageId: DEFAULT_PAGE });
    openSettings();
    expect(useSettingsDialog.getState().pageId).toBe("editor.general");
  });

  it("remembers the page of a deep link that opens Settings directly", () => {
    openSettings("tools.sshConfigurations#add");
    expect(lastSettingsPage()).toBe("tools.sshConfigurations");
    expect(useSettingsDialog.getState().focus).toBe("add");
  });

  it("keeps Settings for New Projects out of the remembered page", () => {
    selectPage("keymap");
    openSettings("languages.java", { newProjects: true });
    selectPage("languages.python");
    expect(lastSettingsPage()).toBe("keymap");
    openSettings();
    expect(useSettingsDialog.getState().pageId).toBe("keymap");
  });

  it("falls back to the first page when nothing was recorded", () => {
    openSettings();
    expect(useSettingsDialog.getState().pageId).toBe(DEFAULT_PAGE);
  });

  it("keeps a page history with back / forward (IDEA ⇧⌘⌥← / →)", () => {
    openSettings();
    selectPage("editor.general");
    selectPage("editor.font");
    expect(useSettingsDialog.getState().history).toEqual({
      stack: [DEFAULT_PAGE, "editor.general", "editor.font"],
      index: 2,
    });

    expect(selectPreviousPage()).toBe(true);
    expect(useSettingsDialog.getState().pageId).toBe("editor.general");
    expect(selectPreviousPage()).toBe(true);
    expect(useSettingsDialog.getState().pageId).toBe(DEFAULT_PAGE);
    expect(selectPreviousPage()).toBe(false);
    expect(useSettingsDialog.getState().pageId).toBe(DEFAULT_PAGE);

    expect(selectNextPage()).toBe(true);
    expect(useSettingsDialog.getState().pageId).toBe("editor.general");
    // Visiting a new page truncates the forward entries, like a browser.
    selectPage("keymap");
    expect(useSettingsDialog.getState().history).toEqual({
      stack: [DEFAULT_PAGE, "editor.general", "keymap"],
      index: 2,
    });
    expect(selectNextPage()).toBe(false);
  });

  it("walks back and forward when selectPage revisits a neighbouring page", () => {
    openSettings("editor.general");
    selectPage("editor.font");
    // Back to the start page: it is the direct neighbour, so this walks instead of pushing.
    selectPage("editor.general");
    expect(useSettingsDialog.getState().history).toEqual({
      stack: ["editor.general", "editor.font"],
      index: 0,
    });
    // Forward again walks, too.
    selectPage("editor.font");
    expect(useSettingsDialog.getState().history).toEqual({
      stack: ["editor.general", "editor.font"],
      index: 1,
    });
    // A visit to a page that is not the neighbour pushes, truncating ahead.
    selectPage("keymap");
    expect(useSettingsDialog.getState().history).toEqual({
      stack: ["editor.general", "editor.font", "keymap"],
      index: 2,
    });
  });

  it("ignores a recorded value that is not a page id", () => {
    rememberSettingsPage("editor.general");
    localStorage.setItem("openidea.settings.lastPage.v1", "not a page!");
    expect(lastSettingsPage()).toBeNull();
    openSettings();
    expect(useSettingsDialog.getState().pageId).toBe(DEFAULT_PAGE);
  });
});

describe("deployment scope changes", () => {
  const a = { id: "a", name: "Global" };
  const b = { id: "b", name: "Project" };

  beforeEach(() => {
    useProject.setState({
      settings: { deployment: { servers: [b, a], project: { serverCount: 1, groups: [] } } } as Settings,
    });
    openSettings("build.deployment", { globalBase: validateSettings({ deployment: { servers: [a] } }) });
  });

  it("keeps inherited servers out of project edits and writes the destination before removing the source", async () => {
    const { base } = useSettingsDialog.getState();
    expect(base.deployment.servers.map((s) => s.id)).toEqual(["b"]);
    stage("build.deployment", "global", "deployment.servers", []);
    stage("build.deployment", "project", "deployment.servers", [b, a]);
    const { deps, set } = fakeBackend("deployment.servers");
    expect(await applySettings(deps)).toBe(false);
    expect(set.mock.calls).toEqual([["project", "deployment.servers", JSON.stringify([b, a])]]);
  });

  it.each([0, 1])("does not overwrite a server added to list %i while Settings was open", async (changed) => {
    stage("build.deployment", "global", "deployment.servers", []);
    stage("build.deployment", "project", "deployment.servers", [b, a]);
    const { deps, set } = fakeBackend();
    const { base, globalBase } = useSettingsDialog.getState();
    const fresh = structuredClone([globalBase.deployment, base.deployment]);
    fresh[changed]!.servers.push(...fresh[changed]!.servers);
    expect(await applySettings({ ...deps, deploymentLayers: async () => fresh })).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });

  it.each(["servers", "groups"])("refuses to add %s after the inherited default changed", async (key) => {
    const deployment = { servers: [a], defaultServer: "a" };
    useProject.setState({
      settings: { deployment: { ...deployment, project: { serverCount: 0, groups: [] } } } as Settings,
    });
    openSettings("build.deployment", { globalBase: validateSettings({ deployment }) });
    stage("build.deployment", "project", `deployment.${key}`, [b]);
    stage("build.deployment", "project", "deployment.defaultScope", "global");
    const { deps, set } = fakeBackend();
    const { base, globalBase } = useSettingsDialog.getState();
    const disk = {
      deploymentLayers: async () => [globalBase, base].map((s) => ({ ...s.deployment, defaultServer: "" })),
    };
    expect(await applySettings({ ...deps, ...disk })).toBe(false);
    expect(set).not.toHaveBeenCalled();
    expect(useSettingsDialog.getState().error).toContain("Reopen Settings");
  });

  it("ignores an automatic upload mode changed elsewhere, and re-reads the files when a target changed", async () => {
    stage("build.deployment", "project", "deployment.servers", [{ ...b, name: "Renamed" }]);
    const { base, globalBase } = useSettingsDialog.getState();
    const { deps, set } = fakeBackend();
    stage("editor.general", "project", "editor.tabSize", 6);
    const reload = vi.fn(async () => useProject.setState({ settings: { deployment: { servers: [] } } as Settings }));
    const disk = (patch: object) => async () => [globalBase.deployment, { ...base.deployment, ...patch }];
    expect(await applySettings({ ...deps, reload, deploymentLayers: disk({ defaultServer: "a" }) })).toBe(false);
    expect(set).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
    const dialog = useSettingsDialog.getState();
    expect(dialog.error).toContain("Reopen Settings");
    expect(stagedValue(dialog, "project", "editor.tabSize")).toBe(6);
    expect(await applySettings({ ...deps, deploymentLayers: disk({ autoUpload: "always" }) })).toBe(true);
  });

  it("keeps uploads off when a rename reveals a hidden global default", async () => {
    const global = { servers: [a], defaultServer: "a" };
    const deployment = {
      servers: [{ ...b, name: a.name }],
      defaultServer: "",
      defaultScope: "global",
      project: { serverCount: 1, groups: [], defaultServer: "a" },
    };
    useProject.setState({ settings: { deployment } as Settings });
    openSettings("build.deployment", { globalBase: validateSettings({ deployment: global }) });
    stage("build.deployment", "project", "deployment.servers", [b]);
    const { deps, set } = fakeBackend();
    expect(await applySettings(deps)).toBe(true);
    expect(set.mock.calls[0]).toEqual(["project", "deployment.defaultServer", '""']);
  });

  it("removes the last project list and pins the inherited target before the old default can return", async () => {
    stage("build.deployment", "global", "deployment.servers", [a, b]);
    stage("build.deployment", "project", "deployment.servers", []);
    const { deps, set } = fakeBackend();
    expect(await applySettings(deps)).toBe(true);
    expect(set).toHaveBeenCalledWith("project", "deployment.servers", "null");
    expect(set).toHaveBeenCalledWith("project", "deployment.defaultServer", '""');
  });

  it("keeps both servers on disk if the middle write of a swap fails", async () => {
    stage("build.deployment", "global", "deployment.servers", [b]);
    stage("build.deployment", "project", "deployment.servers", [a]);
    const { deps } = fakeBackend();
    const disk = { global: [a], project: [b] };
    deps.set = vi.fn(async (scope: string, _key: string, json: string) => {
      if (scope === "global") throw new Error("read-only");
      disk.project = JSON.parse(json);
      return useProject.getState().settings as Settings;
    });
    expect(await applySettings(deps)).toBe(false);
    expect(disk.project.map((s) => s.id)).toEqual(["a", "b"]);
    expect(disk.global).toEqual([a]);
    closeSettings();
  });
});
