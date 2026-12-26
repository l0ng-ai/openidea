/**
 * Tool installer backend: `tools_*` IPC in the desktop app; an in-memory
 * simulation in plain-browser development and tests (no network, ever).
 */
import { Channel } from "@tauri-apps/api/core";
import type { InstallEvent, RequestId, ToolCatalogEntry, ToolInfo, ToolUpdate } from "@/bindings";
import { call, commands, IpcError, isTauri } from "@/platform/ipc";
import { choosePath } from "@/platform/choosePath";

export interface LanguageChoice {
  id: string;
  name: string;
  /** For the language's file icon. */
  extensions?: string[];
  filenames?: string[];
}

export interface ToolsBackend {
  /** The status of every tool, or of `names` only, which waits for no other tool. */
  list(names?: string[]): Promise<ToolInfo[]>;
  /** Static language and tool list, without probing installed executables. */
  catalog(): Promise<ToolCatalogEntry[]>;
  install(name: string, request: RequestId, onEvent: (e: InstallEvent) => void): Promise<ToolInfo>;
  uninstall(name: string): Promise<ToolInfo>;
  /** Newer versions of the tools the IDE installed (release downloads and npm packages). */
  updates(request: RequestId): Promise<ToolUpdate[]>;
  /** Downloads the newer version of `name` without installing it; null when it is up to date. */
  downloadUpdate(name: string, request: RequestId, onEvent: (e: InstallEvent) => void): Promise<ToolUpdate | null>;
  /** Installs the updates downloaded ahead, once per start of the IDE; resolves with those installed. */
  installDownloadedUpdates(request: RequestId, onEvent: (e: InstallEvent) => void): Promise<ToolUpdate[]>;
  cancel(request: RequestId): void;
  /** Restarts the language servers named `name` in every open project (after an install). */
  restartServers(name: string): Promise<void>;
  /** File chooser for an executable; null when cancelled. */
  chooseExecutable(title: string, defaultPath?: string): Promise<string | null>;
  /** Languages a server defined in settings can serve. */
  languages(): Promise<LanguageChoice[]>;
}

export const tauriToolsBackend: ToolsBackend = {
  list: (names) => call(commands.toolsList(names ?? null)),
  catalog: () => call(commands.toolsCatalog()),
  install: (name, request, onEvent) => {
    const channel = new Channel<InstallEvent>();
    channel.onmessage = onEvent;
    return call(commands.toolsInstall(name, request, channel));
  },
  uninstall: (name) => call(commands.toolsUninstall(name)),
  updates: (request) => call(commands.toolsUpdates(request)),
  downloadUpdate: (name, request, onEvent) => {
    const channel = new Channel<InstallEvent>();
    channel.onmessage = onEvent;
    return call(commands.toolsDownloadUpdate(name, request, channel));
  },
  installDownloadedUpdates: (request, onEvent) => {
    const channel = new Channel<InstallEvent>();
    channel.onmessage = onEvent;
    return call(commands.toolsInstallDownloadedUpdates(request, channel));
  },
  cancel: (request) => void commands.cancelRequest(request).catch(() => {}),
  // Every open project: Settings belongs to one project window, but all of them run the tool.
  restartServers: async (name) => {
    await call(commands.lspRestartNamed(name));
  },
  chooseExecutable: (title, defaultPath) => choosePath({ directory: false, title, defaultPath }),
  languages: async () =>
    (await commands.languages())
      .map((l) => ({ id: l.id, name: l.name, extensions: l.extensions, filenames: l.filenames }))
      .sort((a, b) => a.name.localeCompare(b.name)),
};

function tool(partial: Partial<ToolInfo> & Pick<ToolInfo, "name" | "languages">): ToolInfo {
  return {
    displayName: partial.name,
    kind: "languageServer",
    command: partial.name,
    status: "missing",
    path: null,
    version: null,
    installMethod: "npm",
    canInstall: true,
    unavailableReason: null,
    canUninstall: false,
    installHint: null,
    homepage: null,
    customError: null,
    defaultArgs: [],
    defaultInitializationOptions: null,
    alternatives: [],
    companion: false,
    ...partial,
  };
}

