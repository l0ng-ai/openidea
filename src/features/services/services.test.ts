import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { DockerContainer, DockerSnapshot } from "@/platform/ipc";
import type { SshConfigValid } from "@/platform/remoteSettings";
import { fileIconName } from "@/ui/icons";
import {
  composeFileIcon,
  composeTargetAtLine,
  composeTargets,
  dockerfileTargets,
  fileTargets,
  imageTag,
  isAutoDetectedComposeFile,
  isComposeContent,
  isComposeFile,
  isDockerfile,
  useComposeFiles,
} from "./compose";
import { composeCompletionsAt, parseComposeDocument, resolveComposeReferenceAt } from "./composeEditor";
import {
  DOCKERFILE,
  DOCKER_COMPOSE,
  containerName,
  dockerComposeType,
  dockerImageType,
  gutterActions,
  shellQuote,
} from "./runTypes";
import {
  childrenOf,
  containersInNetwork,
  containersUsingImage,
  containersUsingVolume,
  findImageForContainer,
  findNode,
  imageTagsForId,
  isAnonymousVolume,
  isUntaggedImage,
  nodeDetail,
  nodeIcon,
  nodeLabel,
  parseTreeKey,
  rootNodes,
  treeKey,
  volumesInComposeProject,
  type ServiceNode,
} from "./model";
import {
  bytesToUnits,
  formatCreatedDetailed,
  formatDockerCommand,
  parseContainerInspect,
  parseImageInspect,
  parseNetworkInspect,
  parsePercent,
  parsePortMappings,
  parseUsagePair,
  splitLayerInstruction,
  unitsToBytes,
} from "./dashboard";
import { endpointFrom, sshConfigForUrl, sshConfigUrl } from "./dialogs";
import {
  hasComposeSource,
  locateComposeServiceCommand,
  pickComposeCommandLocation,
  resolveComposeFilePaths,
} from "./composeSource";
import { dockerItems } from "./docker";
import { setDockerFilters, useServices } from "./store";
import { addServiceMenu, expandableKeys, indexTree, setProviderRoots, useServicesTree } from "./tree";

const container = (name: string, state: string, project?: string, service?: string): DockerContainer => ({
  id: `${name}-id`,
  name,
  image: "img",
  command: "",
  state,
  status: state === "running" ? "Up 1 hour" : "Exited (0)",
  ports: "",
  createdAt: "",
  composeProject: project ?? null,
  composeService: service ?? null,
  composeWorkingDir: null,
  composeFiles: [],
});

const snapshot: DockerSnapshot = {
  availability: { kind: "ready", clientVersion: "27", serverVersion: "27", context: null },
  executable: "/usr/bin/docker",
  containers: [
    container("web", "exited"),
    container("shop-db-1", "running", "shop", "db"),
    container("shop-api-1", "exited", "shop", "api"),
  ],
  images: [{ id: "sha256:abc", repository: "postgres", tag: "16", size: "1MB", createdSince: "now" }],
  volumes: [],
  networks: [],
  errors: [],
};

describe("services tree", () => {
  it("groups compose projects at the top, followed by Dev Containers, Containers, Images, Networks and Volumes", () => {
    const children = childrenOf(snapshot);
    const [docker] = rootNodes();
    const groups = children(docker!)!;
    expect(groups.map(nodeLabel)).toEqual([
      "Docker-compose: shop",
      "Dev Containers",
      "Containers",
      "Images",
      "Networks",
      "Volumes",
    ]);
    expect(groups.map(nodeIcon)).toEqual([
      "docker-compose-running",
      "docker-devcontainer",
      "docker-containers",
      "docker-images",
      "docker-networks",
      "docker-volumes",
    ]);
    const shop = groups[0] as Extract<ServiceNode, { kind: "compose" }>;
    expect(nodeDetail(shop)).toBe("1/2 running");
    expect(children(shop)!.map(nodeLabel)).toEqual(["api", "db"]);
    expect(children(shop)!.map(nodeIcon)).toEqual(["docker-compose-service-stopped", "docker-compose-service-running"]);
    expect(nodeDetail(groups[2]!)).toBe("1");
    const containers = children(groups[2]!)!;
    expect(containers.map((n) => n.kind)).toEqual(["container"]);
    expect(nodeIcon(containers[0]!)).toBe("docker-container-stopped");
    expect(nodeLabel(children(groups[3]!)![0]!)).toBe("postgres:16");
    expect(nodeIcon(children(groups[3]!)![0]!)).toBe("docker-image");
  });

  it("finds nodes again in a new snapshot", () => {
    expect(findNode(snapshot, "container:shop-db-1-id")?.kind).toBe("container");
    expect(findNode(snapshot, "container:gone")).toBeNull();
  });

  it("has no children while docker is down", () => {
    const down: DockerSnapshot = { ...snapshot, availability: { kind: "daemonDown", message: "x", context: null } };
    expect(childrenOf(down)(rootNodes()[0]!)).toBeUndefined();
  });
});

