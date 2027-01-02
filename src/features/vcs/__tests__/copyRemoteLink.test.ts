import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAction, registerActions, registerAction } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { menuGroupItems, provideNotificationService } from "@/workbench/contributions";
import { deferred } from "@/test/deferred";
import type { MenuItem } from "@/ui";

const config = vi.hoisted(() => new Map<string, string>());
const configReads = vi.hoisted(() => vi.fn());
const remotes = vi.hoisted(() => new Map<string, { name: string; url: string; resolvedUrl?: string | null }[]>());

const readRemotes = vi.hoisted(() => vi.fn(async (root: string) => remotes.get(root) ?? []));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    call: vi.fn(async (request: Promise<unknown>) => request),
    commands: {
      ...real.commands,
      vcsRemotes: readRemotes,
      vcsConfigGet: async (root: string, key: string) => {
        configReads(root, key);
        return config.get(`${root} ${key}`) ?? null;
      },
    },
  };
});

const openUrl = vi.hoisted(() => vi.fn(async (_url: string) => undefined));
vi.mock("../issueLinks", () => ({ openUrl }));

import { openOnRemoteActions, registerOpenOnRemote } from "../openOnRemote";
import { useVcs } from "../store";

const writeText = vi.fn(async (_text: string) => undefined);
const hint = vi.fn();
const notify = vi.fn();
const disposers: Array<() => void> = [];

type Item = Extract<MenuItem, { kind?: "item" }>;
const items = (ctx: Parameters<typeof menuGroupItems>[1]) =>
  menuGroupItems("copyPath", ctx).filter((i): i is Item => i.kind !== "separator" && "run" in i);

async function start() {
  disposers.push(registerOpenOnRemote());
  await vi.waitFor(() => expect(items({ paths: ["/p/a.ts"] })).not.toEqual([]));
}

beforeEach(() => {
  vi.clearAllMocks();
  config.clear();
  remotes.clear();
  config.set("/p remote.origin.url", "git@gitlab.example.com:group/sub/app.git");
  vi.stubGlobal("navigator", { clipboard: { writeText }, userAgent: navigator.userAgent });
  provideNotificationService({ notify });
  setContext("vcsAvailable", true);
  useVcs.setState({
    root: "/p",
    repo: "/p",
    roots: ["/p"],
    branchRoot: "/p",
    branch: { name: "feature/x", upstream: "origin/feature/x" } as never,
    heads: {},
  });
  disposers.push(
    registerActions(openOnRemoteActions),
    registerAction({ id: "editor.showHint", title: "Hint", run: ({ arg }) => hint(arg) }),
  );
});

afterEach(() => {
  disposers
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose());
  useVcs.setState({ root: null, repo: null, roots: [], branchRoot: null, branch: null, heads: {} } as never);
  clearContext("vcsAvailable");
  vi.unstubAllGlobals();
});

