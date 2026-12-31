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

  it("stops at a comment, which only starts at the start of a word", () => {
    expect(splitSshConfigArgs("web # production box")).toEqual(["web"]);
    expect(splitSshConfigArgs("web #production")).toEqual(["web"]);
    expect(splitSshConfigArgs("# production")).toEqual([]);
    expect(splitSshConfigArgs("web#1 db")).toEqual(["web#1", "db"]);
    expect(splitSshConfigArgs('"#web" "a # b" \'c\'#d')).toEqual(["#web", "a # b", "c#d"]);
  });

  it("removes only the escapes ssh knows", () => {
    expect(splitSshConfigArgs(String.raw`/a\ b\\c\d`)).toEqual([String.raw`/a b\c\d`]);
    expect(splitSshConfigArgs(String.raw`"a\"b" "a\ b" it\'s`)).toEqual(['a"b', String.raw`a\ b`, "it's"]);
    expect(splitSshConfigArgs(String.raw`C:\Users\me\.ssh\id_rsa`)).toEqual([String.raw`C:\Users\me\.ssh\id_rsa`]);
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

  it("leaves out trailing comments", async () => {
    const hosts = await loadSshConfigHosts(
      memoryIo({
        "/home/me/.ssh/config": [
          "Host web # production box",
          "  HostName 10.0.0.1 # main",
          "  User al#ice # admin",
          "  Port 2222 # not 22",
          '  IdentityFile "~/.ssh/my key" # work',
          "  ProxyJump bastion, inner # office",
          "Include extra.conf # more hosts",
          "Host plain",
          "  ProxyJump none # direct",
          "  IdentityFile none # agent",
        ].join("\n"),
        "/home/me/.ssh/extra.conf": "Host extra\n",
      }),
    );
    expect(hosts).toEqual([
      { alias: "extra", hostname: "extra", user: "", port: null, identityFile: "", proxyJump: "" },
      { alias: "plain", hostname: "plain", user: "", port: null, identityFile: "", proxyJump: "" },
      {
        alias: "web",
        hostname: "10.0.0.1",
        user: "al#ice",
        port: 2222,
        identityFile: "~/.ssh/my key",
        proxyJump: "bastion, inner",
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

  it("imports the alias through OpenSSH, leaving resolved fields as detail text", () => {
    const config = sshConfigFromHost(host);
    expect(config).toMatchObject({
      name: "dev",
      host: "dev",
      port: null,
      user: "",
      auth: "openSsh",
      keyFile: "",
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
      port: 2200,
      user: "old",
      keyFile: "~/.ssh/old",
      startDirectory: "/srv",
      proxy: { kind: "http" as const, host: "proxy", port: 8080, login: "me" },
    };
    expect(existingSshConfig([existing], "dev")?.id).toBe("ssh-existing");
    expect(existingSshConfig([existing], "other")).toBeUndefined();
    expect(updatedSshConfig(existing, host)).toMatchObject({
      id: "ssh-existing",
      name: "dev",
      host: "dev",
      port: null,
      user: "",
      auth: "openSsh",
      keyFile: "",
      startDirectory: "/srv",
      proxy: existing.proxy,
    });
  });

  it("propagates read failures other than a missing file", async () => {
    const io: SshConfigIo = {
      home: "/home/me",
      readText: async () => {
        throw new Error("Access is denied");
      },
      readDir: async () => [],
    };
    await expect(loadSshConfigHosts(io)).rejects.toThrow("Access is denied");
  });

  it("summarizes the host for import lists", () => {
    expect(sshConfigHostDetail(host)).toBe("alice@10.0.0.2:2222 · ~/.ssh/id_ed25519");
    expect(sshConfigHostDetail({ ...host, hostname: "dev", user: "", port: null, identityFile: "" })).toBe("dev");
  });
});