describe("services tree host", () => {
  const conns = [
    { id: "default", name: "Docker", endpoint: { kind: "default" as const } },
    { id: "c2", name: "Build box", endpoint: { kind: "tcp" as const, host: "build:2376", tlsCertDir: null } },
  ];
  const state = { default: { snapshot, loading: false, error: null } };

  it("puts every connection and registry at the root, with connection-scoped keys", () => {
    const items = dockerItems(conns, [{ id: "r1", name: "GHCR", address: "ghcr.io", username: "me" }], state);
    expect(items.map((i) => [i.key, i.label, i.detail, i.icon])).toEqual([
      ["docker:default", "Docker", undefined, "docker-connected"],
      ["docker:c2", "Build box", undefined, "file-docker"],
      ["docker-registry:r1", "GHCR", "ghcr.io", "docker-registry"],
    ]);
    expect(items[1]!.dim).toBe(true);
    expect(items[1]!.children).toEqual([]);
    const compose = items[0]!.children![0]!;
    expect(compose.key).toBe("docker:default:compose:shop");
    const containers = items[0]!.children![2]!;
    expect(containers.key).toBe("docker:default:group:containers");
    expect(containers.children!.map((c) => c.key)).toEqual(["docker:default:container:web-id"]);
    expect(containers.children![0]!.dim).toBe(true);
    const index = indexTree({ docker: items });
    expect(index.get("docker:default:container:shop-db-1-id")?.item.label).toBe("db");
    expect(expandableKeys(items)).toContain("docker:default:compose:shop");
  });

  it("round-trips tree keys", () => {
    const node = findNode(snapshot, "container:web-id")!;
    expect(treeKey("c2", node)).toBe("docker:c2:container:web-id");
    expect(parseTreeKey("docker:c2:container:web-id")).toEqual({ conn: "c2", local: "container:web-id" });
    expect(parseTreeKey("docker:c2")).toEqual({ conn: "c2", local: "docker" });
    expect(treeKey("c2", rootNodes()[0]!)).toBe("docker:c2");
    expect(parseTreeKey("run:type:cargo")).toBeNull();
  });

  it("joins the providers' Add Service entries", () => {
    const providers = [
      { id: "a", useRoots: () => [], addMenu: () => [{ label: "Run Configuration Type" }] },
      { id: "b", useRoots: () => [] },
      { id: "c", useRoots: () => [], addMenu: () => [{ label: "Docker Registry…" }, { label: "Docker Connection…" }] },
    ];
    expect(addServiceMenu(providers).map((m) => ("label" in m ? m.label : m.kind))).toEqual([
      "Run Configuration Type",
      "separator",
      "Docker Registry…",
      "Docker Connection…",
    ]);
  });

  it("expands nodes asking for it once, when they first appear", () => {
    const group = () => ({ key: "run:type:npm", label: "npm", icon: "x", expanded: true, children: [] });
    setProviderRoots("run", [group()]);
    expect(useServicesTree.getState().expanded.has("run:type:npm")).toBe(true);
    useServicesTree.setState({ expanded: new Set() });
    setProviderRoots("run", [group()]);
    expect(useServicesTree.getState().expanded.has("run:type:npm")).toBe(false);
  });

  it("builds connection endpoints from the dialog fields", () => {
    const f = { path: " /var/run/docker.sock ", host: "", tls: "", context: "" };
    expect(endpointFrom("socket", f)).toEqual({ kind: "socket", path: "/var/run/docker.sock" });
    expect(endpointFrom("tcp", f)).toBeNull();
    expect(endpointFrom("tcp", { ...f, host: "tcp://h:2376", tls: "/certs" })).toEqual({
      kind: "tcp",
      host: "tcp://h:2376",
      tlsCertDir: "/certs",
    });
    expect(endpointFrom("tcp", { ...f, host: "h:2375", tls: " " })).toEqual({
      kind: "tcp",
      host: "h:2375",
      tlsCertDir: null,
    });
    expect(endpointFrom("context", { ...f, context: "--evil" })).toBeNull();
    expect(endpointFrom("context", { ...f, context: "orbstack" })).toEqual({ kind: "context", name: "orbstack" });
    expect(endpointFrom("default", f)).toEqual({ kind: "default" });
  });

  it("fills the Engine API URL from an OpenSSH-config SSH configuration and shows the selection", () => {
    const box: SshConfigValid = {
      id: "ssh1",
      name: "Build server",
      host: "build-server",
      port: 2222,
      user: "ops",
      auth: "openSsh",
      keyFile: "",
      saveSecret: false,
      startDirectory: "",
      proxy: { kind: "none", host: "", port: null, login: "" },
    };
    const bare: SshConfigValid = { ...box, id: "ssh2", name: "", host: "bare", port: null, user: "", auth: "openSsh" };
    const password: SshConfigValid = { ...box, id: "ssh3", host: "vault", user: "root", port: null, auth: "password" };
    const configs = [box, bare, password];
    expect(sshConfigUrl(box)).toBe("ssh://ops@build-server:2222");
    expect(sshConfigUrl(bare)).toBe("ssh://bare");
    // The selection follows the URL the field holds; only OpenSSH-config configurations match.
    expect(sshConfigForUrl("ssh://ops@build-server:2222", configs)).toBe("ssh1");
    expect(sshConfigForUrl(" ssh://build-server:2222 ", configs)).toBe("ssh1");
    expect(sshConfigForUrl("ssh://build-server", configs)).toBe("ssh1");
    expect(sshConfigForUrl("ssh://bare", configs)).toBe("ssh2");
    // Another user or port than the configuration's, a tcp URL or a password configuration is not a selection.
    expect(sshConfigForUrl("ssh://root@build-server", configs)).toBe("");
    expect(sshConfigForUrl("ssh://build-server:22", configs)).toBe("");
    expect(sshConfigForUrl("ssh://root@vault", configs)).toBe("");
    expect(sshConfigForUrl("tcp://build-host:2376", configs)).toBe("");
    expect(sshConfigForUrl("ssh://", configs)).toBe("");
    expect(sshConfigForUrl("", configs)).toBe("");
  });
});

