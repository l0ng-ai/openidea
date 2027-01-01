/**
 * Docker run configuration types (Add New Configuration › Docker), as in IDEA:
 * Dockerfile (build the image, then run a container from it), Docker Image (run
 * a container from an image) and Docker Compose (`up` the selected services).
 * They launch docker command lines in the Run tool window against the Docker
 * connection chosen from the Services tool window's connections. Stop stops the
 * attached container or takes the Compose project down. Detached containers keep running.
 *
 * Dockerfile and Docker Image runs build (or pull) and then start the container detached
 * by default, as IDEA does: the build is its own step, the container lives in the Docker
 * daemon rather than in the Run window, and once the command line returns the container is
 * opened in the Services tool window with its log. Closing the Run window or the IDE
 * therefore leaves the container running — it is stopped from the Services tool window (or
 * by unchecking the option, which runs `docker stop` on Stop).
 */
import { parseArgs } from "@/platform/commandLine";
import { executeAction } from "@/platform/actions";
import { call, commands, type RunConfig } from "@/platform/ipc";
import { registerRunConfigType, showServiceView, type RunConfigTypeContribution } from "@/workbench/contributions";
import { hostOs } from "@/platform/remote";
import { runTargets } from "@/platform/pluginRunTargets";
import { imageTag, targetTitle, type DockerTarget } from "./compose";
import { connectionState, connections, endpointOf, loadSettings, refresh, useServices } from "./store";
import { isDevContainer, connectionKey, treeKey } from "./model";
import { useServicesTree, SERVICES_TREE_VIEW } from "./tree";
import { showDetail } from "./ops";
import { openContainerLogInEditor } from "./logEditor";
import { tx } from "@/platform/i18n";

export const DOCKERFILE = "docker-dockerfile";
export const DOCKER_IMAGE = "docker-image";
export const DOCKER_COMPOSE = "docker-compose";

const GROUP = "Docker";
const on = (v: string | undefined) => v === "true";
const isWindows = () => hostOs() === "windows";

const applyEnvironment = async (config: RunConfig) => {
  await executeAction("docker.applyRunConfig", config);
};

/** One word for the platform shell the run executes the line with (`/bin/sh -c` or `cmd /D /S /C`). */
export function shellQuote(word: string, windows = isWindows()): string {
  if (word && (windows ? /^[\w@+=:,./-]+$/ : /^[\w@%+=:,./-]+$/).test(word)) return word;
  if (!windows) return `'${word.replace(/'/g, "'\\''")}'`;
  if (!word) return '""';
  // Quote runs of normal characters, doubling trailing backslashes before `"` so CommandLineToArgvW
  // / Go's readNextArg doesn't escape the closing quote, and emit `"` / `%` outside quotes as
  // `\^"` / `^%` so cmd.exe neither toggles quote mode nor expands `%VAR%`.
  const parts: string[] = [];
  let chunk = "";
  const flush = () => {
    if (!chunk) return;
    let slashes = 0;
    while (slashes < chunk.length && chunk[chunk.length - 1 - slashes] === "\\") slashes++;
    parts.push(`"${chunk}${"\\".repeat(slashes)}"`);
    chunk = "";
  };
  for (const ch of word) {
    if (ch === '"') {
      flush();
      parts.push('\\^"');
    } else if (ch === "%") {
      flush();
      parts.push("^%");
    } else {
      chunk += ch;
    }
  }
  flush();
  return parts.join("");
}

const line = (words: readonly string[], windows?: boolean) => words.map((w) => shellQuote(w, windows)).join(" ");

/** `a, b c` / `a; b` lists. */
const list = (text: string | undefined, separators = /[\s,;]+/) =>
  (text ?? "")
    .split(separators)
    .map((s) => s.trim())
    .filter(Boolean);

/** Container options shared by Dockerfile and Docker Image: name, ports, volumes, environment, extra options. */
function containerArgs(p: Readonly<Record<string, string>>): string[] {
  const args: string[] = [];
  for (const port of list(p.ports)) args.push("-p", port);
  for (const volume of list(p.volumes, /[;\n]+/)) args.push("-v", volume);
  for (const env of list(p.containerEnv, /[;\n]+/)) args.push("-e", env);
  args.push(...parseArgs(p.runOptions ?? ""));
  return args;
}

