import { beforeEach, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => ({ dockerRunEnv: vi.fn() }));
const docker = vi.hoisted(() => ({ loadSettings: vi.fn(), connections: vi.fn(), endpointOf: vi.fn() }));
const host = vi.hoisted(() => ({ os: vi.fn(() => "linux") }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: backend,
}));
vi.mock("./store", () => docker);
vi.mock("@/platform/pluginRunTargets", () => ({ runTargets: () => [{ id: "ssh-box", kind: "ssh" }] }));
vi.mock("@/platform/remote", async (original) => ({
  ...(await original<typeof import("@/platform/remote")>()),
  hostOs: host.os,
}));

import type { RunConfig } from "@/platform/ipc";
import { dockerComposeType, dockerImageType, dockerfileType, gutterActions, startedContainer } from "./runTypes";

const imported = async () => (await dockerfileType.prepareImport!(parsed())).config;

const parsed = (): RunConfig => ({
  id: "user:docker",
  name: "Docker",
  kind: "docker-dockerfile",
  command: "",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
  local: true,
  params: {
    dockerfile: "docker files/Dockerfile",
    tag: "sample/app:latest",
    containerName: "sample-container",
    serverName: "Remote Docker",
    runImage: "true",
  },
});

const required = (key: string) => dockerfileType.fields.find((f) => f.key === key)?.required;

beforeEach(() => {
  vi.clearAllMocks();
  docker.loadSettings.mockResolvedValue(undefined);
  docker.connections.mockReturnValue([{ id: "remote-id", name: "Remote Docker" }]);
  host.os.mockReturnValue("linux");
});

it.each(["windows", "linux"])("imports a native Dockerfile configuration on %s", async (os) => {
  host.os.mockReturnValue(os);
  const { config: c, unmapped } = await dockerfileType.prepareImport!(parsed());
  expect(unmapped).toBeUndefined();
  expect(c.params?.connection).toBe("remote-id");
  expect(c.params?.tag).toBe("sample/app:latest");
  const native = dockerfileType.commandLine(c.params!)!;
  expect(c.command).toBe(native.command);
  expect(c.command).toContain("docker build");
  expect(c.command).toContain(os === "windows" ? '"docker files/Dockerfile"' : "'docker files/Dockerfile'");
  expect(c.command).toContain(os === "windows" ? ">nul 2>&1 &" : ">/dev/null 2>&1;");
  expect(c.command).toContain("docker run -d --name sample-container sample/app:latest");
  // Started in the background, so the container outlives the Run window: no stop command.
  expect(c.params?.detach).toBe("true");
  expect(c.stopCommand).toBeUndefined();
  expect(c.local).toBe(true);
  expect(backend.dockerRunEnv).not.toHaveBeenCalled();
});

it("maps the default server name to the default daemon when no connection is saved", async () => {
  docker.connections.mockReturnValue([]);
  const c = (await dockerfileType.prepareImport!({ ...parsed(), params: { ...parsed().params, serverName: "Docker" } }))
    .config;
  expect(c.params?.connection).toBe("default");
});

it.each([
  { connections: [] },
  { connections: [{ id: "other", name: "Other server" }] },
  {
    connections: [
      { id: "a", name: "Remote Docker" },
      { id: "b", name: "Remote Docker" },
    ],
  },
])("requires choosing a server when its name is missing or ambiguous: $connections", async ({ connections }) => {
  docker.connections.mockReturnValue(connections);
  const { config: c, unmapped } = await dockerfileType.prepareImport!(parsed());
  expect(c.params?.connection).toBe("");
  expect(unmapped).toEqual(["server-name (Remote Docker)"]);
  expect(required("connection")).toBe(true);
  await expect(dockerfileType.prepareLaunch!(c)).rejects.toThrow("Select a Docker server");
  expect(backend.dockerRunEnv).not.toHaveBeenCalled();
});

it("rejects a connection removed after import instead of falling back to the default daemon", async () => {
  const c = await imported();
  docker.connections.mockReturnValue([]);
  await expect(dockerfileType.prepareLaunch!(c)).rejects.toThrow("Select a Docker server");
  expect(backend.dockerRunEnv).not.toHaveBeenCalled();
});

it("allows an explicitly selected default server after an unresolved import", async () => {
  docker.connections.mockReturnValue([]);
  const c = await imported();
  c.params!.connection = "default";
  docker.endpointOf.mockReturnValue({ kind: "default" });
  backend.dockerRunEnv.mockResolvedValue({ status: "ok", data: { DOCKER_HOST: "unix:///example.sock" } });
  const prepared = await dockerfileType.prepareLaunch!(c);
  expect(prepared.env.DOCKER_HOST).toBe("unix:///example.sock");
});