describe("docker run targets", () => {
  it("recognises file names", () => {
    expect(isDockerfile("/p/Dockerfile")).toBe(true);
    expect(isDockerfile("/p/Dockerfile.dev")).toBe(true);
    expect(isDockerfile("/p/api.dockerfile")).toBe(true);
    expect(isDockerfile("/p/Dockerfiles.md")).toBe(false);
    expect(isDockerfile("/p/Dockerfile.dockerignore")).toBe(false);
    expect(isDockerfile("/p/Containerfile.dev.containerignore")).toBe(false);
    expect(isDockerfile("/p/Dockerfile.ignore")).toBe(true);
    expect(isComposeFile("/p/docker-compose.yml")).toBe(true);
    expect(isComposeFile("/p/compose.override.yaml")).toBe(true);
    expect(isComposeFile("/p/values.yaml")).toBe(false);
  });

  it("finds compose services directly under services:", () => {
    const text = [
      "name: shop",
      "services:",
      "  # the database",
      "  db:",
      "    image: postgres:16",
      "    environment:",
      "      POSTGRES_PASSWORD: x",
      '  "api":',
      "    build: .",
      "    depends_on:",
      "      - db",
      "volumes:",
      "  pgdata:",
    ].join("\n");
    expect(composeTargets(text)).toEqual([
      { kind: "composeAll", line: 1 },
      { kind: "composeService", line: 3, service: "db" },
      { kind: "composeService", line: 7, service: "api" },
    ]);
    expect(composeTargets("version: '3'\n")).toEqual([]);
  });

  it("builds each FROM stage", () => {
    const text =
      "FROM node:22 AS build\nRUN npm ci\nFROM --platform=linux/amd64 nginx:1.27\nCOPY --from=build /app /usr/share/nginx/html\n";
    expect(dockerfileTargets(text)).toEqual([
      { kind: "build", line: 0, stage: "build", last: false },
      { kind: "build", line: 2, stage: null, last: true },
    ]);
    expect(fileTargets("/p/README.md", text)).toEqual([]);
  });

  describe("Dockerfile instructions over several lines", () => {
    /** `line:stage` of every target; the last one ends in `!`. */
    const stages = (...lines: string[]) =>
      dockerfileTargets(lines.join("\n")).map(
        (t) => t.kind === "build" && `${t.line}:${t.stage ?? ""}${t.last ? "!" : ""}`,
      );

    it("reads a FROM continued on the next line", () => {
      expect(stages("FROM --platform=$BUILDPLATFORM \\", "  golang:1.27 AS build", "FROM alpine")).toEqual([
        "0:build",
        "2:!",
      ]);
      expect(stages("FROM golang \\  ", "# the toolchain", "", "  AS build", "FROM alpine")).toEqual([
        "0:build",
        "4:!",
      ]);
      expect(stages("FROM golang \\\r", "  AS build\r", "FROM alpine\r")).toEqual(["0:build", "2:!"]);
    });

    it("ignores a FROM that continues another instruction", () => {
      expect(stages("FROM a AS build", "RUN echo \\", "FROM x", "FROM b")).toEqual(["0:build", "3:!"]);
      expect(stages("FROM a AS build", "# note \\", "FROM b")).toEqual(["0:build", "2:!"]);
      expect(stages("FROM a AS build", "RUN echo \\\\", "FROM b")).toEqual(["0:build", "2:!"]);
    });

    it("follows the escape directive", () => {
      expect(stages("# escape=`", "FROM a `", " AS build", "RUN dir C:\\", "FROM b")).toEqual(["1:build", "4:!"]);
      expect(stages("# syntax=docker/dockerfile:1", "# Escape = `", "FROM a `", " AS build")).toEqual(["2:build!"]);
      expect(stages(" # escape=`", "FROM a `", " AS build")).toEqual(["1:build!"]);
      expect(stages("# version=1.0", "# escape=`", "FROM a \\", " AS build")).toEqual(["2:build!"]);
      expect(stages("# escape=`", "FROM a", "RUN cat <<EOF & dir C:\\", "FROM x", "EOF", "FROM b")).toEqual([
        "1:",
        "5:!",
      ]);
      expect(stages("# a comment", "# escape=`", "FROM a \\", " AS build")).toEqual(["2:build!"]);
    });

    it("ignores a FROM in a heredoc", () => {
      expect(stages("FROM a AS build", "RUN psql <<SQL", "SELECT *", "FROM users", "SQL", "FROM b")).toEqual([
        "0:build",
        "5:!",
      ]);
      expect(stages("FROM a", "RUN <<-'EOF' cat", "FROM x", "\tEOF", "FROM b AS last")).toEqual(["0:", "4:last!"]);
      expect(stages("FROM a", 'COPY <<one <<"two" /dir/', "FROM x", "one", "FROM y", "two", "FROM b")).toEqual([
        "0:",
        "6:!",
      ]);
      expect(stages("FROM a", "RUN psql \\", "  <<SQL", "FROM users", "SQL", "FROM b")).toEqual(["0:", "5:!"]);
      expect(stages("FROM a", "RUN cat << EOF", "FROM x", "EOF", "FROM b")).toEqual(["0:", "4:!"]);
      expect(stages("FROM a", "ONBUILD RUN <<EOF", "FROM x", "EOF", "FROM b")).toEqual(["0:", "4:!"]);
    });

    it("keeps the stages after text that only looks like a heredoc", () => {
      expect(stages("FROM a", 'RUN echo "<<EOF"', "FROM b", "EOF")).toEqual(["0:", "2:!"]);
      expect(stages("FROM a", "RUN cat <<<EOF", "FROM b", "EOF", "<EOF")).toEqual(["0:", "2:!"]);
      expect(stages("FROM a", "CMD cat <<EOF", "FROM b", "EOF")).toEqual(["0:", "2:!"]);
      expect(stages("FROM a", "RUN cat <<EOF", "FROM b")).toEqual(["0:", "2:!"]);
      expect(stages("FROM a", "RUN cat <<''", "FROM b", "")).toEqual(["0:", "2:!"]);
      expect(stages("FROM a", "RUN make # don't use <<EOF", "FROM b", "RUN cat <<EOF", "EOF")).toEqual(["0:", "2:!"]);
    });
  });

  it("creates Dockerfile and Docker Compose run configurations", () => {
    expect(imageTag("/work/My App/Dockerfile")).toBe("my-app:latest");
    const [stage] = gutterActions(
      { kind: "build", line: 0, stage: "build", last: false },
      "/work/app/docker/Dockerfile",
      "/work/app",
    );
    expect(stage!.title).toBe("Build Stage 'build'");
    expect(stage!.config).toMatchObject({
      kind: DOCKERFILE,
      cwd: null,
      params: { dockerfile: "docker/Dockerfile", target: "build" },
    });
    expect(stage!.config.command).toBe("docker build -f docker/Dockerfile -t docker:latest --target build docker");
    expect(stage!.config.stopCommand).toBeUndefined();

    const [run, buildOnly] = gutterActions(
      { kind: "build", line: 4, stage: null, last: true },
      "/work/app/Dockerfile",
      "/work/app",
    );
    expect(run!.title).toBe("Run 'Dockerfile'");
    expect(run!.config.command).toBe(
      "docker build -f Dockerfile -t app:latest . && (docker rm -f app >/dev/null 2>&1; docker run -d --name app app:latest)",
    );
    expect(run!.config.stopCommand).toBeUndefined();
    expect(buildOnly!.title).toBe("Build Image 'app:latest'");

    const [up] = gutterActions(
      { kind: "composeService", line: 3, service: "db" },
      "/work/app/compose.yaml",
      "/work/app",
    );
    expect(up!.config).toMatchObject({
      id: "docker:compose:compose.yaml:db",
      kind: DOCKER_COMPOSE,
      command: "docker compose -f compose.yaml up db",
      stopCommand: "docker compose -f compose.yaml down",
    });
  });

  it("builds container command lines from the form", () => {
    const image = dockerImageType.commandLine({
      image: "postgres:16",
      pull: "true",
      ports: "5432:5432, 9187:9187",
      volumes: "pg data:/var/lib/postgresql/data",
      containerEnv: "POSTGRES_PASSWORD=it's; A=b",
      runOptions: "--network host",
      command: "postgres -c fsync=off",
      detach: "false",
    })!;
    expect(image.command).toBe(
      "(docker rm -f postgres >/dev/null 2>&1; docker run --name postgres --pull always -p 5432:5432 -p 9187:9187 " +
        "-v 'pg data:/var/lib/postgresql/data' -e 'POSTGRES_PASSWORD=it'\\''s' -e A=b --network host postgres:16 postgres -c fsync=off)",
    );
    expect(image.stop).toBe("docker stop postgres");
    expect(containerName({ containerName: " web " }, "x")).toBe("web");
    expect(containerName({}, "ghcr.io/org/my-app@sha256:abc")).toBe("my-app");
    const detached = dockerComposeType.commandLine({
      files: "a.yml; b.yml",
      project: "demo",
      detach: "true",
      build: "true",
    })!;
    expect(detached).toMatchObject({ command: "docker compose -f a.yml -f b.yml -p demo up -d --build", stop: null });
    expect(shellQuote('a "b"', true)).toBe('"a "\\^""b"\\^"');
    expect(shellQuote('echo "hello world"', true)).toBe('"echo "\\^""hello world"\\^"');
    expect(shellQuote("DIR=C:\\my dir\\", true)).toBe('"DIR=C:\\my dir\\\\"');
    expect(shellQuote("FOO=%PATH%", true)).toBe('"FOO="^%"PATH"^%');
    expect(shellQuote("", true)).toBe('""');
  });
});