describe("Copy Path/Reference… › <hosting> Link", () => {
  it("reads each root once when roots and tracking branch arrive together", async () => {
    const roots = Array.from({ length: 144 }, (_, i) => `/repo/${i}`);
    for (const root of roots) remotes.set(root, [{ name: "origin", url: `https://github.com${root}` }]);
    useVcs.setState({
      roots: [],
      repo: roots[0],
      branchRoot: null,
      branch: null,
      heads: Object.fromEntries(roots.map((root) => [root, { headCommit: "abc123" } as never])),
    });
    disposers.push(registerOpenOnRemote());
    useVcs.setState({ roots });
    useVcs.setState({ branchRoot: roots[0], branch: { upstream: "origin/main" } as never });
    const previews = () => roots.map((root) => items({ paths: [root + "/a.ts"] })[0]?.preview);
    await vi.waitFor(() =>
      expect(previews()).toEqual(
        roots.map((root, i) => `https://github.com${root}/blob/${i ? "abc123" : "main"}/a.ts`),
      ),
    );
    useVcs.setState({ repo: roots[1], branchRoot: roots[1] });
    await Promise.resolve();
    expect(items({ paths: [roots[1] + "/a.ts"] })[0]?.preview).toBe("https://github.com/repo/1/blob/main/a.ts");
    expect(readRemotes.mock.calls.map(([root]) => root)).toEqual(roots);
  });

  it("keeps the new link if a previous upstream resolves last", async () => {
    const old = deferred<{ name: string; url: string }[]>();
    readRemotes.mockReturnValueOnce(old.promise);
    remotes.set("/p", [{ name: "fork", url: "https://github.com/org/new" }]);
    disposers.push(registerOpenOnRemote());
    await vi.waitFor(() => expect(readRemotes).toHaveBeenCalledWith("/p"));
    useVcs.setState({ branch: { upstream: "fork/topic" } as never });
    const preview = () => items({ paths: ["/p/a.ts"] })[0]?.preview;
    const latest = "https://github.com/org/new/blob/topic/a.ts";
    await vi.waitFor(() => expect(preview()).toBe(latest));
    old.resolve([{ name: "origin", url: "https://github.com/org/old" }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(preview()).toBe(latest);
    await executeAction("vcs.copyRemoteLink", { path: "/p/a.ts" });
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(latest));
  });

  it("copies the revision from when the remote lookup started", async () => {
    const old = deferred<{ name: string; url: string }[]>();
    readRemotes.mockReturnValueOnce(old.promise);
    await executeAction("vcs.copyRemoteLink", { path: "/p/a.ts" });
    expect(readRemotes).toHaveBeenCalledWith("/p");
    useVcs.setState({ branch: { upstream: "fork/topic" } as never });
    disposers.push(registerOpenOnRemote());
    old.resolve([{ name: "origin", url: "https://github.com/org/base" }]);
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("https://github.com/org/base/blob/feature/x/a.ts"));
  });

  it("follows the selected repository when both track the same branch", async () => {
    const roots = ["/p", "/q"];
    for (const root of roots)
      remotes.set(root, [
        { name: "origin", url: "https://github.com/org/base" },
        { name: "fork", url: "https://github.com/org/fork" },
      ]);
    useVcs.setState({
      roots,
      branch: { upstream: "fork/topic" } as never,
      heads: { "/q": { headCommit: "abc" } as never },
    });
    await start();
    const preview = () => items({ paths: ["/q/a.ts"] })[0]?.preview;
    await vi.waitFor(() => expect(preview()).toBe("https://github.com/org/base/blob/abc/a.ts"));
    useVcs.setState({ repo: "/q" });
    await Promise.resolve();
    expect(preview()).toBe("https://github.com/org/base/blob/abc/a.ts");
    expect(readRemotes).toHaveBeenCalledTimes(2);
    useVcs.setState({ branchRoot: "/q" });
    expect(preview()).toBeUndefined();
    await vi.waitFor(() => expect(preview()).toBe("https://github.com/org/fork/blob/topic/a.ts"));
  });

  it("skips a refresh disposed before it starts", async () => {
    registerOpenOnRemote()();
    await Promise.resolve();
    expect(readRemotes).not.toHaveBeenCalled();
  });

  it("offers the file's link at the selected lines and copies it", async () => {
    await start();
    const [item] = items({ paths: ["/p/src/a b.ts"], line: 9, endLine: 19 });
    expect(item).toMatchObject({
      id: "vcs.copyRemoteLink",
      label: "GitLab Link",
      preview: "https://gitlab.example.com/group/sub/app/-/blob/feature/x/src/a%20b.ts#L10-20",
    });
    item!.run!();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(item!.preview));
    expect(hint).toHaveBeenCalledWith({ text: `Copied ${item!.preview}` });
  });

  it("links a single line, a directory, and the HEAD commit without an upstream", async () => {
    await start();
    expect(items({ paths: ["/p/a.ts"], line: 0 })[0]?.preview).toBe(
      "https://gitlab.example.com/group/sub/app/-/blob/feature/x/a.ts#L1",
    );
    expect(items({ paths: ["/p/src"], dirs: [true] })[0]?.preview).toBe(
      "https://gitlab.example.com/group/sub/app/-/tree/feature/x/src",
    );
    useVcs.setState({
      branch: { name: "main", upstream: null } as never,
      heads: { "/p": { headCommit: "abc123" } as never },
    });
    expect(items({ paths: ["/p/a.ts"], line: 2 })[0]?.preview).toBe(
      "https://gitlab.example.com/group/sub/app/-/blob/abc123/a.ts#L3",
    );
  });

  it("offers nothing outside a repository, without a web remote, or for several paths", async () => {
    await start();
    expect(items({ paths: ["/elsewhere/a.ts"] })).toEqual([]);
    expect(items({ paths: ["/p/a.ts", "/p/b.ts"] })).toEqual([]);
    disposers.splice(-1).forEach((dispose) => dispose());
    config.set("/p remote.origin.url", "/srv/git/app.git");
    configReads.mockClear();
    disposers.push(registerOpenOnRemote());
    await vi.waitFor(() => expect(configReads).toHaveBeenCalledWith("/p", "remote.origin.url"));
    await new Promise((resolve) => setTimeout(resolve));
    expect(items({ paths: ["/p/a.ts"] })).toEqual([]);
  });

  it("builds the link on the web host behind an ~/.ssh/config host alias", async () => {
    remotes.set("/p", [
      { name: "origin", url: "git@github.com-work:acme/app.git", resolvedUrl: "git@github.com:acme/app.git" },
    ]);
    await start();
    expect(items({ paths: ["/p/src/main.rs"], line: 9 })[0]).toMatchObject({
      label: "GitHub Link",
      preview: "https://github.com/acme/app/blob/feature/x/src/main.rs#L10",
    });
  });

  it("labels GitCode items and opens the repository root without GitLab's /-/", async () => {
    config.set("/p remote.origin.url", "https://gitcode.com/o/r.git");
    await start();
    expect(items({ paths: ["/p"], dirs: [true] })[0]).toMatchObject({
      label: "GitCode Link",
      preview: "https://gitcode.com/o/r/tree/feature/x",
    });
    const open = menuGroupItems("openIn", { paths: ["/p"], dirs: [true] })
      .filter((i): i is Item => i.kind !== "separator" && "run" in i)
      .find((i) => i.id === "vcs.openOnRemote")!;
    expect(open).toMatchObject({ label: "GitCode" });
    open.run!();
    await vi.waitFor(() => expect(openUrl).toHaveBeenLastCalledWith("https://gitcode.com/o/r/tree/feature/x"));
  });

  it("opens the file on its remote at the selected lines from Open In", async () => {
    await start();
    const open = (ctx: Parameters<typeof menuGroupItems>[1]) =>
      menuGroupItems("openIn", ctx).filter((i): i is Item => i.kind !== "separator" && "run" in i)[0]!;
    open({ paths: ["/p/src/a.ts"], line: 9, endLine: 19 }).run!();
    await vi.waitFor(() =>
      expect(openUrl).toHaveBeenLastCalledWith(
        "https://gitlab.example.com/group/sub/app/-/blob/feature/x/src/a.ts#L10-20",
      ),
    );
    open({ paths: ["/p/src/a.ts"], line: 9 }).run!();
    await vi.waitFor(() =>
      expect(openUrl).toHaveBeenLastCalledWith(
        "https://gitlab.example.com/group/sub/app/-/blob/feature/x/src/a.ts#L10",
      ),
    );
  });

  it("warns instead of copying when the file has no page on a remote", async () => {
    await executeAction("vcs.copyRemoteLink", { path: "/elsewhere/a.ts", line: 0 });
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "This file has no page on a Git remote" })),
    );
    expect(writeText).not.toHaveBeenCalled();
  });
});