export function sampleTools(): ToolInfo[] {
  return [
    tool({
      name: "rust-analyzer",
      languages: ["Rust"],
      installMethod: "rustup",
      status: "installed",
      version: "1.85.0",
      path: "~/.cargo/bin/rust-analyzer",
      canUninstall: true,
    }),
    tool({ name: "vtsls", displayName: "vtsls (TypeScript)", languages: ["TypeScript", "JavaScript"] }),
    tool({
      name: "typescript-language-server",
      languages: ["TypeScript", "JavaScript"],
      status: "onPath",
      version: "4.3.3",
      path: "/opt/homebrew/bin/typescript-language-server",
    }),
    ...["basedpyright", "pyright", "ty", "pyrefly"].map((name) =>
      tool({
        name,
        displayName:
          name === "pyright"
            ? "Pyright"
            : name === "ty"
              ? "ty (Python)"
              : name === "pyrefly"
                ? "Pyrefly (Python)"
                : name,
        languages: ["Python"],
        installMethod: "uv (virtualenv)",
        alternatives: ["basedpyright", "pyright", "ty", "pyrefly"],
      }),
    ),
    tool({ name: "gopls", languages: ["Go"], installMethod: "go install" }),
    tool({
      name: "delve",
      displayName: "Delve (Go debugger)",
      kind: "debugger",
      command: "dlv",
      languages: ["Go"],
      installMethod: "go install",
    }),
    tool({
      name: "codelldb",
      displayName: "CodeLLDB",
      kind: "debugger",
      languages: ["Rust", "C", "C++"],
      installMethod: "GitHub release",
    }),
    tool({
      name: "kotlin-lsp",
      displayName: "Kotlin LSP (JetBrains)",
      languages: ["Kotlin"],
      installMethod: "GitHub release",
    }),
    tool({
      name: "zls",
      displayName: "ZLS (Zig)",
      languages: ["Zig"],
      installMethod: "GitHub release",
      canInstall: false,
      unavailableReason: "curl is required to download tools",
    }),
    tool({
      name: "solargraph",
      languages: ["Ruby"],
      installMethod: null,
      canInstall: false,
      installHint: "gem install solargraph",
    }),
  ];
}

/** Deterministic in-memory installer: emits a few lines + progress, then flips the status. */
export class MemoryToolsBackend implements ToolsBackend {
  tools: ToolInfo[];
  restarted: string[] = [];
  /** Delay between simulated steps (ms). */
  stepMs: number;
  failNext: string | null = null;
  /** What `updates` reports, for the tools that are installed. */
  available: ToolUpdate[] = [];
  /** The updates `downloadUpdate` downloaded, until installed. */
  downloaded: ToolUpdate[] = [];
  /** Whether `installDownloadedUpdates` ran in this "start". */
  downloadedInstalled = false;
  private cancelled = new Set<RequestId>();

  constructor(tools: ToolInfo[] = sampleTools(), stepMs = 120) {
    this.tools = tools;
    this.stepMs = stepMs;
  }

  async list(names?: string[]) {
    return this.tools.filter((t) => !names || names.includes(t.name)).map((t) => ({ ...t }));
  }

  async catalog(): Promise<ToolCatalogEntry[]> {
    return this.tools.map((t) => ({
      name: t.name,
      displayName: t.displayName,
      kind: t.kind,
      command: t.command,
      languages: [...t.languages],
      alternatives: [...t.alternatives],
      companion: t.companion,
    }));
  }

  async updates() {
    return this.available.filter((u) => this.tools.some((t) => t.name === u.name && t.status === "installed"));
  }