describe("phase 1: filters, cross-references and dashboard parsers", () => {
  const richSnapshot: DockerSnapshot = {
    ...snapshot,
    containers: [
      {
        ...container("web", "exited"),
        image: "nginx:1.27",
        ports: "0.0.0.0:8080->80/tcp",
        mounts: [],
        networks: ["bridge"],
      },
      {
        ...container("shop-db-1", "running", "shop", "db"),
        image: "postgres:16",
        ports: "127.0.0.1:5432->5432/tcp",
        mounts: ["shop_pgdata"],
        networks: ["shop_default"],
      },
      {
        ...container("shop-api-1", "exited", "shop", "api"),
        image: "postgres:16",
        mounts: [],
        networks: ["shop_default"],
      },
    ],
    images: [
      { id: "sha256:1111111111112222", repository: "postgres", tag: "16", size: "431MB", createdSince: "7 weeks ago" },
      {
        id: "sha256:1111111111112222",
        repository: "postgres",
        tag: "latest",
        size: "431MB",
        createdSince: "7 weeks ago",
      },
      {
        id: "sha256:aaaaaaaaaaaa0000",
        repository: "<none>",
        tag: "<none>",
        size: "120MB",
        createdSince: "4 weeks ago",
      },
    ],
    volumes: [
      {
        name: "shop_pgdata",
        driver: "local",
        mountpoint: "/var/lib/docker/volumes/shop_pgdata/_data",
        composeProject: "shop",
      },
    ],
    networks: [{ id: "net-1", name: "shop_default", driver: "bridge", scope: "local", composeProject: "shop" }],
  };

  it("filters stopped containers and untagged images when toggled off", () => {
    const filtered = childrenOf(richSnapshot, { showStoppedContainers: false, showUntaggedImages: false });
    const [docker] = rootNodes();
    const groups = filtered(docker!)!;
    expect(groups.map(nodeLabel)).toEqual([
      "Docker-compose: shop",
      "Dev Containers",
      "Containers",
      "Images",
      "Networks",
      "Volumes",
    ]);
    const shopChildren = filtered(groups[0]!)!;
    expect(shopChildren.map(nodeLabel)).toEqual(["db"]);
    expect(nodeDetail(groups[2]!)).toBeUndefined();
    expect(nodeDetail(groups[3]!)).toBe("2");
    const imageNodes = filtered(groups[3]!)!;
    expect(imageNodes.map(nodeLabel)).toEqual(["postgres:16", "postgres:latest"]);
    // Both tags share one image id; the tree needs distinct keys for them.
    expect(new Set(imageNodes.map((n) => n.key)).size).toBe(imageNodes.length);
    expect(isUntaggedImage(richSnapshot.images[2]!)).toBe(true);
    expect(isUntaggedImage(richSnapshot.images[0]!)).toBe(false);

    setDockerFilters({ showStoppedContainers: false });
    expect(useServices.getState().filters.showStoppedContainers).toBe(false);
    setDockerFilters({ showStoppedContainers: true, showUntaggedImages: true });
  });

  it("cross-references images, volumes and networks with containers", () => {
    const pg = richSnapshot.images[0]!;
    expect(containersUsingImage(richSnapshot, pg).map((c) => c.name)).toEqual(["shop-db-1", "shop-api-1"]);
    expect(imageTagsForId(richSnapshot, pg)).toEqual(["postgres:16", "postgres:latest"]);
    expect(findImageForContainer(richSnapshot, richSnapshot.containers[1]!)?.id).toBe(pg.id);
    expect(containersUsingVolume(richSnapshot, richSnapshot.volumes[0]!).map((c) => c.name)).toEqual(["shop-db-1"]);
    expect(containersInNetwork(richSnapshot, richSnapshot.networks[0]!).map((c) => c.name)).toEqual([
      "shop-db-1",
      "shop-api-1",
    ]);

    const anonHex = "37cc33a7d603260a82a378d7d3eeb835b748b5712614e2e5b4a3d6572f5e1e71";
    const snapWithComposeVolumes: DockerSnapshot = {
      ...richSnapshot,
      volumes: [
        {
          name: "shop_redis",
          driver: "local",
          mountpoint: "/var/lib/docker/volumes/shop_redis/_data",
          composeProject: "shop",
          labels: { "com.docker.compose.project": "shop", "com.docker.compose.volume": "redis" },
        },
        ...richSnapshot.volumes,
        {
          name: anonHex,
          driver: "local",
          mountpoint: `/var/lib/docker/volumes/${anonHex}/_data`,
          composeProject: "shop",
          labels: { "com.docker.volume.anonymous": "" },
        },
        {
          name: anonHex.replace(/^37/, "aa"),
          driver: "local",
          mountpoint: "/var/lib/docker/volumes/legacy/_data",
          composeProject: "shop",
        },
        {
          name: "other_data",
          driver: "local",
          mountpoint: "/var/lib/docker/volumes/other_data/_data",
          composeProject: "other",
          labels: { "com.docker.compose.project": "other", "com.docker.compose.volume": "data" },
        },
        {
          name: "standalone_vol",
          driver: "local",
          mountpoint: "/var/lib/docker/volumes/standalone_vol/_data",
          composeProject: null,
        },
      ],
    };
    expect(isAnonymousVolume(snapWithComposeVolumes.volumes[0]!)).toBe(false);
    expect(isAnonymousVolume(snapWithComposeVolumes.volumes[2]!)).toBe(true);
    expect(isAnonymousVolume(snapWithComposeVolumes.volumes[3]!)).toBe(true);
    expect(volumesInComposeProject(snapWithComposeVolumes, "shop").map((v) => v.name)).toEqual([
      "shop_pgdata",
      "shop_redis",
    ]);
    expect(volumesInComposeProject(snapWithComposeVolumes, "missing")).toEqual([]);
  });

  it("parses units, usage pairs, timestamps, ports, layers and inspect payloads", () => {
    expect(unitsToBytes("50MiB")).toBe(50 * 1024 * 1024);
    expect(unitsToBytes("431MB")).toBe(431 * 1000 * 1000);
    expect(bytesToUnits(50 * 1024 * 1024)).toBe("50.0 MiB");
    expect(parsePercent("12.5%")).toBe(12.5);
    const pair = parseUsagePair("512MiB / 2GiB");
    expect(pair.percent).toBeCloseTo(25, 1);

    const formatted = formatCreatedDetailed("2026-10-01T15:00:00Z", Date.parse("2026-10-03T17:00:00Z"), "UTC");
    expect(formatted).toContain("2d 2h ago");
    expect(formatted).toContain("2026-10-01 15:00:00");
    const localFormatted = formatCreatedDetailed("2026-10-01T15:00:00Z", Date.parse("2026-10-03T17:00:00Z"));
    expect(localFormatted).toContain("2d 2h ago");

    const ports = parsePortMappings("0.0.0.0:8080->80/tcp, 5432/tcp");
    expect(ports).toEqual([
      {
        hostIp: "0.0.0.0",
        hostPort: "8080",
        containerPort: "80",
        protocol: "tcp",
        url: "http://localhost:8080",
        label: "0.0.0.0:8080 -> 80/tcp",
      },
      {
        hostIp: "",
        hostPort: null,
        containerPort: "5432",
        protocol: "tcp",
        url: null,
        label: "5432/tcp",
      },
    ]);

    expect(splitLayerInstruction('/bin/sh -c #(nop)  CMD ["postgres"]')).toEqual({
      instruction: "CMD",
      args: '["postgres"]',
    });
    expect(splitLayerInstruction("RUN /bin/sh -c apt-get update # buildkit")).toEqual({
      instruction: "RUN",
      args: "/bin/sh -c apt-get update",
    });

    const cInspect = parseContainerInspect(
      JSON.stringify([
        {
          Created: "2026-10-01T15:00:00Z",
          Image: "sha256:1111",
          State: { Pid: 4321, ExitCode: 0, StartedAt: "2026-10-01T15:00:01Z", Health: { Status: "healthy" } },
          Config: {
            User: "postgres",
            WorkingDir: "/var/lib/postgresql",
            Entrypoint: ["docker-entrypoint.sh"],
            Cmd: ["postgres"],
            Env: ["POSTGRES_DB=shop", "PGDATA=/var/lib/postgresql/data"],
            Labels: { "com.docker.compose.project": "shop" },
          },
          HostConfig: { RestartPolicy: { Name: "unless-stopped", MaximumRetryCount: 0 } },
          Mounts: [
            {
              Type: "volume",
              Name: "shop_pgdata",
              Source: "/var/lib/docker/volumes/shop_pgdata/_data",
              Destination: "/var/lib/postgresql/data",
              Mode: "z",
              RW: true,
            },
          ],
          NetworkSettings: {
            Ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "5432" }] },
            Networks: { shop_default: { IPAddress: "172.18.0.2", Gateway: "172.18.0.1" } },
          },
        },
      ]),
    )!;
    expect(cInspect.pid).toBe(4321);
    expect(cInspect.healthStatus).toBe("healthy");
    expect(cInspect.restartPolicy).toBe("unless-stopped");
    expect(cInspect.env).toEqual([
      ["POSTGRES_DB", "shop"],
      ["PGDATA", "/var/lib/postgresql/data"],
    ]);
    expect(cInspect.mounts[0]!.name).toBe("shop_pgdata");
    expect(cInspect.ports[0]!.url).toBe("http://127.0.0.1:5432");
    expect(cInspect.networks[0]!.ipAddress).toBe("172.18.0.2");

    const iInspect = parseImageInspect(
      JSON.stringify({
        Created: "2026-09-01T08:00:00Z",
        Size: 451936256,
        Architecture: "arm64",
        Os: "linux",
        RepoTags: ["postgres:16"],
        Config: {
          ExposedPorts: { "5432/tcp": {} },
          Entrypoint: ["docker-entrypoint.sh"],
          Cmd: ["postgres"],
          Env: ["PATH=/usr/local/bin"],
        },
      }),
    )!;
    expect(iInspect.os).toBe("linux");
    expect(iInspect.architecture).toBe("arm64");
    expect(iInspect.exposedPorts).toEqual(["5432/tcp"]);

    const nInspect = parseNetworkInspect(
      JSON.stringify({
        Created: "2026-10-01T09:00:00Z",
        IPAM: { Config: [{ Subnet: "172.18.0.0/16", Gateway: "172.18.0.1" }] },
        Containers: { c1: { Name: "shop-db-1", IPv4Address: "172.18.0.2/16" } },
      }),
    )!;
    expect(nInspect.ipamConfigs[0]!.subnet).toBe("172.18.0.0/16");
    expect(nInspect.containers[0]!.name).toBe("shop-db-1");
  });
});

