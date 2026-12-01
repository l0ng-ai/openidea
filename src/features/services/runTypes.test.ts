import { beforeEach, describe, expect, it, vi } from "vitest";
import { formParams, withParams } from "@/features/run/types";
import { hostOs } from "@/platform/remote";
import { dockerfileType, dockerImageType, typedConfig } from "./runTypes";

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

const foregroundSettings: Record<string, string>[] = [{}, { detach: "false" }];

describe.each([
  {
    os: "linux" as const,
    build:
      "docker build -f 'docker files/Dockerfile' -t sample/app:latest --target production --build-arg MODE=production --no-cache 'docker files'",
    buildOnly: "docker build -f 'docker files/Dockerfile' -t sample/app:latest 'docker files'",
    remove: ">/dev/null 2>&1;",
    appArgs: "-p 8080:80 -v './app data:/data' -e MODE=production --network bridge sample/app:latest",
    imageArgs: "--pull always -p 5432:5432 -e 'APP_NAME=Local database' registry.example.com/team/postgres:16",
  },
  {
    os: "windows" as const,
    build:
      'docker build -f "docker files/Dockerfile" -t sample/app:latest --target production --build-arg MODE=production --no-cache "docker files"',
    buildOnly: 'docker build -f "docker files/Dockerfile" -t sample/app:latest "docker files"',
    remove: ">nul 2>&1 &",
    appArgs: '-p 8080:80 -v "./app data:/data" -e MODE=production --network bridge sample/app:latest',
    imageArgs: '--pull always -p 5432:5432 -e "APP_NAME=Local database" registry.example.com/team/postgres:16',
  },
])("Docker run command lines on $os", ({ os, build, buildOnly, remove, appArgs, imageArgs }) => {
  beforeEach(() => vi.mocked(hostOs).mockReturnValue(os));

  it.each(foregroundSettings)("runs a Dockerfile in the foreground with %j", (detach) => {
    expect(dockerfileType.commandLine({ ...dockerfileParams, ...detach })).toEqual({
      command: `${build} && (docker rm -f sample-app ${remove} docker run --name sample-app ${appArgs} serve --title "Sample app")`,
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

  it("runs the built image in the background and follows its logs", () => {
    expect(dockerfileType.commandLine({ ...dockerfileParams, detach: "true" })).toEqual({
      command: `${build} && (docker rm -f sample-app ${remove} docker run -d --name sample-app ${appArgs} serve --title "Sample app") && docker logs --tail 500 -f sample-app`,
      args: [],
      cwd: null,
      stop: null,
    });
  });

  it("runs a Docker Image in the background and follows logs using its derived name", () => {
    expect(dockerImageType.commandLine({ ...imageParams, containerName: " ", detach: "true" })).toEqual({
      command: `(docker rm -f postgres ${remove} docker run -d --name postgres ${imageArgs}) && docker logs --tail 500 -f postgres`,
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