it("keeps the local Docker PATH off SSH run targets while preserving user overrides", async () => {
  const c = await imported();
  docker.endpointOf.mockReturnValue({ kind: "tcp", host: "box" });
  backend.dockerRunEnv.mockResolvedValue({ status: "ok", data: { PATH: "C:\\Docker", DOCKER_HOST: "tcp://box" } });
  const remote = { ...c, target: "ssh-box" };
  expect((await dockerfileType.prepareLaunch!(remote)).env).toEqual({ DOCKER_HOST: "tcp://box" });
  expect((await dockerfileType.prepareLaunch!({ ...remote, env: { PATH: "/custom" } })).env.PATH).toBe("/custom");
  expect((await dockerfileType.prepareLaunch!(c)).env.PATH).toBe("C:\\Docker");
});

it.each([{ kind: "default" }, { kind: "socket", path: "/home/me/docker.sock" }, { kind: "context", name: "desktop" }])(
  "uses the Docker of an SSH run target instead of this machine's $kind connection",
  async (endpoint) => {
    const c = await imported();
    docker.endpointOf.mockReturnValue(endpoint);
    backend.dockerRunEnv.mockResolvedValue({ status: "ok", data: { DOCKER_HOST: "unix:///home/me/docker.sock" } });
    const remote = { ...c, target: "ssh-box", env: { TAG: "1" } };
    expect((await dockerfileType.prepareLaunch!(remote)).env).toEqual({ TAG: "1" });
    expect(backend.dockerRunEnv).not.toHaveBeenCalled();
    expect((await dockerfileType.prepareLaunch!(c)).env.DOCKER_HOST).toBe("unix:///home/me/docker.sock");
  },
);

it("imports a build-only Dockerfile configuration without docker run or a tracked container", async () => {
  const buildOnly: RunConfig = {
    ...parsed(),
    name: "dongshan-build-uav-algorithm",
    params: {
      dockerfile: "ruoyi-modules/uav-algorithm/Dockerfile",
      tag: "uav/uav-algorithm:2.5.9",
      serverName: "Remote Docker",
      runImage: "false",
    },
  };
  const { config: c, unmapped } = await dockerfileType.prepareImport!(buildOnly);
  expect(unmapped).toBeUndefined();
  expect(c.params?.connection).toBe("remote-id");
  expect(c.command).toBe(
    "docker build -f ruoyi-modules/uav-algorithm/Dockerfile -t uav/uav-algorithm:2.5.9 ruoyi-modules/uav-algorithm",
  );
  expect(c.command).not.toContain("docker run");
  expect(c.stopCommand).toBeUndefined();
  expect(startedContainer(c)).toBeNull();
});

it("preserves build stage, build args, semicolon values in buildOptions, ports, volumes, and container env", async () => {
  const full: RunConfig = {
    ...parsed(),
    params: {
      dockerfile: "svc/docker/Dockerfile",
      context: "svc",
      tag: "acme/app:dev",
      target: "debug",
      buildArgs: "VERSION=1.2.3",
      buildOptions: "--no-cache --build-arg CONN=a=1;b=2",
      runImage: "true",
      containerName: "acme-dev",
      ports: "127.0.0.1:8080:80, 25565:25565/udp",
      volumes: "/p/svc/data:/app/data:ro; app-cache:/cache",
      containerEnv: "LOG_LEVEL=debug",
      runOptions: "--network host --entrypoint /bin/sh",
      command: "-c 'echo hi'",
      serverName: "Remote Docker",
    },
  };
  const { config: c } = await dockerfileType.prepareImport!(full);
  expect(c.command).toContain(
    "docker build -f svc/docker/Dockerfile -t acme/app:dev --target debug --build-arg VERSION=1.2.3 --no-cache --build-arg 'CONN=a=1;b=2' svc",
  );
  expect(c.command).toContain(
    "docker run -d --name acme-dev -p 127.0.0.1:8080:80 -p 25565:25565/udp -v /p/svc/data:/app/data:ro -v app-cache:/cache -e LOG_LEVEL=debug --network host --entrypoint /bin/sh acme/app:dev -c 'echo hi'",
  );

  // On Windows, single-quoted container commands and shell metacharacters are safely double-quoted.
  host.os.mockReturnValue("windows");
  const win = (await dockerfileType.prepareImport!(full)).config;
  expect(win.command).toContain('acme/app:dev -c "echo hi")');

  host.os.mockReturnValue("linux");
  const injected = (
    await dockerfileType.prepareImport!({
      ...full,
      params: { ...full.params, command: "sleep 1); touch /tmp/pwned; (true" },
    })
  ).config;
  expect(injected.command).toContain("acme/app:dev sleep '1);' touch '/tmp/pwned;' '(true')");
});

