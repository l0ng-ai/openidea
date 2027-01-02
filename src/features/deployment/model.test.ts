import { describe, expect, it } from "vitest";
import type { SyncEntry } from "@/platform/ipc";
import { DEFAULT_DEPLOYMENT, DEFAULT_DEPLOYMENT_SERVER, DEFAULT_SSH_CONFIG } from "@/platform/remoteSettings";
import {
  defaultSyncAction,
  initialSyncChoices,
  joinRemote,
  localPathForRemote,
  p2pTargetId,
  pathsFromArg,
  remoteHostOptions,
  remoteHostTargets,
  remoteName,
  remoteParent,
  resolveRemoteHostTarget,
  resolveServer,
  sshRemedy,
  sshTargetId,
  summarizeReport,
  targetConnection,
  targetSecretKey,
  targetSshConfig,
  transferMenuEntries,
  defaultGroup,
  syncChoices,
  syncSteps,
  targetPaths,
} from "./model";

const ROOT = "/work/app";

describe("targetPaths", () => {
  const ctx = { part: null, selection: [], editorPath: null, projectRoot: ROOT } as const;

  it("reads paths passed by menus", () => {
    expect(pathsFromArg(`${ROOT}/a.php`)).toEqual([`${ROOT}/a.php`]);
    expect(pathsFromArg([`${ROOT}/a`, 3, ""])).toEqual([`${ROOT}/a`]);
    expect(pathsFromArg({ paths: [`${ROOT}/b`] })).toEqual([`${ROOT}/b`]);
    expect(pathsFromArg(undefined)).toBeNull();
    expect(pathsFromArg({ paths: [] })).toBeNull();
  });

  it("prefers the passed paths over the selection and the editor", () => {
    expect(
      targetPaths(`${ROOT}/x`, { ...ctx, part: "project", selection: [`${ROOT}/y`], editorPath: `${ROOT}/z` }),
    ).toEqual([`${ROOT}/x`]);
  });

  it("uses the project view selection when it had focus last, else the editor file", () => {
    const both = { ...ctx, selection: [`${ROOT}/src`], editorPath: `${ROOT}/index.php` };
    expect(targetPaths(undefined, { ...both, part: "project" })).toEqual([`${ROOT}/src`]);
    expect(targetPaths(undefined, { ...both, part: "editor" })).toEqual([`${ROOT}/index.php`]);
    expect(targetPaths(undefined, { ...ctx, part: "editor", selection: [`${ROOT}/src`] })).toEqual([]);
  });

  it("prefers the Commit / Local Changes selection over Project view and the editor", () => {
    const changes = [`${ROOT}/a.php`, `${ROOT}/b.php`];
    expect(
      targetPaths(undefined, {
        ...ctx,
        part: "project",
        selection: [`${ROOT}/only-project`],
        editorPath: `${ROOT}/editor.php`,
        changesSelection: changes,
      }),
    ).toEqual(changes);
    // Menu arg still wins.
    expect(
      targetPaths({ paths: [`${ROOT}/menu.php`] }, { ...ctx, changesSelection: changes, part: "project" }),
    ).toEqual([`${ROOT}/menu.php`]);
    // Empty changes selection falls through to Project / editor.
    expect(
      targetPaths(undefined, {
        ...ctx,
        part: "project",
        selection: [`${ROOT}/proj`],
        changesSelection: [],
      }),
    ).toEqual([`${ROOT}/proj`]);
  });

  it("drops paths outside the project and paths inside selected folders", () => {
    expect(targetPaths([`${ROOT}/src`, `${ROOT}/src/a.php`, "/elsewhere/b", `${ROOT}/srcx`], ctx)).toEqual([
      `${ROOT}/src`,
      `${ROOT}/srcx`,
    ]);
    expect(targetPaths(`${ROOT}/a`, { ...ctx, projectRoot: null })).toEqual([]);
  });
});

describe("sync defaults", () => {
  it("picks the action from the status", () => {
    expect(defaultSyncAction("localOnly")).toBe("upload");
    expect(defaultSyncAction("localNewer")).toBe("upload");
    expect(defaultSyncAction("different")).toBe("upload");
    expect(defaultSyncAction("remoteOnly")).toBe("download");
    expect(defaultSyncAction("remoteNewer")).toBe("download");
    expect(defaultSyncAction("same")).toBe("skip");
  });

  const entry = (path: string, status: SyncEntry["status"], local: boolean, remote: boolean): SyncEntry => ({
    path,
    remotePath: `/srv/${path}`,
    local: local ? { size: 1, mtime: 1 } : null,
    remote: remote ? { size: 2, mtime: 2 } : null,
    status,
  });

  it("offers only actions possible for the row", () => {
    expect(syncChoices(entry("a", "localOnly", true, false))).toEqual(["skip", "upload", "deleteLocal"]);
    expect(syncChoices(entry("b", "remoteOnly", false, true))).toEqual(["skip", "download", "deleteRemote"]);
  });

  it("turns choices into steps without the skipped rows", () => {
    const entries = [
      entry("a", "localOnly", true, false),
      entry("b", "same", true, true),
      entry("c", "remoteNewer", true, true),
    ];
    const choices = initialSyncChoices(entries);
    expect(choices).toEqual({ a: "upload", b: "skip", c: "download" });
    expect(syncSteps({ ...choices, b: "deleteRemote" })).toEqual([
      { path: "a", action: "upload" },
      { path: "b", action: "deleteRemote" },
      { path: "c", action: "download" },
    ]);
  });
});