/** The container name: the given one, else one derived from the image (`my-app:latest` → `my-app`). */
export function containerName(p: Readonly<Record<string, string>>, image: string): string {
  const given = p.containerName?.trim();
  if (given) return given;
  const base =
    image
      .replace(/@.*$/, "")
      .replace(/:[^/:]*$/, "")
      .split("/")
      .pop() ?? "";
  return base.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^[-_.]+/, "") || "container";
}

/**
 * Redeploys a container of the same name. A detached one outlives the command line: its log
 * goes to the Services tool window (`revealContainer`), not to the Run console. With
 * `keepExisting` (Create Container…) nothing is removed: Docker refuses a name in use.
 */
function runContainer(cli: string, name: string, image: string, p: Readonly<Record<string, string>>): string {
  const windows = isWindows();
  const remove = `${line([cli, "rm", "-f", name], windows)} ${windows ? ">nul 2>&1 &" : ">/dev/null 2>&1;"}`;
  const run = [
    cli,
    "run",
    ...(on(p.detach) ? ["-d"] : []),
    "--name",
    name,
    ...(on(p.pull) ? ["--pull", "always"] : []),
    ...containerArgs(p),
    image,
    ...parseArgs(p.command ?? ""),
  ];
  return on(p.keepExisting) ? line(run, windows) : `(${remove} ${line(run, windows)})`;
}

/** The servers the form offers: the saved connections, else the default daemon ("Docker"). */
const servers = () => {
  const conns = connections();
  return conns.length ? conns : [{ id: "default", name: "Docker" }];
};

const connectionField = {
  key: "connection",
  label: "Server",
  required: true,
  control: "select" as const,
  // Read when the form renders: the Services tool window's Docker connections.
  get options() {
    if (!useServices.getState().settings) void loadSettings();
    return servers().map((c) => ({ value: c.id, label: c.name }));
  },
};

const detachField = { key: "detach", label: "Run in the background (-d)", control: "checkbox" } as const;

const containerFields: RunConfigTypeContribution["fields"] = [
  { key: "containerName", label: "Container name", mono: true, placeholder: "Derived from the image" },
  detachField,
  { key: "ports", label: "Bind ports", mono: true, placeholder: "8080:80, 5005:5005" },
  { key: "volumes", label: "Bind mounts", mono: true, placeholder: "./data:/data; cache:/root/.cache" },
  { key: "containerEnv", label: "Container environment", mono: true, placeholder: "KEY=value; OTHER=value" },
  { key: "runOptions", label: "Run options", mono: true, placeholder: "e.g. --rm --network host" },
];

/** Whether the run starts on another host, over SSH. */
const runsOverSsh = (config: RunConfig) =>
  !!config.target && runTargets().some((t) => t.id === config.target && t.kind === "ssh");

/**
 * Whether an SSH run uses the Docker of its host: a socket and a CLI context exist only on the
 * machine they were set up on. A TCP or SSH server is reachable from the host as well.
 */
const usesTargetDocker = (config: RunConfig) =>
  runsOverSsh(config) && !["tcp", "ssh"].includes(endpointOf(config.params?.connection || "default").kind);

/** The connection's environment (daemon selection, docker on `PATH`) for the launched command line. */
async function withConnection(config: RunConfig): Promise<RunConfig> {
  await loadSettings();
  if (config.params && "serverName" in config.params && !servers().some((c) => c.id === config.params?.connection)) {
    throw new Error(tx`Select a Docker server for '${config.name}' before running it`);
  }
  if (usesTargetDocker(config)) return config;
  const { OPENIDEA_DOCKER: cli, ...env } = await call(
    commands.dockerRunEnv(endpointOf(config.params?.connection || "default")),
  );
  // SSH resolves the engine on the target. Locally, rebuild only the generated command,
  // so a quoted argument containing "docker" is never rewritten.
  if (runsOverSsh(config)) delete env.PATH;
  else if (cli && config.params) {
    const type = DOCKER_RUN_TYPES.find((type) => type.id === config.kind);
    const generated = type?.commandLine(config.params);
    if (type && generated && config.command === generated.command) {
      const { command, stop } = type.commandLine(config.params, cli);
      const stopCommand = config.stopCommand === generated.stop ? (stop ?? undefined) : config.stopCommand;
      config = { ...config, command, stopCommand };
    }
  }
  return { ...config, env: { ...env, ...config.env } };
}

