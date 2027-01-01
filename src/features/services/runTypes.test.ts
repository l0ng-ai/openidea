import { beforeEach, describe, expect, it, vi } from "vitest";
import { formParams, withParams } from "@/features/run/types";
import { registerAction } from "@/platform/actions";
import { hostOs } from "@/platform/remote";
import { dockerComposeType, dockerfileType, dockerImageType, startedContainer, typedConfig } from "./runTypes";

vi.mock("@/platform/remote", async (original) => ({
  ...(await original<typeof import("@/platform/remote")>()),
  hostOs: vi.fn(),
}));

const dockerfileParams = {
  dockerfile: "docker files/Dockerfile",
  tag: "sample/app:latest",
  target: "production",
  buildArgs: "MODE=production",
  buildOptions: "--no-cache",
  runImage: "true",
  containerName: "sample-app",
  ports: "8080:80",
  volumes: "./app data:/data",
  containerEnv: "MODE=production",
  runOptions: "--network bridge",
  command: 'serve --title "Sample app"',
};

const imageParams = {
  image: "registry.example.com/team/postgres:16",
  pull: "true",
  ports: "5432:5432",
  containerEnv: "APP_NAME=Local database",
};

// Runs start the container detached unless the option is turned off (IDEA: the container
// outlives the Run window), so only an explicit `false` gives the attached command line.
const foregroundSettings: Record<string, string>[] = [{ detach: "false" }];

describe.each([
  {
    os: "linux" as const,
    build:
      "docker build -f 'docker files/Dockerfile' -t sample/app:latest --target production --build-arg MODE=production --no-cache 'docker files'",
    buildOnly: "docker build -f 'docker files/Dockerfile' -t sample/app:latest 'docker files'",
    remove: ">/dev/null 2>&1;",
    appArgs: "-p 8080:80 -v './app data:/data' -e MODE=production --network bridge sample/app:latest",
    cmdArgs: "serve --title 'Sample app'",
    imageArgs: "--pull always -p 5432:5432 -e 'APP_NAME=Local database' registry.example.com/team/postgres:16",
  },
  {
    os: "windows" as const,
    build:
      'docker build -f "docker files/Dockerfile" -t sample/app:latest --target production --build-arg MODE=production --no-cache "docker files"',
    buildOnly: 'docker build -f "docker files/Dockerfile" -t sample/app:latest "docker files"',
    remove: ">nul 2>&1 &",
    appArgs: '-p 8080:80 -v "./app data:/data" -e MODE=production --network bridge sample/app:latest',
    cmdArgs: 'serve --title "Sample app"',
    imageArgs: '--pull always -p 5432:5432 -e "APP_NAME=Local database" registry.example.com/team/postgres:16',
  },
])("Docker run command lines on $os", ({ os, build, buildOnly, remove, appArgs, cmdArgs, imageArgs }) => {
  beforeEach(() => vi.mocked(hostOs).mockReturnValue(os));

  it.each(foregroundSettings)("runs a Dockerfile in the foreground with %j", (detach) => {
    expect(dockerfileType.commandLine({ ...dockerfileParams, ...detach })).toEqual({
      command: `${build} && (docker rm -f sample-app ${remove} docker run --name sample-app ${appArgs} ${cmdArgs})`,
      args: [],
      cwd: null,
      stop: "docker stop sample-app",
    });
  });

  it.each(foregroundSettings)("runs a Docker Image in the foreground with %j", (detach) => {
    expect(dockerImageType.commandLine({ ...imageParams, ...detach })).toEqual({
      command: `(docker rm -f postgres ${remove} docker run --name postgres ${imageArgs})`,
      args: [],
      cwd: null,
      stop: "docker stop postgres",
    });
  });

  it("runs the built image in the background", () => {
    expect(dockerfileType.commandLine({ ...dockerfileParams, detach: "true" })).toEqual({
      command: `${build} && (docker rm -f sample-app ${remove} docker run -d --name sample-app ${appArgs} ${cmdArgs})`,
      args: [],
      cwd: null,
      stop: null,
    });
  });

  it("runs a Docker Image in the background using its derived name", () => {
    expect(dockerImageType.commandLine({ ...imageParams, containerName: " ", detach: "true" })).toEqual({
      command: `(docker rm -f postgres ${remove} docker run -d --name postgres ${imageArgs})`,
      args: [],
      cwd: null,
      stop: null,
    });
  });

  it("builds without starting a container when Run built image is off", () => {
    expect(
      dockerfileType.commandLine({
        dockerfile: dockerfileParams.dockerfile,
        tag: dockerfileParams.tag,
        detach: "true",
      }),
    ).toEqual({ command: buildOnly, args: [], cwd: null });
  });
});