describe("servers and reports", () => {
  const a = { ...DEFAULT_DEPLOYMENT_SERVER, id: "a", name: "Staging" };
  const b = { ...DEFAULT_DEPLOYMENT_SERVER, id: "b", name: "" };

  it("resolves the default server", () => {
    expect(resolveServer({ ...DEFAULT_DEPLOYMENT, servers: [a, b], defaultServer: "b" }, null)?.id).toBe("b");
    expect(resolveServer({ ...DEFAULT_DEPLOYMENT, servers: [a, b], defaultServer: "" }, null)).toBeNull();
    expect(resolveServer({ ...DEFAULT_DEPLOYMENT, servers: [a], defaultServer: "" }, null)).toBeNull();
    expect(resolveServer({ ...DEFAULT_DEPLOYMENT, servers: [a], defaultServer: "gone" }, null)).toBeNull();
    expect(resolveServer({ ...DEFAULT_DEPLOYMENT, servers: [a, b], defaultServer: "b" }, "a")?.id).toBe("a");
  });

  it("names the menu's transfers after the default server", () => {
    const actions = (servers: (typeof a)[], defaultServer: string) =>
      transferMenuEntries({ ...DEFAULT_DEPLOYMENT, servers, defaultServer }).map((e) => e.label ?? e.action);
    const named = ["Upload to Staging", "Download from Staging", "Sync with Deployed to Staging…"];
    const choosers = ["deployment.uploadTo", "deployment.downloadFrom", "deployment.syncWith"];
    expect(actions([a], "a")).toEqual(named);
    expect(actions([a], "")).toEqual(choosers);
    expect(actions([a, b], "gone")).toEqual(choosers);
    expect(actions([a, b], "a")).toEqual([...named, ...choosers]);
    expect(actions([a, b], "")).toEqual(choosers);
    // A default server group uploads to its servers; the rest choose one server.
    const groups = [{ id: "g", name: "All stages", servers: [b.id, a.id] }];
    expect(
      transferMenuEntries({ ...DEFAULT_DEPLOYMENT, servers: [a, b], groups, defaultServer: "g" }).map(
        (e) => e.label ?? e.action,
      ),
    ).toEqual(["Upload to All stages", ...choosers]);
    expect(defaultGroup({ ...DEFAULT_DEPLOYMENT, servers: [a, b], groups, defaultServer: "g" })?.servers).toEqual([
      b,
      a,
    ]);
    expect(defaultGroup({ ...DEFAULT_DEPLOYMENT, servers: [a, b], groups, defaultServer: "a" })).toBeNull();
    // A default group without existing servers is no default.
    const empty = [{ id: "g", name: "All stages", servers: ["gone"] }];
    const settings = { ...DEFAULT_DEPLOYMENT, servers: [a, b], groups: empty, defaultServer: "g" };
    expect(defaultGroup(settings)).toBeNull();
    expect(transferMenuEntries(settings).map((e) => e.action)).toEqual(choosers);
  });

  it("offers both file comparisons when a default server is available", () => {
    const settings = { ...DEFAULT_DEPLOYMENT, servers: [a, b], defaultServer: "a" };
    expect(
      transferMenuEntries(settings, true)
        .map((item) => item.action)
        .slice(-2),
    ).toEqual(["deployment.compareWithDefault", "deployment.compareWith"]);
    expect(transferMenuEntries({ ...settings, defaultServer: "" }, true).at(-1)?.action).toBe("deployment.compareWith");
  });

  it("summarizes transfer reports", () => {
    expect(summarizeReport({ files: 3, skipped: 1, errors: [] }, "upload", "Staging")).toEqual({
      level: "info",
      title: "Uploaded {n} files to {server}",
      params: { n: 3, server: "Staging", skipped: 1 },
    });
    expect(
      summarizeReport({ files: 2, skipped: 0, errors: [{ path: "x", message: "denied" }] }, "download", "S").level,
    ).toBe("warning");
    expect(
      summarizeReport({ files: 0, skipped: 0, errors: [{ path: "x", message: "denied" }] }, "sync", "S").level,
    ).toBe("error");
  });

  it("classifies SSH failures", () => {
    expect(sshRemedy("protocol", "Unknown SSH host key for example.com", "openSsh")).toBe("trustHostKey");
    expect(sshRemedy("permissionDenied", "SSH password required for deploy@example.com", "password")).toBe("secret");
    expect(sshRemedy("permissionDenied", "SSH key passphrase required for ~/.ssh/id", "keyPair")).toBe("secret");
    expect(sshRemedy("permissionDenied", "SSH host key of box:22 has changed", "password")).toBeNull();
    expect(sshRemedy("permissionDenied", "FTP password required for web@ftp.example.com:21", "openSsh")).toBe("secret");
    expect(
      sshRemedy(
        "permissionDenied",
        "FTP authentication failed for web@ftp.example.com:21: [530] Login incorrect.",
        "openSsh",
      ),
    ).toBe("secret");
    expect(sshRemedy("permissionDenied", "SSH authentication failed", "openSsh")).toBeNull();
    expect(sshRemedy("permissionDenied", "SSH authentication failed", "password")).toBe("secret");
    expect(sshRemedy("io", "Connection refused", "password")).toBeNull();
  });
});

