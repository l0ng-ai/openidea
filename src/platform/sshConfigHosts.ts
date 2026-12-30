/**
 * Reads hosts from the user's `~/.ssh/config` (and its `Include` files) for
 * Tools › SSH Configurations import and the remote development dialog. Read-only:
 * nothing is written back to the OpenSSH files.
 */
import { call, callDesktop, commands } from "@/platform/ipc";
import { isRemoteWindow } from "@/platform/remote";
import { DEFAULT_SSH_CONFIG, newRemoteId, type SshConfigValid } from "@/platform/remoteSettings";

export interface SshConfigHost {
  alias: string;
  hostname: string;
  user: string;
  port: number | null;
  identityFile: string;
  proxyJump: string;
}

export interface SshConfigIo {
  home: string;
  readText(path: string): Promise<string | null>;
  readDir(path: string): Promise<string[]>;
}

interface HostBlock {
  aliases: string[];
  hostname?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  const quoted = /^"([\s\S]*)"$/.exec(trimmed) ?? /^'([\s\S]*)'$/.exec(trimmed);
  return quoted ? quoted[1]! : trimmed;
}

/** Splits an OpenSSH directive value into arguments, honouring quotes and backslashes. */
export function splitSshConfigArgs(value: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: string | null = null;
  let escaped = false;
  for (const ch of value.trim()) {
    if (escaped) {
      current += ch;
      escaped = false;
    } else if (ch === "\\" && quote !== '"') {
      escaped = true;
      current += ch;
    } else if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        args.push(stripQuotes(current));
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) args.push(stripQuotes(current));
  return args;
}