describe("docker compose detection and targets", () => {
  const playgroundCompose = [
    "# StarRocks local development environment",
    'version: "3.9"',
    "",
    "networks:",
    "  playground-network:",
    "    driver: bridge",
    "",
    "services:",
    "  starrocks:",
    "    container_name: starrocks",
    "    hostname: starrocks.local.com",
    "    po",
    "    image: starrocks/allin1-ubuntu:3.3.10",
    "    restart: unless-stopped",
    "    ports:",
    '      - "8030:8030"',
    "    healthcheck:",
    "      test: 'mysql -uroot'",
    "      interval: 10s",
    "      timeout: 5s",
    "      retries: 3",
    "    networks:",
    "      playground-network:",
    "",
    "  minio:",
    "    container_name: minio",
    "    image: minio/minio:latest",
    "    depends_on:",
    "      - starrocks",
  ].join("\n");

  it.each(["composeprod.yml", "mycompose.yaml", "team compose-dev.yml", "docker-compose.override.yaml"])(
    "recognises the Compose filename %s in detection and icons",
    (name) => {
      expect(isComposeFile(`/p/${name}`)).toBe(true);
      expect(fileIconName(name, `/p/${name}`)).toBe("file-docker");
    },
  );

  it.each([
    ["Kubernetes", "apiVersion: v1\nkind: Service\nservices:\n  web:\n    image: nginx\n"],
    ["OpenAPI", "openapi: 3.0.0\nservices:\n  web:\n    image: nginx\n"],
    ["Swagger", "swagger: '2.0'\nservices:\n  web:\n    image: nginx\n"],
    ["GitHub Actions", "on: push\njobs:\n  build:\n    services:\n      db:\n        image: postgres\n"],
    [
      "Ansible",
      "- hosts: all\n  tasks:\n    - name: Start services\n      services:\n        web:\n          image: nginx\n",
    ],
    ["Helm values", "name: shop\nreplicaCount: 1\nservices:\n  web:\n    image: nginx\n"],
    ["mkdocs", "site_name: Docs\nservices:\n  search:\n    image: example\n"],
    ["unrelated service list", "name: catalog\nservices:\n  web:\n    url: https://example.test\n"],
    ["embedded Compose example", "example: |\n  services:\n    web:\n      image: nginx\n"],
  ])("does not content-detect %s as Compose", (_name, content) => {
    expect(isComposeContent(content)).toBe(false);
    expect(fileTargets("/p/stack.yaml", content)).toEqual([]);
  });

  it("bounds content scanning by characters and lines", () => {
    expect(isComposeContent(`#${" ".repeat(70_000)}\nservices:\n  web:\n    image: nginx\n`)).toBe(false);
    expect(isComposeContent(`${"# comment\n".repeat(600)}services:\n  web:\n    image: nginx\n`)).toBe(false);
  });

  it("does not add run markers to extension or merge keys", () => {
    expect(
      composeTargets("services:\n  x-defaults:\n    image: nginx\n  <<: *services\n  web:\n    image: nginx\n"),
    ).toEqual([
      { kind: "composeAll", line: 0 },
      { kind: "composeService", line: 4, service: "web" },
    ]);
  });

  it("adds markers for services using aliases and inline mappings", () => {
    expect(composeTargets("services:\n  api: *defaults\n  db: {image: postgres}\n")).toEqual([
      { kind: "composeAll", line: 0 },
      { kind: "composeService", line: 1, service: "api" },
      { kind: "composeService", line: 2, service: "db" },
    ]);
  });

  it("recognises service names beginning with an underscore", () => {
    const content = "services:\n  _worker:\n    image: busybox\n";
    expect(isComposeContent(content)).toBe(true);
    expect(fileTargets("/p/stack.yml", content)).toEqual([
      { kind: "composeAll", line: 0 },
      { kind: "composeService", line: 1, service: "_worker" },
    ]);
  });

  it("detects compose files by name and content, and respects Keep / Not a Compose file overrides", () => {
    expect(isComposeFile("/git/gocommon/docker/playground-compose.yml")).toBe(true);
    expect(fileIconName("playground-compose.yml", "/git/gocommon/docker/playground-compose.yml")).toBe("file-docker");
    expect(isComposeContent(playgroundCompose)).toBe(true);
    expect(isComposeFile("/git/gocommon/docker/custom-stack.yml", playgroundCompose)).toBe(true);
    expect(isComposeContent("apiVersion: v1\nkind: Service\nmetadata:\n  name: my-svc\n")).toBe(false);

    const path = "/git/gocommon/docker/playground-compose.yml";
    expect(isAutoDetectedComposeFile(path, playgroundCompose)).toBe(false);
    expect(isAutoDetectedComposeFile("/p/stack.yml", playgroundCompose)).toBe(true);

    useComposeFiles.setState({ overrides: { [path]: "excluded" } });
    expect(isComposeFile(path, playgroundCompose)).toBe(false);
    expect(composeFileIcon("playground-compose.yml", path)).toBe("file-yaml");
    expect(fileTargets(path, playgroundCompose)).toEqual([]);

    useComposeFiles.setState({ overrides: { [path]: "kept" } });
    expect(isComposeFile(path)).toBe(true);
    expect(isAutoDetectedComposeFile(path, playgroundCompose)).toBe(false);
    expect(composeFileIcon("playground-compose.yml", path)).toBe("file-docker");
    useComposeFiles.setState({ overrides: {} });
  });

  it("locates compose targets per line and enclosing service at caret", () => {
    const targets = fileTargets("/git/gocommon/docker/playground-compose.yml", playgroundCompose);
    expect(targets).toEqual([
      { kind: "composeAll", line: 7 },
      { kind: "composeService", line: 8, service: "starrocks" },
      { kind: "composeService", line: 24, service: "minio" },
    ]);
    expect(composeTargetAtLine(playgroundCompose, 7)).toEqual({ kind: "composeAll", line: 7 });
    expect(composeTargetAtLine(playgroundCompose, 11)).toEqual({
      kind: "composeService",
      line: 8,
      service: "starrocks",
    });
    expect(composeTargetAtLine(playgroundCompose, 26)).toEqual({
      kind: "composeService",
      line: 24,
      service: "minio",
    });
  });

  it("completes and resolves internal service, network, volume, config and secret references", () => {
    const depPos = playgroundCompose.indexOf("      - starrocks") + "      - star".length;
    const depRes = composeCompletionsAt(playgroundCompose, depPos, false)!;
    expect(depRes.options.map((o) => o.label)).toEqual(["starrocks"]);

    const netPos = playgroundCompose.indexOf("      playground-network:") + "      play".length;
    const netRes = composeCompletionsAt(playgroundCompose, netPos, false)!;
    expect(netRes.options.map((o) => o.label)).toContain("playground-network");

    const state = EditorState.create({ doc: playgroundCompose });
    const model = parseComposeDocument(playgroundCompose);
    expect([...model.services.keys()]).toEqual(["starrocks", "minio"]);
    expect([...model.networks.keys()]).toEqual(["playground-network"]);

    const netRefOffset = playgroundCompose.indexOf("      playground-network:") + 8;
    const netDecl = resolveComposeReferenceAt(state, netRefOffset);
    expect(netDecl?.name).toBe("playground-network");
    expect(netDecl?.line).toBe(4);

    const svcRefOffset = playgroundCompose.indexOf("      - starrocks") + 10;
    const svcDecl = resolveComposeReferenceAt(state, svcRefOffset);
    expect(svcDecl?.name).toBe("starrocks");
    expect(svcDecl?.line).toBe(8);
  });

  describe("inline lists and quoted items", () => {
    /** Compose file whose `web` service has `body`, with `|` marking the caret. */
    const at = (body: string) => {
      const marked = [
        "services:",
        "  db:",
        "    image: postgres",
        "  cache:",
        "    image: redis",
        "  web:",
        "    image: nginx",
        body,
        "networks:",
        "  front:",
        "volumes:",
        "  data:",
        "secrets:",
        "  token:",
        "configs:",
        "  site:",
        "",
      ].join("\n");
      const pos = marked.indexOf("|");
      return { text: marked.replace("|", ""), pos };
    };
    const labels = (body: string, explicit = false) => {
      const { text, pos } = at(body);
      return composeCompletionsAt(text, pos, explicit)?.options.map((o) => o.label) ?? null;
    };
    const target = (body: string) => {
      const { text, pos } = at(body);
      return resolveComposeReferenceAt(EditorState.create({ doc: text }), pos)?.name ?? null;
    };

    it.each([
      ["one line", "    depends_on: [d|]", ["db", "cache"]],
      ["unclosed list", "    depends_on: [d|", ["db", "cache"]],
      ["later item", "    depends_on: [db, c|]", ["db", "cache"]],
      ["after a quoted comma", '    links: ["db:a,b", c|]', ["db", "cache"]],
      ["quoted inline item", '    depends_on: ["d|"]', ["db", "cache"]],
      ["several lines", "    depends_on: [\n      db, # first\n      c|\n    ]", ["db", "cache"]],
      ["list opened on the next line of a CRLF file", "    depends_on: [\r\n      c|\r\n    ]", ["db", "cache"]],
      ["quoted sequence item", '    depends_on:\n      - "d|"', ["db", "cache"]],
      ["single-quoted sequence item", "    depends_on:\n      - 'd|'", ["db", "cache"]],
      ["volumes_from", "    volumes_from: [d|]", ["db", "cache"]],
      ["networks", "    networks: [f|]", ["front", "default"]],
      ["volumes", "    volumes: [d|]", ["data"]],
      ["secrets", "    secrets: [t|]", ["token"]],
      ["configs", "    configs: [s|]", ["site"]],
    ])("completes references: %s", (_, body, expected) => {
      expect(labels(body)).toEqual(expected);
    });

    it("replaces only the name inside the quotes", () => {
      const { text, pos } = at('    depends_on: ["d|b"]');
      const res = composeCompletionsAt(text, pos, false)!;
      expect(text.slice(res.from, res.to)).toBe("db");
    });

    it("completes an item on its own line as a name, not a mapping key", () => {
      const { text, pos } = at("    depends_on: [\n      d|\n    ]");
      expect(composeCompletionsAt(text, pos, false)!.options.map((o) => o.type)).toEqual(["constant", "constant"]);
    });

    it.each(["    volumes: [d|ata:/x]", '    volumes: ["d|ata:/x"]', "    volumes:\n      - d|ata:/x"])(
      "keeps the volume's own colon: %j",
      (body) => {
        const { text, pos } = at(body);
        const view = new EditorView({ state: EditorState.create({ doc: text }) });
        const res = composeCompletionsAt(text, pos, true)!;
        const option = res.options[0]!;
        (option.apply as (v: EditorView, c: typeof option, from: number, to: number) => void)(
          view,
          option,
          res.from,
          res.to!,
        );
        expect(view.state.doc.toString()).toBe(text);
        view.destroy();
      },
    );

    it("opens on an empty item only when asked", () => {
      expect(labels("    depends_on: [|]")).toBeNull();
      expect(labels("    depends_on: [|]", true)).toEqual(["db", "cache"]);
    });

    it.each([
      ["a list that holds no references", '    command: ["d|"]'],
      ["after the list", "    depends_on: [db] d|"],
      ["the path of a volume", "    volumes: [data:/d|]"],
      ["a list nested deeper", "    build:\n      networks: [f|]"],
      ["a key after a closed list", "    depends_on: [db]\n    d|"],
      ["a mapping inside a list", "    volumes: [{d|}]"],
    ])("offers nothing for %s", (_, body) => {
      expect(labels(body)).toBeNull();
    });

    it.each([
      ["first item", "    depends_on: [d|b, cache]", "db"],
      ["item at its end", "    depends_on: [db, cache|]", "cache"],
      ["quoted item", '    depends_on: ["ca|che"]', "cache"],
      ["several lines", "    depends_on: [\n      db,\n      ca|che,\n    ]", "cache"],
      ["network", "    networks: [fr|ont]", "front"],
      ["volume", "    volumes: [da|ta:/var/lib]", "data"],
    ])("goes to the declaration: %s", (_, body, name) => {
      expect(target(body)).toBe(name);
    });

    it("goes nowhere from the key, an unknown name or a list without references", () => {
      expect(target("    depends|_on: [db]")).toBeNull();
      expect(target("    depends_on: [mis|sing]")).toBeNull();
      expect(target('    command: ["d|b"]')).toBeNull();
    });

    it("goes nowhere from a host directory or a link's alias", () => {
      expect(target('    volumes: ["./da|ta:/x"]')).toBeNull();
      expect(target("    volumes: [data:/da|ta]")).toBeNull();
      expect(target('    links: ["db:ca|che"]')).toBeNull();
    });

    it.each([
      ["a service", "    depends_on:\n      - d|b", "db"],
      ["a quoted service", '    depends_on:\n      - "d|b"', "db"],
      ["a list level with its key", "    depends_on:\n    - d|b", "db"],
      ["a service with a condition", "    depends_on:\n      d|b:\n        condition: service_healthy", "db"],
      ["a quoted key", '    depends_on:\n      "d|b":\n        condition: service_healthy', "db"],
      ["a key without its colon yet", "    networks:\n      fr|ont", "front"],
      ["a link with an alias", "    links:\n      - d|b:cache", "db"],
      ["volumes_from with a mode", "    volumes_from:\n      - d|b:ro", "db"],
      ["a volume", "    volumes:\n      - da|ta:/data", "data"],
      ["a quoted volume", "    volumes:\n      - 'da|ta:/data'", "data"],
      ["a source", "    volumes:\n      - type: volume\n        source: da|ta\n        target: /data", "data"],
      ["a source that comes first", '    volumes:\n      - source: "da|ta"\n        target: /data', "data"],
      ["a source in braces", "    volumes:\n      - { type: volume, source: da|ta, target: /data }", "data"],
      ["a source in braces over lines", "    volumes:\n      - { type: volume,\n          source: da|ta }", "data"],
      ["a secret's source", "    secrets:\n      - source: tok|en\n        target: key", "token"],
      ["a config with a comment", "    configs:\n      - si|te # front page", "site"],
      ["an extended service", "    extends:\n      service: d|b", "db"],
      ["a list below its key", "    volumes:\n      [\n        da|ta:/data,\n      ]", "data"],
      ["a list on one line below its key", "    depends_on:\n      [db, ca|che]", "cache"],
      ["braces below the key", "    networks:\n      { default: {}, fr|ont: {} }", "front"],
      ["a source written as JSON", '    volumes:\n      - {"type":"volume","source":"da|ta","target":"/data"}', "data"],
      ["an anchored source", "    volumes:\n      - type: volume\n        source: &vol da|ta", "data"],
      ["an anchored item", "    networks:\n      - &net fr|ont", "front"],
      ["a quoted extended service", "    extends:\n      service: 'd|b'", "db"],
    ])("goes from a block to the declaration: %s", (_, body, name) => {
      expect(target(body)).toBe(name);
    });

    it.each([
      ["a host directory", "    volumes:\n      - ./da|ta:/x"],
      ["a folder below a plain name", "    volumes:\n      - da|ta/sub:/x"],
      ["a quoted host directory", '    volumes:\n      - "./da|ta:/x"'],
      ["a container path", "    volumes:\n      - data:/da|ta"],
      ["a name with a variable in it", "    volumes:\n      - da|ta${SUFFIX}:/x"],
      ["a link's alias", "    links:\n      - db:ca|che"],
      ["a mount's target", "    volumes:\n      - type: volume\n        source: data\n        target: /da|ta"],
      ["a mount option", "    volumes:\n      - ./x:/x:ro,da|ta"],
      ["a host directory with a space", "    volumes:\n      - ./my da|ta:/x"],
      ["a variable", "    volumes:\n      - ${da|ta}:/x"],
      ["a bind mount's folder", "    volumes:\n      - type: bind\n        source: ./da|ta"],
      ["a secret's target", "    secrets:\n      - source: token\n        target: tok|en"],
      ["a target in braces", "    volumes:\n      - { source: data, target: /da|ta }"],
      ["the value of a network", "    networks:\n      front: da|ta"],
      ["a network's inline alias", "    networks:\n      default: { aliases: [fr|ont] }"],
      ["a service of another file", "    extends:\n      file: common.yaml\n      service: d|b"],
      ["a service of a file named below it", "    extends:\n      service: d|b\n      file: common.yaml"],
    ])("goes nowhere from a block's %s", (_, body) => {
      expect(target(body)).toBeNull();
    });
  });
});