describe("remote paths", () => {
  it("joins and splits remote paths", () => {
    expect(joinRemote("/var/www", "app/")).toBe("/var/www/app");
    expect(joinRemote("/", "etc")).toBe("/etc");
    expect(joinRemote("/var/www", "")).toBe("/var/www");
    expect(remoteParent("/var/www/app")).toBe("/var/www");
    expect(remoteParent("/var")).toBe("/");
    expect(remoteParent("/")).toBe("/");
    expect(remoteParent("C:/file.txt")).toBe("C:/");
    expect(remoteParent("C:/")).toBe("C:/");
    expect(remoteName("/var/www/app/")).toBe("app");
  });

  it("maps remote paths back to project paths through the most specific mapping", () => {
    const mappings = [
      { local: ROOT, deployment: "/var/www" },
      { local: `${ROOT}/public`, deployment: "/var/www/htdocs" },
      { local: `${ROOT}/shared`, deployment: "/var/www/opt/shared" },
    ];
    const map = (p: string) => localPathForRemote(p, mappings);
    expect(map("/var/www/index.php")).toBe(`${ROOT}/index.php`);
    expect(map("/var/www/htdocs/css/a.css")).toBe(`${ROOT}/public/css/a.css`);
    expect(map("/var/www/htdocs")).toBe(`${ROOT}/public`);
    expect(map("/var/www/opt/shared/lib")).toBe(`${ROOT}/shared/lib`);
    expect(map("/opt/shared/lib")).toBeNull();
    expect(map("/var/wwwx/a")).toBeNull();
    expect(map("/etc/passwd")).toBeNull();
  });

  it("uses the backend folder for aliases and does not invent mappings", () => {
    const mappings = [{ local: `${ROOT}/src`, deployment: "/mnt/deploy" }];
    expect(localPathForRemote("/mnt/deploy/a.txt", mappings)).toBe(`${ROOT}/src/a.txt`);
    expect(localPathForRemote("/mnt/deploy/a.txt", [])).toBeNull();
    expect(localPathForRemote("/mnt/deploy/../a.txt", mappings)).toBeNull();
    expect(localPathForRemote("/a.txt", [{ local: ROOT, deployment: "/" }])).toBe(`${ROOT}/a.txt`);
  });

  it("combines Deployment servers and SSH configurations with a host into Remote Host targets", () => {
    const deployment = {
      ...DEFAULT_DEPLOYMENT,
      defaultServer: "staging",
      servers: [{ ...DEFAULT_DEPLOYMENT_SERVER, id: "staging", name: "Staging", sshConfig: "box" }],
    };
    const sshConfigs = [
      { ...DEFAULT_SSH_CONFIG, id: "box", name: "Prod Box", host: "prod.example", user: "deploy" },
      { ...DEFAULT_SSH_CONFIG, id: "empty", name: "Incomplete", host: "   " },
    ];
    const targets = remoteHostTargets(deployment, sshConfigs);
    expect(targets.map((t) => [t.kind, t.id, t.label])).toEqual([
      ["deployment", "staging", "Staging"],
      ["ssh", sshTargetId("box"), "SSH: Prod Box"],
    ]);
    expect(resolveRemoteHostTarget(deployment, sshConfigs, null)?.id).toBe("staging");
    expect(resolveRemoteHostTarget(DEFAULT_DEPLOYMENT, sshConfigs, null)).toBeNull();
    const sshTarget = resolveRemoteHostTarget(deployment, sshConfigs, sshTargetId("box"))!;
    expect(targetConnection(sshTarget)).toEqual({ kind: "sftp", ssh: "box" });
    expect(targetSecretKey(sshTarget)).toBe("box");
    expect(targetSshConfig(sshTarget)).toBe("box");
  });

  it("includes paired P2P hosts alongside Deployment and SSH targets", () => {
    const sshConfigs = [{ ...DEFAULT_SSH_CONFIG, id: "box", name: "Devbox", host: "devbox.example", user: "coder" }];
    const p2pHosts = [
      { id: "abc123def4567890", name: "devbox", pairedAt: 100, sshConfig: "box" },
      { id: "fff9990001112222", name: "home-nat", pairedAt: 200, sshConfig: null },
      { id: "   ", name: "blank", pairedAt: 0, sshConfig: null },
    ];
    const targets = remoteHostTargets(DEFAULT_DEPLOYMENT, sshConfigs, p2pHosts);
    expect(targets.map((t) => [t.kind, t.id, t.label])).toEqual([
      ["ssh", sshTargetId("box"), "SSH: Devbox"],
      ["p2p", p2pTargetId("abc123def4567890"), "P2P: devbox"],
      ["p2p", p2pTargetId("fff9990001112222"), "P2P: home-nat"],
    ]);
    expect(resolveRemoteHostTarget(DEFAULT_DEPLOYMENT, [], null, p2pHosts)).toBeNull();
    const linked = resolveRemoteHostTarget(DEFAULT_DEPLOYMENT, sshConfigs, p2pTargetId("abc123def4567890"), p2pHosts)!;
    expect(targetConnection(linked)).toEqual({ kind: "iroh", host: "abc123def4567890" });
    expect(targetSecretKey(linked)).toBe("");
    expect(targetSshConfig(linked, sshConfigs)).toBe("box");
    // Deleted or missing linked SSH configs are not offered for Start SSH Session.
    expect(targetSshConfig(linked, [])).toBeNull();
    const standalone = resolveRemoteHostTarget(
      DEFAULT_DEPLOYMENT,
      sshConfigs,
      p2pTargetId("fff9990001112222"),
      p2pHosts,
    )!;
    expect(targetSshConfig(standalone, sshConfigs)).toBeNull();
  });

  describe("remoteHostOptions", () => {
    const server = (id: string) => ({ ...DEFAULT_DEPLOYMENT_SERVER, id, name: id });
    const group = (id: string, name: string, servers: string[]) => ({ id, name, servers });
    const ssh = [{ ...DEFAULT_SSH_CONFIG, id: "box", name: "Box", host: "box.example" }];
    const build = (deployment: typeof DEFAULT_DEPLOYMENT) =>
      remoteHostOptions(deployment, remoteHostTargets(deployment, ssh));

    it("is the flat target list when no group has a server", () => {
      const deployment = {
        ...DEFAULT_DEPLOYMENT,
        servers: [server("a")],
        groups: [group("g", "Empty", []), group("h", "Gone", ["missing"])],
      };
      expect(build(deployment).map((r) => [r.value, r.section])).toEqual([
        ["a", undefined],
        [sshTargetId("box"), undefined],
      ]);
    });

    it("lists groups as headings, a server under each of its groups, then ungrouped servers and SSH", () => {
      const deployment = {
        ...DEFAULT_DEPLOYMENT,
        servers: [server("a"), server("b"), server("c")],
        groups: [group("g1", "Web", ["a", "b"]), group("g2", "Edge", ["b", "gone"])],
      };
      const rows = build(deployment);
      expect(rows.map((r) => [r.section ? "#" : (r.tree?.depth ?? 0), r.label, r.targetId])).toEqual([
        ["#", "Web", undefined],
        [1, "a", "a"],
        [1, "b", "b"],
        ["#", "Edge", undefined],
        [1, "b", "b"],
        ["#", "Other servers", undefined],
        [0, "c", "c"],
        ["#", "SSH and P2P", undefined],
        [0, "SSH: Box", sshTargetId("box")],
      ]);
      expect(new Set(rows.map((r) => r.value)).size).toBe(rows.length);
    });

    it("keeps targets in server order, and opens the default server or the default group's first server", () => {
      const deployment = {
        ...DEFAULT_DEPLOYMENT,
        servers: [server("a"), server("b")],
        groups: [group("g", "Only b", ["b"])],
      };
      expect(remoteHostTargets(deployment, ssh)[0]!.id).toBe("a");
      const opened = (defaultServer: string) =>
        resolveRemoteHostTarget({ ...deployment, defaultServer }, ssh, null)?.id ?? null;
      expect(["a", "g", "", "gone"].map(opened)).toEqual(["a", "b", null, null]);
    });
  });
});