/**
 * JetBrains stores the server's name; the form needs this machine's connection. A name that
 * matches no offered server, or several, is left for the user to choose (never the default).
 */
function prepareDockerImport(commandLine: RunConfigTypeContribution["commandLine"]) {
  return async (config: RunConfig): Promise<{ config: RunConfig; unmapped?: string[] }> => {
    await loadSettings();
    const params: Record<string, string> = { ...config.params };
    // JetBrains Dockerfile / Docker Image start containers detached; Compose preserves `upDetach`.
    params.detach ??= "true";
    const matches = servers().filter((c) => c.name === params.serverName);
    params.connection = matches.length === 1 ? matches[0]!.id : "";
    const cmd = commandLine(params)!;
    return {
      config: {
        ...config,
        params,
        local: true,
        command: cmd.command,
        args: cmd.args,
        cwd: cmd.cwd ?? null,
        ...(cmd.stop ? { stopCommand: cmd.stop } : {}),
      },
      ...(params.connection ? {} : { unmapped: [`server-name (${params.serverName ?? ""})`] }),
    };
  };
}

/** The tag a Dockerfile configuration builds: its own, else one derived from the context folder. */
function buildTag(p: Readonly<Record<string, string>>): string {
  const file = p.dockerfile?.trim() || "Dockerfile";
  const slash = file.replace(/\\/g, "/").lastIndexOf("/");
  const context = p.context?.trim() || (slash > 0 ? file.slice(0, slash) : ".");
  return p.tag?.trim() || imageTag(`${context === "." ? "" : context}/Dockerfile`);
}

/**
 * The container a Dockerfile or Docker Image run starts, as `commandLine` names it: the
 * connection to look it up on and its name. Null for a build-only or attached run, whose
 * container belongs to the command line and therefore to the Run console.
 */
export function startedContainer(config: RunConfig): { conn: string; name: string } | null {
  const p = config.params ?? {};
  if (!on(p.detach)) return null;
  if (config.kind === DOCKERFILE) {
    if (!on(p.runImage)) return null;
    return { conn: p.connection || "default", name: containerName(p, buildTag(p)) };
  }
  if (config.kind === DOCKER_IMAGE) return { conn: p.connection || "default", name: containerName(p, p.image ?? "") };
  return null;
}

/**
 * Shows a container the run started where IDEA does: selected in the Services tree with its
 * **Log** tab, or in a log editor tab when its server has no node there (the CLI's default
 * daemon). The Run console keeps the build output, which is all the command line printed.
 */
async function revealContainer(conn: string, name: string): Promise<void> {
  await refresh(conn);
  const container = connectionState(conn).snapshot?.containers.find((c) => c.name === name);
  if (!container) return;
  if (!connections().some((c) => c.id === conn)) {
    openContainerLogInEditor(conn, container);
    return;
  }
  const devContainer = isDevContainer(container);
  const group = devContainer ? "devContainers" : "containers";
  const parent = container.composeProject
    ? treeKey(conn, {
        kind: "compose",
        key: `compose:${container.composeProject}`,
        project: container.composeProject,
        containers: [container],
      })
    : treeKey(conn, { kind: "group", key: `group:${group}`, group, count: 0 });
  const key = treeKey(conn, { kind: "container", key: `container:${container.id}`, container });
  useServicesTree.setState((s) => ({
    selectedKey: key,
    selectedKeys: new Set([key]),
    expanded: new Set([...s.expanded, connectionKey(conn), parent]),
  }));
  showDetail("log");
  try {
    showServiceView(SERVICES_TREE_VIEW, true);
  } catch {
    /* no workbench (tests) */
  }
}

/** `exited` of the Dockerfile and Docker Image types: the detached container is up, show it. */
function showStartedContainer(config: RunConfig, code: number | null): void {
  // The name may be that of another container: the console says why the run failed.
  if (code !== 0 && on(config.params?.keepExisting)) return;
  // The connection's daemon doesn't have it: a container of the same name there is another one.
  if (usesTargetDocker(config)) return;
  const started = startedContainer(config);
  if (started) void revealContainer(started.conn, started.name);
}

interface ContainerRunType extends RunConfigTypeContribution {
  commandLine(
    p: Readonly<Record<string, string>>,
    cli?: string,
  ): NonNullable<ReturnType<RunConfigTypeContribution["commandLine"]>>;
}

