/**
 * SSH configurations, deployment servers and run targets as features consume
 * them (mirrors `ide-core::remote_settings` defaults). Normalisation never throws.
 */
export type SshAuthValid = "password" | "keyPair" | "openSsh";
export type AutoUploadValid = "never" | "onExplicitSave" | "always";

export type SshProxyKindValid = "none" | "http" | "socks";

/** The proxy an SSH connection goes through; its password is saved under {@link sshProxySecretKey}. */
export interface SshProxyValid {
  kind: SshProxyKindValid;
  host: string;
  port: number | null;
  /** Empty: no authentication. */
  login: string;
}

/** Where the password of an SSH configuration's proxy is saved. */
export const sshProxySecretKey = (configId: string) => `ssh-proxy:${configId}`;

export interface SshConfigValid {
  id: string;
  name: string;
  host: string;
  port: number | null;
  user: string;
  auth: SshAuthValid;
  keyFile: string;
  saveSecret: boolean;
  /** Folder a new SSH session starts in; empty: the home directory. */
  startDirectory: string;
  proxy: SshProxyValid;
}

export interface DeploymentMappingValid {
  local: string;
  deployment: string;
  web: string;
}

/** Host and login of an FTP / FTPS server; its password is saved under the server's id. */
export interface FtpConnectionValid {
  host: string;
  port: number | null;
  /** Empty: anonymous login. */
  user: string;
  passive: boolean;
}

export interface DeploymentServerValid {
  kind: "sftp" | "ftp" | "ftps" | "local";
  id: string;
  name: string;
  sshConfig: string;
  ftp: FtpConnectionValid;
  rootPath: string;
  webUrl: string;
  mappings: DeploymentMappingValid[];
  excludedPaths: string[];
}

/** Servers that Upload to… on the group uploads to, one after another. */
export interface DeploymentGroupValid {
  id: string;
  name: string;
  /** Server ids, in upload order. */
  servers: string[];
}

export interface DeploymentSettingsValid {
  servers: DeploymentServerValid[];
  groups: DeploymentGroupValid[];
  defaultServer: string;
  defaultScope?: "project" | "global" | null;
  autoUpload: AutoUploadValid;
  overwriteUpToDate: boolean;
  warnOnOverwrite: boolean;
  deleteRemote: boolean;
  preserveTimestamps: boolean;
  exclude: string[];
}

export type RunTargetKindValid = "ssh" | "docker" | "compose" | "wsl";

export interface RunTargetValid {
  kind: RunTargetKindValid;
  id: string;
  name: string;
  sshConfig: string;
  projectRoot: string;
  syncBeforeRun: boolean;
  python: string;
  node: string;
  java: string;
  php: string;
  /** Services tool window Docker connection id; empty = the CLI's daemon. */
  dockerConnection: string;
  image: string;
  composeFiles: string[];
  service: string;
  containerRoot: string;
  ports: string[];
  runOptions: string;
  imageUser: boolean;
  /** WSL distribution, as `wsl.exe -l -q` lists it. */
  distro: string;
}

export interface RemoteSettings {
  ssh: { configs: SshConfigValid[] };
  deployment: DeploymentSettingsValid;
  runTargets: RunTargetValid[];
}

export const DEFAULT_SSH_CONFIG: SshConfigValid = {
  id: "",
  name: "",
  host: "",
  port: null,
  user: "",
  auth: "openSsh",
  keyFile: "",
  saveSecret: false,
  startDirectory: "",
  proxy: { kind: "none", host: "", port: null, login: "" },
};

export const DEFAULT_DEPLOYMENT_SERVER: DeploymentServerValid = {
  kind: "sftp",
  id: "",
  name: "",
  sshConfig: "",
  ftp: { host: "", port: null, user: "", passive: true },
  rootPath: "",
  webUrl: "",
  mappings: [{ local: "", deployment: "", web: "" }],
  excludedPaths: [],
};

export const DEFAULT_DEPLOYMENT: DeploymentSettingsValid = {
  servers: [],
  groups: [],
  defaultServer: "",
  autoUpload: "never",
  overwriteUpToDate: false,
  warnOnOverwrite: false,
  deleteRemote: false,
  preserveTimestamps: true,
  exclude: [".git", ".svn", ".hg", ".idea", ".openidea", ".DS_Store", "*.pyc", "__pycache__"],
};