function globPattern(pattern: string): RegExp {
  let out = "^";
  for (const ch of pattern) {
    if (ch === "*") out += ".*";
    else if (ch === "?") out += ".";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${out}$`);
}

function expandHome(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith("~\\")) return `${home.replace(/[\\/]+$/, "")}/${path.slice(2)}`;
  return path;
}

async function includeFiles(pattern: string, baseDir: string, io: SshConfigIo): Promise<string[]> {
  const expanded = expandHome(pattern, io.home);
  const full = expanded.startsWith("/") || /^[A-Za-z]:[\\/]/.test(expanded) ? expanded : `${baseDir}/${expanded}`;
  const normalized = full.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  const dir = slash <= 0 ? normalized.slice(0, slash + 1) || "/" : normalized.slice(0, slash);
  const name = normalized.slice(slash + 1);
  if (!/[*?]/.test(name)) return [full];
  const matcher = globPattern(name);
  return (await io.readDir(dir))
    .map((path) => path.replace(/\\/g, "/"))
    .filter((path) => matcher.test(path.slice(path.lastIndexOf("/") + 1)))
    .sort();
}

interface ParseState {
  current: HostBlock | null;
  hosts: Map<string, SshConfigHost>;
}

function updateHost(block: HostBlock, key: string, value: string): void {
  switch (key.toLowerCase()) {
    case "hostname": {
      if (block.hostname === undefined) block.hostname = stripQuotes(value);
      break;
    }
    case "user": {
      if (block.user === undefined) block.user = stripQuotes(value);
      break;
    }
    case "port": {
      if (block.port === undefined) {
        const port = Number.parseInt(stripQuotes(value), 10);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) block.port = port;
      }
      break;
    }
    case "identityfile": {
      if (block.identityFile === undefined) {
        const file = stripQuotes(value);
        if (file && !/^none$/i.test(file)) block.identityFile = file;
      }
      break;
    }
    case "proxyjump": {
      if (block.proxyJump === undefined) {
        const jump = stripQuotes(value);
        if (jump && !/^none$/i.test(jump)) block.proxyJump = jump;
      }
      break;
    }
  }
}

function flushHost(state: ParseState, block: HostBlock): void {
  for (const alias of block.aliases) {
    if (!alias || /[*?!]/.test(alias)) continue;
    const existing = state.hosts.get(alias);
    const hostname = (block.hostname ?? alias).replaceAll("%h", alias);
    const next: SshConfigHost = {
      alias,
      hostname,
      user: block.user ?? "",
      port: block.port ?? null,
      identityFile: block.identityFile ?? "",
      proxyJump: block.proxyJump ?? "",
    };
    if (!existing) state.hosts.set(alias, next);
    else
      state.hosts.set(alias, {
        alias,
        hostname: existing.hostname || next.hostname,
        user: existing.user || next.user,
        port: existing.port ?? next.port,
        identityFile: existing.identityFile || next.identityFile,
        proxyJump: existing.proxyJump || next.proxyJump,
      });
  }
}

function splitDirective(line: string): [string, string] | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const match = /^([^\s=]+)(?:\s*=\s*|\s+)(.*)$/.exec(trimmed);
  if (match) return [match[1]!, match[2]!];
  return /^([^\s=]+)\s*$/.test(trimmed) ? [trimmed, ""] : null;
}

async function parseFile(
  path: string,
  depth: number,
  io: SshConfigIo,
  state: ParseState,
  seen: Set<string>,
): Promise<void> {
  if (depth >= 8 || seen.has(path)) return;
  seen.add(path);
  const text = await io.readText(path);
  if (text === null) return;
  const normalized = path.replace(/\\/g, "/");
  const baseDir = normalized.slice(0, normalized.lastIndexOf("/")) || ".";
  for (const line of text.split(/\r?\n/)) {
    const directive = splitDirective(line);
    if (!directive) continue;
    const { 0: key, 1: value } = directive;
    const lower = key.toLowerCase();
    if (lower === "host") {
      if (state.current) flushHost(state, state.current);
      state.current = { aliases: splitSshConfigArgs(value), hostname: undefined, user: undefined };
    } else if (lower === "match") {
      if (state.current) flushHost(state, state.current);
      state.current = null;
    } else if (lower === "include") {
      for (const pattern of splitSshConfigArgs(value)) {
        // oxlint-disable-next-line no-await-in-loop -- include globs expand in order
        const files = await includeFiles(pattern, baseDir, io);
        for (const file of files) {
          // Included files are read in place, in OpenSSH order.
          // oxlint-disable-next-line no-await-in-loop -- the first value of a setting wins
          await parseFile(file, depth + 1, io, state, seen);
        }
      }
    } else if (state.current) {
      updateHost(state.current, key, value);
    }
  }
}

/** Parses `~/.ssh/config` and files it includes into the importable host list. */
export async function loadSshConfigHosts(io?: SshConfigIo): Promise<SshConfigHost[]> {
  const source = io ?? (await defaultSshConfigIo());
  const root = `${source.home.replace(/[\\/]+$/, "")}/.ssh/config`;
  const state: ParseState = { current: null, hosts: new Map() };
  await parseFile(root, 0, source, state, new Set());
  if (state.current) flushHost(state, state.current);
  return [...state.hosts.values()].sort((left, right) => left.alias.localeCompare(right.alias));
}

function isMissingFile(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such file|os error 2|system cannot find|cannot find the file|找不到/i.test(message);
}

async function defaultSshConfigIo(): Promise<SshConfigIo> {
  const { homeDir } = await import("@tauri-apps/api/path");
  const home = (await homeDir()).replace(/[\\/]+$/, "");
  const textCommand = isRemoteWindow() ? null : commands.fsReadText;
  const dirCommand = isRemoteWindow() ? null : commands.fsReadDir;
  return {
    home,
    async readText(path: string): Promise<string | null> {
      try {
        if (textCommand) return await call(textCommand(path));
        return (await callDesktop("fs_read_text", { path })) as string;
      } catch (error) {
        if (isMissingFile(error)) return null;
        throw error;
      }
    },
    async readDir(path: string): Promise<string[]> {
      try {
        const entries = dirCommand
          ? await call(dirCommand(path))
          : ((await callDesktop("fs_read_dir", { path })) as { path: string }[]);
        return entries.map((entry) => entry.path);
      } catch (error) {
        if (isMissingFile(error)) return [];
        throw error;
      }
    },
  };
}

/** The SSH configuration an imported host starts from: the alias via OpenSSH, so ProxyJump,
 *  Match blocks and edits to `~/.ssh/config` keep working; the resolved fields are only detail text. */
export function sshConfigFromHost(host: SshConfigHost): SshConfigValid {
  return {
    ...DEFAULT_SSH_CONFIG,
    id: newRemoteId("ssh"),
    name: host.alias,
    host: host.alias,
    auth: "openSsh",
  };
}

/** An existing configuration with the same alias (as its name or host), if any. */
export function existingSshConfig(configs: readonly SshConfigValid[], alias: string): SshConfigValid | undefined {
  const lower = alias.toLowerCase();
  return configs.find(
    (config) => config.name.trim().toLowerCase() === lower || config.host.trim().toLowerCase() === lower,
  );
}

/** Updates an existing configuration to the imported alias, keeping its id, name and connection options. */
export function updatedSshConfig(existing: SshConfigValid, host: SshConfigHost): SshConfigValid {
  return {
    ...existing,
    host: host.alias,
    auth: "openSsh",
    user: "",
    port: null,
    keyFile: "",
  };
}

/** One line summary of a host for import lists and pickers. */
export function sshConfigHostDetail(host: SshConfigHost): string {
  const address =
    host.hostname && host.hostname !== host.alias
      ? `${host.hostname}${host.port ? `:${host.port}` : ""}`
      : host.port
        ? `:${host.port}`
        : "";
  const login = host.user ? `${host.user}@${address || host.alias}` : address || host.alias;
  const parts = [login];
  if (host.identityFile) parts.push(host.identityFile);
  if (host.proxyJump) parts.push(`via ${host.proxyJump}`);
  return parts.join(" · ");
}