describe("formatDockerCommand", () => {
  it("returns null when entrypoint, cmd, and fallback are empty", () => {
    expect(formatDockerCommand([], [])).toBeNull();
    expect(formatDockerCommand([], [], "   \n  ")).toBeNull();
  });

  it("keeps simple single-line entrypoint and cmd compact on one line", () => {
    const formatted = formatDockerCommand(["docker-entrypoint.sh"], ["postgres", "-c", "max_connections=200"]);
    expect(formatted).toEqual({
      preview: "docker-entrypoint.sh postgres -c max_connections=200",
      entrypoint: "docker-entrypoint.sh",
      args: "postgres -c max_connections=200",
      fullText: "docker-entrypoint.sh postgres -c max_connections=200",
      copyText: "docker-entrypoint.sh postgres -c max_connections=200",
      lineCount: 1,
    });
  });

  it("separates multi-line shell entrypoints from command arguments and builds a single-line preview", () => {
    const script = [
      "mkdir -p /persist/slots",
      "while true; do",
      "  if flock -n 99; then break; fi",
      "done",
      'exec /entrypoint.sh "$@"',
      "",
    ].join("\n");
    const formatted = formatDockerCommand(
      ["/bin/bash", "-ec", script, "--"],
      ["./bin/Runner.Listener", "run", "--startuptype", "service"],
    )!;

    expect(formatted.preview).toBe(
      "/bin/bash -ec 'mkdir -p /persist/slots ↵ while true; do ↵ if flock -n 99; then break; fi ↵ done ↵ exec /entrypoint.sh \"$@\"' -- ./bin/Runner.Listener run --startuptype service",
    );
    expect(formatted.entrypoint).toBe(
      [
        "/bin/bash -ec '",
        "mkdir -p /persist/slots",
        "while true; do",
        "  if flock -n 99; then break; fi",
        "done",
        'exec /entrypoint.sh "$@"',
        "' --",
      ].join("\n"),
    );
    expect(formatted.args).toBe("./bin/Runner.Listener run --startuptype service");
    expect(formatted.lineCount).toBe(7);
    expect(formatted.copyText).toBe(`${formatted.entrypoint} ${formatted.args}`);
  });

  it("quotes empty tokens and embedded single quotes and handles multi-line fallback strings", () => {
    const quoted = formatDockerCommand(["sh", "-c", "echo 'hi'", ""], [])!;
    expect(quoted.entrypoint).toBe("sh -c 'echo '\\''hi'\\''' ''");
    expect(quoted.args).toBe("");
    expect(quoted.lineCount).toBe(1);

    const fallback = formatDockerCommand([], [], "set -e\r\n  npm start\r\n")!;
    expect(fallback.preview).toBe("set -e ↵ npm start");
    expect(fallback.fullText).toBe("set -e\n  npm start");
    expect(fallback.lineCount).toBe(2);
  });
});