export const DEFAULT_RUN_TARGET: RunTargetValid = {
  kind: "ssh",
  id: "",
  name: "",
  sshConfig: "",
  projectRoot: "",
  syncBeforeRun: true,
  python: "",
  node: "",
  java: "",
  php: "",
  dockerConnection: "",
  image: "",
  composeFiles: [],
  service: "",
  containerRoot: "",
  ports: [],
  runOptions: "",
  imageUser: false,
  distro: "",
};

export const DEFAULT_REMOTE: RemoteSettings = {
  ssh: { configs: [] },
  deployment: DEFAULT_DEPLOYMENT,
  runTargets: [],
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const text = (v: unknown, d: string) => (typeof v === "string" ? v : d);
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
const strings = (v: unknown, d: string[]) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : d;
const oneOf = <T extends string>(v: unknown, values: readonly T[], d: T): T => (values.includes(v as T) ? (v as T) : d);
const port = (v: unknown): number | null =>
  typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 65535 ? v : null;

/** Items with a unique, non-empty id (duplicates get `_` appended, missing ones `<prefix><n>`). */
function withIds<T extends { id: string }>(raw: unknown, prefix: string, item: (o: Obj) => T | null): T[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: T[] = [];
  raw.forEach((x, i) => {
    const v = item(obj(x));
    if (!v) return;
    let id = v.id.trim() || `${prefix}${i + 1}`;
    while (seen.has(id)) id += "_";
    seen.add(id);
    out.push({ ...v, id });
  });
  return out;
}

function validateSshProxy(raw: unknown): SshProxyValid {
  const o = obj(raw);
  return {
    kind: oneOf(o.kind, ["none", "http", "socks"] as const, "none"),
    host: text(o.host, ""),
    port: port(o.port),
    login: text(o.login, ""),
  };
}

export function validateSshConfigs(raw: unknown): SshConfigValid[] {
  const d = DEFAULT_SSH_CONFIG;
  return withIds(raw, "ssh", (o) => ({
    id: text(o.id, ""),
    name: text(o.name, ""),
    host: text(o.host, ""),
    port: port(o.port),
    user: text(o.user, ""),
    auth: oneOf(o.auth, ["password", "keyPair", "openSsh"] as const, d.auth),
    keyFile: text(o.keyFile, ""),
    saveSecret: bool(o.saveSecret, d.saveSecret),
    startDirectory: text(o.startDirectory, ""),
    proxy: validateSshProxy(o.proxy),
  }));
}

function validateMappings(raw: unknown): DeploymentMappingValid[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((m) => {
    const o = obj(m);
    return { local: text(o.local, ""), deployment: text(o.deployment, ""), web: text(o.web, "") };
  });
}

function validateFtp(raw: unknown): FtpConnectionValid {
  const o = obj(raw);
  return { host: text(o.host, ""), port: port(o.port), user: text(o.user, ""), passive: bool(o.passive, true) };
}

export function validateDeployment(raw: unknown): DeploymentSettingsValid {
  const o = obj(raw);
  const d = DEFAULT_DEPLOYMENT;
  const servers = withIds(o.servers, "server", (s) => ({
    kind: oneOf(s.kind, ["sftp", "ftp", "ftps", "local"] as const, "sftp"),
    id: text(s.id, ""),
    name: text(s.name, ""),
    sshConfig: text(s.sshConfig, ""),
    ftp: validateFtp(s.ftp),
    rootPath: text(s.rootPath, ""),
    webUrl: text(s.webUrl, ""),
    mappings: validateMappings(s.mappings),
    excludedPaths: strings(s.excludedPaths, []),
  }));
  const groups = withIds(o.groups, "group", (g) => ({
    id: text(g.id, ""),
    name: text(g.name, ""),
    servers: strings(g.servers, []),
  }));
  return {
    servers,
    groups,
    defaultServer: text(o.defaultServer, d.defaultServer),
    ...(o.defaultScope === "global" || o.defaultScope === "project" ? { defaultScope: o.defaultScope } : {}),
    autoUpload: oneOf(o.autoUpload, ["never", "onExplicitSave", "always"] as const, d.autoUpload),
    overwriteUpToDate: bool(o.overwriteUpToDate, d.overwriteUpToDate),
    warnOnOverwrite: bool(o.warnOnOverwrite, d.warnOnOverwrite),
    deleteRemote: bool(o.deleteRemote, d.deleteRemote),
    preserveTimestamps: bool(o.preserveTimestamps, d.preserveTimestamps),
    exclude: strings(o.exclude, d.exclude),
  };
}

export function validateRunTargets(raw: unknown): RunTargetValid[] {
  const d = DEFAULT_RUN_TARGET;
  return withIds(raw, "target", (o) => ({
    kind: oneOf(o.kind, ["ssh", "docker", "compose", "wsl"] as const, d.kind),
    id: text(o.id, ""),
    name: text(o.name, ""),
    sshConfig: text(o.sshConfig, ""),
    projectRoot: text(o.projectRoot, ""),
    syncBeforeRun: bool(o.syncBeforeRun, d.syncBeforeRun),
    python: text(o.python, ""),
    node: text(o.node, ""),
    java: text(o.java, ""),
    php: text(o.php, ""),
    dockerConnection: text(o.dockerConnection, ""),
    image: text(o.image, ""),
    composeFiles: strings(o.composeFiles, []),
    service: text(o.service, ""),
    containerRoot: text(o.containerRoot, ""),
    ports: strings(o.ports, []),
    runOptions: text(o.runOptions, ""),
    imageUser: bool(o.imageUser, d.imageUser),
    distro: text(o.distro, ""),
  }));
}

export function validateRemote(root: unknown): RemoteSettings {
  const o = obj(root);
  return {
    ssh: { configs: validateSshConfigs(obj(o.ssh).configs) },
    deployment: validateDeployment(o.deployment),
    runTargets: validateRunTargets(o.runTargets),
  };
}

/** `user@host:port` with what is known (the name when the host is empty). */
export function sshLabel(c: Pick<SshConfigValid, "name" | "host" | "port" | "user">): string {
  const host = c.host.trim();
  if (!host) return c.name;
  return `${c.user.trim() ? `${c.user.trim()}@` : ""}${host}${c.port ? `:${c.port}` : ""}`;
}

let seq = 0;
/** A fresh id for a new SSH configuration, server or target. */
export const newRemoteId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${++seq}`;

/** Whether `target` runs configurations in a container (Docker, Compose) rather than over SSH. */
export const inContainer = (target: { kind: string }) => target.kind === "docker" || target.kind === "compose";

export type DeploymentConnection =
  | { kind: "local" }
  | { kind: "sftp"; ssh: string }
  | { kind: "ftp"; server: string; secure: boolean; ftp: FtpConnectionValid };

/** Backend connection descriptor for deployment and folder browsing. */
export function deploymentConnection(server: DeploymentServerValid): DeploymentConnection {
  switch (server.kind) {
    case "local":
      return { kind: "local" };
    case "sftp":
      return { kind: "sftp", ssh: server.sshConfig };
    case "ftp":
    case "ftps":
      return { kind: "ftp", server: server.id, secure: server.kind === "ftps", ftp: server.ftp };
  }
}

/**
 * Key of the password a connection may ask for (`sshSetSecret`): the SSH
 * configuration's id, `ftp:<server id>` for FTP, or empty when there is none.
 */
export function connectionSecretKey(connection: { kind: string; ssh?: string; server?: string }): string {
  if (connection.kind === "sftp") return connection.ssh ?? "";
  if (connection.kind === "ftp") return `ftp:${connection.server ?? ""}`;
  return "";
}

export const deploymentSecretKey = (server: DeploymentServerValid) => connectionSecretKey(deploymentConnection(server));

/** Whether `server` has what it needs to connect (an SSH configuration, an FTP host). */
export function deploymentConnectable(server: DeploymentServerValid): boolean {
  if (server.kind === "sftp") return !!server.sshConfig;
  if (server.kind === "ftp" || server.kind === "ftps") return !!server.ftp.host.trim();
  return true;
}