  async downloadUpdate(name: string, request: RequestId, onEvent: (e: InstallEvent) => void) {
    const update = (await this.updates()).find((u) => u.name === name);
    if (!update) return null;
    await this.wait();
    if (this.cancelled.delete(request)) throw new IpcError({ kind: "cancelled", message: "cancelled" });
    if (this.failNext === name) {
      this.failNext = null;
      throw new IpcError({ kind: "io", message: `download of ${name} failed` });
    }
    onEvent({ type: "line", text: `${name} ${update.latest} downloaded` });
    this.downloaded = [...this.downloaded.filter((u) => u.name !== name), update];
    return update;
  }

  async installDownloadedUpdates(request: RequestId, onEvent: (e: InstallEvent) => void) {
    if (this.downloadedInstalled) return [];
    this.downloadedInstalled = true;
    const installed = this.downloaded;
    for (const u of installed) {
      // oxlint-disable-next-line no-await-in-loop -- installs run one after another, like the backend's
      await this.wait();
      if (this.cancelled.delete(request)) throw new IpcError({ kind: "cancelled", message: "cancelled" });
      onEvent({ type: "line", text: `${u.name} ${u.latest} installed` });
      this.tools = this.tools.map((t) => (t.name === u.name ? { ...t, version: u.latest } : t));
    }
    this.available = this.available.filter((a) => !installed.some((u) => u.name === a.name));
    this.downloaded = [];
    return installed;
  }

  private replace(next: ToolInfo) {
    this.tools = this.tools.map((t) => (t.name === next.name ? next : t));
    return { ...next };
  }

  private wait() {
    return new Promise<void>((r) => setTimeout(r, this.stepMs));
  }

  async install(name: string, request: RequestId, onEvent: (e: InstallEvent) => void) {
    const t = this.tools.find((x) => x.name === name);
    if (!t) throw new IpcError({ kind: "notFound", message: `unknown tool \`${name}\`` });
    if (!t.canInstall)
      throw new IpcError({
        kind: "unavailable",
        message: t.unavailableReason ?? `${name} cannot be installed automatically`,
      });
    onEvent({ type: "line", text: `Installing ${t.displayName} via ${t.installMethod}…` });
    for (const fraction of [0.25, 0.5, 0.75, 1]) {
      // oxlint-disable-next-line no-await-in-loop -- progress steps and the cancellation check between them are ordered
      await this.wait();
      if (this.cancelled.delete(request)) throw new IpcError({ kind: "cancelled", message: "cancelled" });
      onEvent({ type: "progress", fraction, message: `Downloaded ${(fraction * 8).toFixed(1)} of 8.0 MB` });
    }
    if (this.failNext === name) {
      this.failNext = null;
      throw new IpcError({ kind: "io", message: `installer for ${name} failed` });
    }
    onEvent({ type: "line", text: `${t.displayName} 1.0.0 installed` });
    return this.replace({
      ...t,
      status: "installed",
      version: "1.0.0",
      path: `~/tools/${name}/bin/${t.command}`,
      canUninstall: true,
    });
  }

  async uninstall(name: string) {
    const t = this.tools.find((x) => x.name === name);
    if (!t) throw new IpcError({ kind: "notFound", message: `unknown tool \`${name}\`` });
    return this.replace({ ...t, status: "missing", version: null, path: null, canUninstall: false });
  }

  cancel(request: RequestId) {
    this.cancelled.add(request);
  }

  async restartServers(name: string) {
    this.restarted.push(name);
  }

  /** What `chooseExecutable` answers. */
  chosen: string | null = null;

  async chooseExecutable() {
    return this.chosen;
  }

  async languages() {
    return [
      { id: "go", name: "Go" },
      { id: "python", name: "Python" },
      { id: "rust", name: "Rust" },
      { id: "typescript", name: "TypeScript" },
    ];
  }
}

let backend: ToolsBackend | null = null;

export function toolsBackend(): ToolsBackend {
  backend ??= isTauri() ? tauriToolsBackend : new MemoryToolsBackend();
  return backend;
}

/** Test hook. */
export function setToolsBackend(b: ToolsBackend | null) {
  backend = b;
}