export const dockerfileType: ContainerRunType = {
  id: DOCKERFILE,
  label: "Dockerfile",
  group: GROUP,
  icon: "file-docker",
  description: "Build an image from a Dockerfile and run a container from it",
  defaults: { connection: "default", dockerfile: "Dockerfile", runImage: "true", detach: "true" },
  ownsWorkingDirectory: true,
  fields: [
    connectionField,
    {
      key: "dockerfile",
      label: "Dockerfile",
      mono: true,
      required: true,
      browse: "file",
      placeholder: "Relative to the project root",
    },
    {
      key: "context",
      label: "Context folder",
      mono: true,
      browse: "directory",
      placeholder: "The Dockerfile's folder",
    },
    { key: "tag", label: "Image tag", mono: true, placeholder: "Derived from the context folder" },
    { key: "target", label: "Build stage", mono: true, placeholder: "The last stage" },
    { key: "buildArgs", label: "Build args", mono: true, placeholder: "KEY=value; OTHER=value" },
    { key: "buildOptions", label: "Build options", mono: true, placeholder: "e.g. --no-cache --platform linux/amd64" },
    { key: "runImage", label: "Run built image", control: "checkbox" },
    ...containerFields.map((f) => ({ ...f, visible: (p: Readonly<Record<string, string>>) => on(p.runImage) })),
    {
      key: "command",
      label: "Command",
      mono: true,
      placeholder: "The image's default",
      visible: (p) => on(p.runImage),
    },
  ],
  commandLine(p, cli = "docker") {
    const windows = isWindows();
    const file = p.dockerfile?.trim() || "Dockerfile";
    const slash = file.replace(/\\/g, "/").lastIndexOf("/");
    const context = p.context?.trim() || (slash > 0 ? file.slice(0, slash) : ".");
    const tag = buildTag(p);
    const build = [cli, "build", "-f", file, "-t", tag];
    if (p.target?.trim()) build.push("--target", p.target.trim());
    for (const arg of list(p.buildArgs, /[;\n]+/)) build.push("--build-arg", arg);
    build.push(...parseArgs(p.buildOptions ?? ""), context);
    if (!on(p.runImage)) return { command: line(build, windows), args: [], cwd: null };
    const name = containerName(p, tag);
    return {
      command: `${line(build, windows)} && ${runContainer(cli, name, tag, p)}`,
      args: [],
      cwd: null,
      stop: on(p.detach) ? null : line([cli, "stop", name], windows),
    };
  },
  prepareLaunch: withConnection,
  prepareImport: prepareDockerImport((p) => dockerfileType.commandLine(p)),
  applyConfig: {
    label: "Apply & Rebuild Container…",
    visible: (config) => on(config.params?.runImage) && on(config.params?.detach),
    run: applyEnvironment,
  },
  exited: showStartedContainer,
};

export const dockerImageType: ContainerRunType = {
  id: DOCKER_IMAGE,
  label: "Docker Image",
  group: GROUP,
  icon: "file-docker",
  description: "Run a container from an image",
  defaults: { connection: "default", detach: "true" },
  ownsWorkingDirectory: true,
  fields: [
    connectionField,
    { key: "image", label: "Image ID or name", mono: true, required: true, placeholder: "e.g. postgres:16" },
    { key: "pull", label: "Pull the image before running", control: "checkbox" },
    ...containerFields,
    { key: "command", label: "Command", mono: true, placeholder: "The image's default" },
  ],
  commandLine(p, cli = "docker") {
    const windows = isWindows();
    const image = p.image?.trim() ?? "";
    const name = containerName(p, image);
    return {
      command: runContainer(cli, name, image, p),
      args: [],
      cwd: null,
      stop: on(p.detach) ? null : line([cli, "stop", name], windows),
    };
  },
  prepareLaunch: withConnection,
  prepareImport: prepareDockerImport((p) => dockerImageType.commandLine(p)),
  applyConfig: {
    label: "Apply & Rebuild Container…",
    visible: (config) => on(config.params?.detach),
    run: applyEnvironment,
  },
  exited: showStartedContainer,
};