describe("composeSource", () => {
  it("resolves absolute, relative, Windows, and default Compose file paths", () => {
    expect(hasComposeSource({ composeProject: "shop", composeWorkingDir: "/work/shop", composeFiles: [] })).toBe(true);
    expect(hasComposeSource({ composeProject: null, composeWorkingDir: null, composeFiles: [] })).toBe(false);

    expect(
      resolveComposeFilePaths(["./compose.yaml", "/work/shop/compose.override.yaml", "compose.yaml"], "/work/shop/"),
    ).toEqual(["/work/shop/compose.yaml", "/work/shop/compose.override.yaml"]);

    expect(resolveComposeFilePaths(["docker\\compose.yml"], null, "C:\\repo")).toEqual(["C:/repo/docker/compose.yml"]);

    expect(resolveComposeFilePaths([], "/work/shop")).toEqual([
      "/work/shop/compose.yaml",
      "/work/shop/compose.yml",
      "/work/shop/docker-compose.yaml",
      "/work/shop/docker-compose.yml",
    ]);
  });

  it("locates inline commands, block scalars, block sequences, entrypoints, and service fallbacks", () => {
    const compose = [
      "services:",
      "  postgres:",
      "    image: postgres:16",
      "  github-runner:",
      "    image: myoung34/github-runner:latest",
      "    entrypoint:",
      "      - /bin/bash",
      "      - -ec",
      "      - |",
      "        mkdir -p /persist/slots",
      '    command: ["./bin/Runner.Listener", "run", "--startuptype", "service"]',
      "  worker:",
      "    image: python:3.12",
      "    entrypoint: |",
      "      # Initialize worker environment",
      "      python -m app.worker",
      "  compact-seq:",
      "    command:",
      "    - |",
      "      npm run start",
      "",
    ].join("\n");

    // Service without command or entrypoint falls back to the service declaration
    expect(locateComposeServiceCommand(compose, "postgres")).toEqual({
      kind: "service",
      line: 1,
      col: 2,
    });

    // Service with both entrypoint and command lands on command's value
    expect(locateComposeServiceCommand(compose, "github-runner")).toEqual({
      kind: "command",
      line: 10,
      col: 13,
    });

    // Service with only a literal block-scalar entrypoint lands on the first script line (preserving `#` comments)
    expect(locateComposeServiceCommand(compose, "worker")).toEqual({
      kind: "entrypoint",
      line: 14,
      col: 6,
    });

    // Compact sequence item using `- |` lands on the first script line inside the item
    expect(locateComposeServiceCommand(compose, "compact-seq")).toEqual({
      kind: "command",
      line: 19,
      col: 6,
    });

    // The service target always lands on the declaration
    expect(locateComposeServiceCommand(compose, "github-runner", "service")).toEqual({
      kind: "service",
      line: 3,
      col: 2,
    });

    expect(locateComposeServiceCommand(compose, "missing")).toBeNull();
    expect(locateComposeServiceCommand(compose, null)).toEqual({ kind: "services", line: 0, col: 0 });
  });

  it("gives later override files precedence when resolving multi-file Compose commands", () => {
    const base = [
      "services:",
      "  api:",
      "    image: node:22",
      "    command: npm run start",
      "  worker:",
      "    image: node:22",
      "    command: node worker.js",
      "  db:",
      "    image: postgres:16",
    ].join("\n");
    const override = [
      "services:",
      "  api:",
      "    ports:",
      '      - "3000:3000"',
      "  worker:",
      "    command: npm run worker:dev",
    ].join("\n");

    const files = [
      { path: "/work/compose.yaml", text: base },
      { path: "/work/compose.override.yaml", text: override },
    ];

    // Override does not redefine `api.command`, so base file's `command` wins
    expect(pickComposeCommandLocation(files, "api")).toEqual({
      path: "/work/compose.yaml",
      kind: "command",
      line: 3,
      col: 13,
    });

    // Override redefines `worker.command`, so override file's `command` wins
    expect(pickComposeCommandLocation(files, "worker")).toEqual({
      path: "/work/compose.override.yaml",
      kind: "command",
      line: 5,
      col: 13,
    });

    // Neither file defines command/entrypoint for `db`, so base file's service declaration wins
    // The service target prefers the first file that declares the service
    expect(pickComposeCommandLocation(files, "worker", "service")).toEqual({
      path: "/work/compose.yaml",
      kind: "service",
      line: 4,
      col: 2,
    });

    expect(pickComposeCommandLocation(files, "db")).toEqual({
      path: "/work/compose.yaml",
      kind: "service",
      line: 7,
      col: 2,
    });
  });
});
