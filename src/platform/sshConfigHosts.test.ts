import { describe, expect, it } from "vitest";
import { DEFAULT_SSH_CONFIG } from "./remoteSettings";
import {
  existingSshConfig,
  loadSshConfigHosts,
  sshConfigFromHost,
  sshConfigHostDetail,
  splitSshConfigArgs,
  updatedSshConfig,
  type SshConfigIo,
} from "./sshConfigHosts";

function memoryIo(files: Record<string, string>, home = "/home/me"): SshConfigIo {
  return {
    home,
    async readText(path) {
      return files[path] ?? null;
    },
    async readDir(dir) {
      return Object.keys(files).filter((path) => path.startsWith(`${dir}/`));
    },
  };
}

describe("splitSshConfigArgs", () => {
  it("splits quoted and bare arguments", () => {
    expect(splitSshConfigArgs('"my host" other')).toEqual(["my host", "other"]);
    expect(splitSshConfigArgs("dev prod")).toEqual(["dev", "prod"]);
  });
});

describe("loadSshConfigHosts", () => {
  it("reads aliases and the connection fields, skipping wildcard blocks", async () => {
    const hosts = await loadSshConfigHosts(
      memoryIo({
        "/home/me/.ssh/config": [
          "Host dev staging",
          "  HostName 10.0.0.2",
          "  User alice",
          "  Port 2222",
          "  IdentityFile ~/.ssh/id_ed25519",
          "  ProxyJump bastion",
          "",
          "Host *.internal !bad",
          "  User ignored",
          "  HostName ignored.example",
          "",
          "# comment",
          "Host db",
          '  HostName="db.example.com"',
          "  User bob",
        ].join("\n"),
      }),
    );
    expect(hosts).toEqual([
      {
        alias: "db",
        hostname: "db.example.com",
        user: "bob",
        port: null,
        identityFile: "",
        proxyJump: "",
      },
      {
        alias: "dev",
        hostname: "10.0.0.2",
        user: "alice",
        port: 2222,
        identityFile: "~/.ssh/id_ed25519",
        proxyJump: "bastion",
      },
      {
        alias: "staging",
        hostname: "10.0.0.2",
        user: "alice",
        port: 2222,
        identityFile: "~/.ssh/id_ed25519",
        proxyJump: "bastion",
      },
    ]);
  });

  it("reads included files, including globbed directories", async () => {
    const hosts = await loadSshConfigHosts(
      memoryIo({
        "/home/me/.ssh/config": [
          "Host main",
          "  HostName main.example.com",
          "Include config.d/*.conf",
          "Include ~/.ssh/shared.conf",
        ].join("\n"),
        "/home/me/.ssh/config.d/work.conf": "Host work\n  HostName work.example.com\n  User dev\n",
        "/home/me/.ssh/shared.conf": "Host shared\n  HostName shared.example.com\n",
      }),
    );
    expect(hosts.map((host) => host.alias)).toEqual(["main", "shared", "work"]);
    expect(hosts.find((host) => host.alias === "work")).toMatchObject({
      hostname: "work.example.com",
      user: "dev",
    });
  });

  it("returns an empty list when the config is missing", async () => {
    expect(await loadSshConfigHosts(memoryIo({}))).toEqual([]);
  });
});

describe("import mapping", () => {
  const host = {
    alias: "dev",
    hostname: "10.0.0.2",
    user: "alice",
    port: 2222,
    identityFile: "~/.ssh/id_ed25519",
    proxyJump: "",
  };

  it("prefills a new configuration from a host", () => {
    const config = sshConfigFromHost(host);
    expect(config).toMatchObject({
      name: "dev",
      host: "10.0.0.2",
      port: 2222,
      user: "alice",
      auth: "keyPair",
      keyFile: "~/.ssh/id_ed25519",
      startDirectory: "",
    });
    expect(config.id).not.toBe("");
  });

  it("finds and updates an existing configuration without duplicating it", () => {
    const existing = {
      ...DEFAULT_SSH_CONFIG,
      id: "ssh-existing",
      name: "dev",
      host: "old.example.com",
      startDirectory: "/srv",
      proxy: { kind: "http" as const, host: "proxy", port: 8080, login: "me" },
    };
    expect(existingSshConfig([existing], "dev")?.id).toBe("ssh-existing");
    expect(existingSshConfig([existing], "other")).toBeUndefined();
    expect(updatedSshConfig(existing, host)).toMatchObject({
      id: "ssh-existing",
      name: "dev",
      host: "10.0.0.2",
      port: 2222,
      user: "alice",
      auth: "keyPair",
      keyFile: "~/.ssh/id_ed25519",
      startDirectory: "/srv",
      proxy: existing.proxy,
    });
  });

  it("summarizes the host for import lists", () => {
    expect(sshConfigHostDetail(host)).toBe("alice@10.0.0.2:2222 · ~/.ssh/id_ed25519");
    expect(sshConfigHostDetail({ ...host, hostname: "dev", user: "", port: null, identityFile: "" })).toBe("dev");
  });
});