it("imports Docker Image and Docker Compose configurations with connection resolution, --env-file and stop commands", async () => {
  const imgInput: RunConfig = {
    ...parsed(),
    id: "user:postgres",
    name: "Postgres",
    kind: "docker-image",
    params: {
      image: "postgres:16",
      containerName: "dev-db",
      pull: "true",
      ports: "5432:5432",
      containerEnv: "POSTGRES_PASSWORD=secret",
      runOptions: "--rm",
      serverName: "Remote Docker",
    },
  };
  const { config: img, unmapped: imgUnmapped } = await dockerImageType.prepareImport!(imgInput);
  expect(imgUnmapped).toBeUndefined();
  expect(img.params?.connection).toBe("remote-id");
  expect(img.params?.detach).toBe("true");
  expect(img.command).toContain(
    "docker run -d --name dev-db --pull always -p 5432:5432 -e POSTGRES_PASSWORD=secret --rm postgres:16",
  );
  expect(img.stopCommand).toBeUndefined();

  const composeInput: RunConfig = {
    ...parsed(),
    id: "user:stack",
    name: "Stack",
    kind: "docker-compose",
    params: {
      files: "docker-compose.yml; docker-compose.override.yml",
      envFiles: ".env; .env.local",
      services: "postgres redis",
      project: "acme-dev",
      build: "true",
      detach: "false",
      upOptions: "--force-recreate --remove-orphans",
      serverName: "Remote Docker",
    },
  };
  const { config: cmp, unmapped: cmpUnmapped } = await dockerComposeType.prepareImport!(composeInput);
  expect(cmpUnmapped).toBeUndefined();
  expect(cmp.params?.connection).toBe("remote-id");
  expect(cmp.params?.detach).toBe("false");
  expect(cmp.command).toBe(
    "docker compose -f docker-compose.yml -f docker-compose.override.yml --env-file .env --env-file .env.local -p acme-dev up --build --force-recreate --remove-orphans postgres redis",
  );
  expect(cmp.stopCommand).toBe(
    "docker compose -f docker-compose.yml -f docker-compose.override.yml --env-file .env --env-file .env.local -p acme-dev down",
  );

  // Unmapped server on Docker Compose blocks launch until a server is selected.
  docker.connections.mockReturnValue([]);
  const { config: missingServer, unmapped } = await dockerComposeType.prepareImport!(composeInput);
  expect(missingServer.params?.connection).toBe("");
  expect(unmapped).toEqual(["server-name (Remote Docker)"]);
  await expect(dockerComposeType.prepareLaunch!(missingServer)).rejects.toThrow("Select a Docker server");
});

it("uses the host's Podman for build, replace, run and stop without changing arguments", async () => {
  const c = await imported();
  const cli = "C:\\Program Files\\RedHat\\Podman\\podman.exe";
  host.os.mockReturnValue("windows");
  backend.dockerRunEnv.mockResolvedValue({ status: "ok", data: { OPENIDEA_DOCKER: cli } });
  const params = { ...c.params, detach: "false", command: 'echo "docker run"' };
  const { command, stop } = dockerfileType.commandLine(params);
  const launch = await dockerfileType.prepareLaunch!({ ...c, params, command, stopCommand: stop ?? undefined });
  expect(launch.command).toContain(`"${cli}" build`);
  expect(launch.command).toContain(`"${cli}" rm -f`);
  expect(launch.command).toContain(`"${cli}" run`);
  expect(launch.command).toContain('echo "docker run"');
  expect(launch.stopCommand).toBe(`"${cli}" stop sample-container`);
  const edited = { ...c, params, command, stopCommand: "make stop" };
  expect((await dockerfileType.prepareLaunch!(edited)).stopCommand).toBe("make stop");
});

it("uses Podman for Compose gutter launches and keeps edited commands", async () => {
  backend.dockerRunEnv.mockResolvedValue({ status: "ok", data: { OPENIDEA_DOCKER: "/usr/bin/podman" } });
  const { config } = gutterActions({ kind: "composeService", line: 1, service: "web" }, "compose.yaml", null)[0]!;
  const launch = await dockerComposeType.prepareLaunch!(config);
  expect(launch.command).toBe("/usr/bin/podman compose -f compose.yaml up web");
  expect(launch.stopCommand).toBe("/usr/bin/podman compose -f compose.yaml down");
  const edited = { ...config, command: "make up", stopCommand: "make down" };
  expect(await dockerComposeType.prepareLaunch!(edited)).toMatchObject({
    command: "make up",
    stopCommand: "make down",
  });
});