describe("Docker detach setting", () => {
  beforeEach(() => vi.mocked(hostOs).mockReturnValue("linux"));

  it("starts containers in the background by default, so they outlive the Run window", () => {
    expect(dockerfileType.defaults).toMatchObject({ detach: "true" });
    expect(dockerImageType.defaults).toMatchObject({ detach: "true" });
    expect(dockerfileType.commandLine({ ...dockerfileParams, ...dockerfileType.defaults })).toMatchObject({
      stop: null,
    });
  });

  it("offers the checkbox only when the configuration starts a container", () => {
    const dockerfile = dockerfileType.fields.find((field) => field.key === "detach");
    const image = dockerImageType.fields.find((field) => field.key === "detach");
    const checkbox = { label: "Run in the background (-d)", control: "checkbox" };
    expect(dockerfile).toMatchObject(checkbox);
    expect(dockerfile?.visible?.({ runImage: "true" })).toBe(true);
    expect(dockerfile?.visible?.({ runImage: "false" })).toBe(false);
    expect(image).toMatchObject(checkbox);
    expect(image?.visible).toBeUndefined();
  });

  it.each([
    { type: dockerfileType, params: dockerfileParams, name: "sample-app" },
    { type: dockerImageType, params: imageParams, name: "postgres" },
  ])("round-trips detach through saved $type.label params and the run form", ({ type, params, name }) => {
    const foreground = typedConfig(type, "user:docker", "Docker", params);
    expect(foreground.stopCommand).toBe(`docker stop ${name}`);

    const detached = withParams(foreground, { ...params, detach: "true" }, type);
    expect(detached.params?.detach).toBe("true");
    expect(detached.stopCommand).toBeUndefined();

    const reopened = formParams(detached, type)!;
    expect(reopened.detach).toBe("true");
    expect(withParams(detached, reopened, type)).toEqual(detached);
    expect(withParams(detached, { ...reopened, detach: "false" }, type)).toEqual({
      ...foreground,
      params: { ...params, detach: "false" },
    });
  });
});

describe("Docker run containers in the Services tool window", () => {
  it("offers an explicit apply action only when the run starts a detached container", async () => {
    const applied = vi.fn();
    const dispose = registerAction({
      id: "docker.applyRunConfig",
      title: "Apply & Rebuild Container…",
      run: ({ arg }) => applied(arg),
    });
    try {
      const image = typedConfig(dockerImageType, "c", "c", { ...imageParams, detach: "true" });
      const buildOnly = typedConfig(dockerfileType, "b", "b", {
        ...dockerfileParams,
        runImage: "false",
        detach: "true",
      });
      expect(dockerImageType.applyConfig?.visible?.(image)).toBe(true);
      expect(dockerfileType.applyConfig?.visible?.(buildOnly)).toBe(false);
      await dockerImageType.applyConfig!.run(image);
      expect(applied).toHaveBeenCalledWith(image);
    } finally {
      dispose();
    }
  });

  it("names the container a Dockerfile run starts, as docker run --name does", () => {
    expect(startedContainer(typedConfig(dockerfileType, "c", "c", { ...dockerfileParams, detach: "true" }))).toEqual({
      conn: "default",
      name: "sample-app",
    });
  });

  it("names the image run's container, derived from the image when none is given", () => {
    expect(
      startedContainer(
        typedConfig(dockerImageType, "c", "c", { image: "registry.example.com/team/postgres:16", detach: "true" }),
      ),
    ).toEqual({ conn: "default", name: "postgres" });
  });

  it("names no container for a build-only or attached run, whose output stays in the console", () => {
    expect(
      startedContainer(
        typedConfig(dockerfileType, "c", "c", { ...dockerfileParams, runImage: "false", detach: "true" }),
      ),
    ).toBeNull();
    expect(
      startedContainer(typedConfig(dockerfileType, "c", "c", { ...dockerfileParams, detach: "false" })),
    ).toBeNull();
    expect(
      startedContainer(typedConfig(dockerImageType, "c", "c", { image: "postgres:16", detach: "false" })),
    ).toBeNull();
  });

  it("registers the hook that opens the started container", () => {
    expect(dockerfileType.exited).toBeTypeOf("function");
    expect(dockerImageType.exited).toBeTypeOf("function");
    expect(dockerComposeType.exited).toBeUndefined();
  });
});

describe("Docker option fields", () => {
  it("keeps the backslashes a shell keeps inside double quotes", () => {
    vi.mocked(hostOs).mockReturnValue("linux");
    const p = { ...imageParams, detach: "true", runOptions: String.raw`-e "PATTERN=\d+" --label 'a\b'` };
    expect(dockerImageType.commandLine(p)?.command).toContain(String.raw`-e 'PATTERN=\d+' --label 'a\b' registry`);
  });

  it("keeps a quoted Windows path as typed", () => {
    vi.mocked(hostOs).mockReturnValue("windows");
    const p = {
      ...dockerfileParams,
      detach: "true",
      buildOptions: String.raw`--secret "id=key,src=C:\keys\a b.txt"`,
      runOptions: String.raw`-v "D:\my data:/more"`,
    };
    const command = dockerfileType.commandLine(p)?.command;
    expect(command).toContain(String.raw`--secret "id=key,src=C:\keys\a b.txt" "docker files"`);
    expect(command).toContain(String.raw`-v "D:\my data:/more" sample/app:latest`);
  });
});