export const dockerComposeType: ContainerRunType = {
  id: DOCKER_COMPOSE,
  label: "Docker Compose",
  group: GROUP,
  icon: "file-docker",
  description: "Start the services of Compose files",
  defaults: { connection: "default", files: "docker-compose.yml" },
  ownsWorkingDirectory: true,
  fields: [
    connectionField,
    {
      key: "files",
      label: "Compose files",
      mono: true,
      required: true,
      placeholder: "docker-compose.yml; docker-compose.override.yml",
    },
    { key: "envFiles", label: "Environment file", mono: true, placeholder: ".env" },
    { key: "services", label: "Services", mono: true, placeholder: "All services" },
    { key: "project", label: "Project name", mono: true, placeholder: "The folder name" },
    detachField,
    { key: "build", label: "Build images before starting (--build)", control: "checkbox" },
    { key: "upOptions", label: "Up options", mono: true, placeholder: "e.g. --force-recreate --remove-orphans" },
  ],
  commandLine(p, cli = "docker") {
    const windows = isWindows();
    const base = [cli, "compose"];
    for (const f of list(p.files, /[;\n]+/)) base.push("-f", f);
    for (const f of list(p.envFiles, /[;\n]+/)) base.push("--env-file", f);
    if (p.project?.trim()) base.push("-p", p.project.trim());
    const up = [...base, "up"];
    if (on(p.detach)) up.push("-d");
    if (on(p.build)) up.push("--build");
    up.push(...parseArgs(p.upOptions ?? ""), ...list(p.services));
    // Attached: Stop takes the project down. Detached, `up` returns once the services started.
    return {
      command: line(up, windows),
      args: [],
      cwd: null,
      stop: on(p.detach) ? null : line([...base, "down"], windows),
    };
  },
  prepareLaunch: withConnection,
  prepareImport: prepareDockerImport((p) => dockerComposeType.commandLine(p)),
};

export const DOCKER_RUN_TYPES = [dockerfileType, dockerImageType, dockerComposeType];

/** A configuration of `type` with `params` and the command line they produce. */
export function typedConfig(
  type: RunConfigTypeContribution,
  id: string,
  name: string,
  params: Record<string, string>,
): RunConfig {
  const cmd = type.commandLine(params);
  return {
    id,
    name,
    kind: type.id,
    command: cmd?.command ?? "",
    args: cmd?.args ?? [],
    cwd: cmd?.cwd ?? null,
    env: {},
    detected: false,
    isTest: false,
    debugAdapter: null,
    params,
    ...(cmd?.stop ? { stopCommand: cmd.stop } : {}),
  };
}

/** `path` for a configuration that runs in the project root: relative when inside it. */
const projectPath = (path: string, root: string | null) =>
  root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;

/** The configurations a gutter icon offers, as IDEA's Dockerfile / Compose gutter menus. */
export function gutterActions(
  t: DockerTarget,
  path: string,
  root: string | null,
): Array<{ title: string; config: RunConfig }> {
  const file = projectPath(path, root);
  const folder = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".";
  const connection = connections()[0]?.id ?? "default";
  switch (t.kind) {
    case "build": {
      const params = { connection, dockerfile: file, context: folder, tag: imageTag(path) };
      if (t.stage && !t.last) {
        const config = typedConfig(dockerfileType, `docker:build:${file}:${t.stage}`, `${file} [${t.stage}]`, {
          ...params,
          target: t.stage,
        });
        return [{ title: targetTitle(t, path), config }];
      }
      return [
        {
          title: targetTitle(t, path),
          config: typedConfig(dockerfileType, `docker:dockerfile:${file}`, file, {
            ...params,
            runImage: "true",
            detach: "true",
          }),
        },
        {
          title: tx`Build Image '${params.tag}'`,
          config: typedConfig(dockerfileType, `docker:build:${file}`, `Build ${file}`, params),
        },
      ];
    }
    case "composeAll":
      return [
        {
          title: targetTitle(t, path),
          config: typedConfig(dockerComposeType, `docker:compose:${file}`, `${file}: Compose Deployment`, {
            connection,
            files: file,
          }),
        },
      ];
    case "composeService":
      return [
        {
          title: targetTitle(t, path),
          config: typedConfig(dockerComposeType, `docker:compose:${file}:${t.service}`, `${file}: ${t.service}`, {
            connection,
            files: file,
            services: t.service,
          }),
        },
      ];
  }
}

export function registerDockerRunTypes(): () => void {
  const disposers = DOCKER_RUN_TYPES.map(registerRunConfigType);
  return () => disposers.forEach((d) => d());
}
