import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AgentEntry, AgentTask, PullRequestSummary } from "@/bindings";
import * as ipc from "@/platform/ipc";
import * as openUrlMod from "@/platform/openUrl";
import { SessionAssets, resetSessionAssetsCacheForTests } from "./SessionAssets";
import { clearDismissedAssets, extractSessionAssets, parseRemoteCoordinates } from "./sessionAssetsModel";
import { emptyDraft } from "./composerModel";
import { useAgents } from "./store";

const openFileMock = vi.fn(async () => {});
const notifyMock = vi.fn();

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({
    openFile: openFileMock,
  }),
  notifications: () => ({
    notify: notifyMock,
  }),
}));

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "task-1",
    title: "Benchmark session",
    provider: "copilot",
    model: "gemini-4-carbon",
    status: "ready",
    isolation: "local",
    cwd: "/repo",
    projectRoot: "/repo",
    branch: null,
    base: null,
    baseCommit: null,
    error: null,
    createdMs: 0,
    updatedMs: 0,
    config: [],
    commands: [],
    usage: null,
    queue: [],
    ...overrides,
  };
}

describe("parseRemoteCoordinates", () => {
  it("parses HTTPS, standard SSH, and SSH host aliases for GitHub and GitLab", () => {
    expect(parseRemoteCoordinates("https://github.com/l0ng-ai/openidea.git")).toEqual({
      host: "github.com",
      repo: "l0ng-ai/openidea",
      kind: "github",
    });
    expect(parseRemoteCoordinates("git@github-personal:acme/openidea.git")).toEqual({
      host: "github.com",
      repo: "acme/openidea",
      kind: "github",
    });
    expect(parseRemoteCoordinates("git@gitlab.com:acme/platform/service.git")).toEqual({
      host: "gitlab.com",
      repo: "acme/platform/service",
      kind: "gitlab",
    });
  });
});

describe("extractSessionAssets", () => {
  it("extracts multi-repo PRs, gh pr CLI targets, created issues, referenced issues, websites, and artifact files", () => {
    const entries: AgentEntry[] = [
      {
        type: "user",
        text: "Check https://github.com/github/copilot-cli/issues/4275 and compare with `Storage_Session_Design.docx`.",
        attachments: [],
      },
      {
        type: "tool",
        id: "t-read-boilerplate",
        title: "Read AGENTS.md",
        kind: "read",
        status: "completed",
        locations: ["/repo/AGENTS.md", "/repo/docs/guide.md", "/repo/specs/storage_session_spec.docx"],
        output: null,
        diffs: [],
      },
      {
        type: "tool",
        id: "t-edit-code-and-doc",
        title: "Edit files",
        kind: "edit",
        status: "completed",
        locations: ["/repo/test_benchmark.py", "/repo/storage_session_benchmark.md"],
        output: null,
        diffs: [
          { path: "/repo/test_benchmark.py", added: 24, removed: 0 },
          { path: "/repo/storage_session_benchmark.md", added: 80, removed: 5 },
        ],
      },
      {
        type: "tool",
        id: "t-pr-checks",
        title: "env -u GITHUB_TOKEN gh pr checks 122518",
        kind: "execute",
        status: "completed",
        locations: [],
        output: "build\tpass\t1m12s",
        diffs: [],
      },
      {
        type: "tool",
        id: "t-issue-create",
        title: 'gh issue create -R github/copilot-cli --title "ACP: include model context window limits"',
        kind: "execute",
        status: "completed",
        locations: [],
        output: "https://github.com/github/copilot-cli/issues/5466\n",
        diffs: [],
      },
      {
        type: "agent",
        text: [
          "Results are ready:",
          "- [#118374 feat(storage): support pooled session handles](https://github.com/acme/monorepo/pull/118374)",
          "- [#49270 gateway: add session cache middleware](https://github.com/acme/gateway/pull/49270)",
          "- [a4f91c2 — Add async pool benchmark harness](https://github.com/acme/monorepo/commit/a4f91c2890123456)",
          "- [Discussion #309: Async pool sizing guidelines](https://github.com/acme/monorepo/discussions/309)",
          "- [ENG-204: Harmonize retry budget](https://linear.app/acme/issue/ENG-204/harmonize-retry-budget)",
          "- [ADX Dashboard — Storage Egress, TPS, Cache](https://dataexplorer.azure.com/dashboards/abc)",
          "- [Datadog Dashboard: Storage Session Latency (abc-def-123)](https://app.datadoghq.com/dashboard/abc-def-123)",
          "```xml",
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>',
          "```",
          "Temp image `/var/folders/yc/abc/T/openidea-copilot/shot.png` should be ignored.",
        ].join("\n"),
      },
    ];

    const result = extractSessionAssets({
      task: { cwd: "/repo", projectRoot: "/repo" },
      entries,
      remoteUrl: "git@github-personal:acme/monorepo.git",
    });

    expect(result.pullRequests.map((p) => [p.idLabel, p.repo, p.title])).toEqual([
      ["#49270", "acme/gateway", "gateway: add session cache middleware"],
      ["#118374", "acme/monorepo", "feat(storage): support pooled session handles"],
      ["#122518", "acme/monorepo", "acme/monorepo"],
    ]);

    expect(result.createdIssues.map((i) => [i.idLabel, i.title])).toEqual([
      ["#5466", "ACP: include model context window limits"],
    ]);

    expect(result.references.map((r) => [r.kind, r.idLabel, r.title])).toEqual([
      ["issue", "ENG-204", "Harmonize retry budget"],
      ["discussion", "#309", "Async pool sizing guidelines"],
      ["commit", "a4f91c2", "Add async pool benchmark harness"],
      ["issue", "#4275", "github/copilot-cli"],
    ]);

    expect(result.artifacts).toEqual([
      {
        key: "web:https://app.datadoghq.com/dashboard/abc-def-123",
        kind: "website",
        title: "Datadog Dashboard: Storage Session Latency (abc-def-123)",
        url: "https://app.datadoghq.com/dashboard/abc-def-123",
      },
      {
        key: "web:https://dataexplorer.azure.com/dashboards/abc",
        kind: "website",
        title: "ADX Dashboard — Storage Egress, TPS, Cache",
        url: "https://dataexplorer.azure.com/dashboards/abc",
      },
      {
        key: "file:/repo/storage_session_benchmark.md",
        kind: "file",
        name: "storage_session_benchmark.md",
        path: "/repo/storage_session_benchmark.md",
        rel: "storage_session_benchmark.md",
        externalBinary: false,
      },
      {
        key: "file:/repo/specs/storage_session_spec.docx",
        kind: "file",
        name: "storage_session_spec.docx",
        path: "/repo/specs/storage_session_spec.docx",
        rel: "specs/storage_session_spec.docx",
        externalBinary: true,
      },
      {
        key: "file:/repo/Storage_Session_Design.docx",
        kind: "file",
        name: "Storage_Session_Design.docx",
        path: "/repo/Storage_Session_Design.docx",
        rel: "Storage_Session_Design.docx",
        externalBinary: true,
      },
    ]);
  });
});

describe("SessionAssets component", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSessionAssetsCacheForTests();
    clearDismissedAssets("task-1");
    useAgents.setState({ composers: new Map([["task-1", emptyDraft()]]) });
    vi.spyOn(openUrlMod, "openExternalUrl").mockResolvedValue();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders PR, created Issue, Reference, and Artifact pills, enriches via ghApi, inserts into composer, and persists dismissals", async () => {
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    const branchSummary: PullRequestSummary = {
      number: 120021,
      title: "telemetry: register storage latency metrics",
      author: "alex",
      state: "merged",
      isDraft: false,
      headRef: "feat/session",
      baseRef: "main",
      createdAt: "2026-11-15T00:00:00Z",
      updatedAt: "2026-11-15T01:00:00Z",
      labels: [],
      reviewDecision: "APPROVED",
      url: "https://github.com/acme/monorepo/pull/120021",
      additions: 10,
      deletions: 2,
    };
    vi.spyOn(ipc, "call").mockImplementation(async (promise) => {
      return promise;
    });
    vi.spyOn(ipc.commands, "vcsRemotes").mockResolvedValue([
      { name: "origin", url: "git@github-personal:acme/monorepo.git" },
    ] as never);
    vi.spyOn(ipc.commands, "ghPrList").mockResolvedValue([branchSummary] as never);
    vi.spyOn(ipc.commands, "ghApi").mockImplementation((_repo, req) => {
      if (req.endpoint === "repos/acme/monorepo/pulls/122518") {
        return Promise.resolve(
          JSON.stringify({
            title: "bench: add multi-host throughput harness",
            state: "open",
            draft: false,
            merged: false,
          }),
        ) as never;
      }
      if (req.endpoint === "repos/github/copilot-cli/issues/4275") {
        return Promise.resolve(
          JSON.stringify({
            title: "ACP: expose contextTier as a session config option",
            state: "open",
          }),
        ) as never;
      }
      return Promise.resolve("{}") as never;
    });

    const entries: AgentEntry[] = [
      {
        type: "user",
        text: "See https://github.com/github/copilot-cli/issues/4275",
        attachments: [],
      },
      {
        type: "tool",
        id: "t1",
        title: "gh pr checks 122518",
        kind: "execute",
        status: "completed",
        locations: [],
        output: "",
        diffs: [],
      },
      {
        type: "tool",
        id: "t2",
        title: 'gh issue create -R github/copilot-cli --title "ACP pricing metadata"',
        kind: "execute",
        status: "completed",
        locations: [],
        output: "https://github.com/github/copilot-cli/issues/5466",
        diffs: [],
      },
      {
        type: "tool",
        id: "t3",
        title: "Create report",
        kind: "edit",
        status: "completed",
        locations: ["/repo/storage_session_report.md"],
        output: null,
        diffs: [{ path: "/repo/storage_session_report.md", added: 42, removed: 0 }],
      },
      {
        type: "agent",
        text: "Dashboard: [Datadog Dashboard: Storage Latency](https://app.datadoghq.com/dashboard/abc-def-123)",
      },
    ];

    const onFocus = vi.fn();
    const { unmount } = render(
      <SessionAssets task={makeTask()} entries={entries} head="feat/session" onFocusComposer={onFocus} />,
    );

    const prPill = await screen.findByRole("button", { name: "2 Pull Requests" });
    expect(prPill).toBeInTheDocument();
    // References are no longer surfaced as pills; created Issues + Artifacts are unified under Resources.
    expect(screen.queryByRole("button", { name: /Reference/ })).toBeNull();
    const resourcesPill = screen.getByRole("button", { name: "3 Resources" });
    expect(resourcesPill).toBeInTheDocument();

    // Open Pull Requests popup and verify ghApi-enriched title.
    fireEvent.click(prPill);
    const prDialog = await screen.findByRole("dialog", { name: "Pull Requests" });
    await waitFor(() => {
      expect(within(prDialog).getByText("bench: add multi-host throughput harness")).toBeInTheDocument();
    });
    expect(within(prDialog).getByText("telemetry: register storage latency metrics")).toBeInTheDocument();

    // Click PR row to open externally.
    fireEvent.click(within(prDialog).getByText("bench: add multi-host throughput harness"));
    expect(openUrlMod.openExternalUrl).toHaveBeenCalledWith("https://github.com/acme/monorepo/pull/122518");

    // Open Resources popup: contains Issues, Websites, and Files.
    fireEvent.click(resourcesPill);
    const resDialog = await screen.findByRole("dialog", { name: "Resources" });
    expect(within(resDialog).getByText("Issues")).toBeInTheDocument();
    expect(within(resDialog).getByText("#5466")).toBeInTheDocument();
    expect(within(resDialog).getByText("Websites")).toBeInTheDocument();
    expect(within(resDialog).getByText("Files")).toBeInTheDocument();

    const fileRow = within(resDialog).getByText("storage_session_report.md").closest("div")!;
    fireEvent.click(within(fileRow).getByRole("button", { name: "Add to Message" }));
    expect(useAgents.getState().composers.get("task-1")?.text).toBe("@storage_session_report.md ");
    expect(onFocus).toHaveBeenCalledTimes(1);

    // Reopen Resources popup and click the Markdown file row to open in editor.
    fireEvent.click(screen.getByRole("button", { name: "3 Resources" }));
    const resDialog2 = await screen.findByRole("dialog", { name: "Resources" });
    fireEvent.click(within(resDialog2).getByText("storage_session_report.md"));
    expect(openFileMock).toHaveBeenCalledWith("/repo/storage_session_report.md", { focus: true });

    // Reopen and dismiss the website artifact; count drops to 2 Resources and persists across remount.
    fireEvent.click(screen.getByRole("button", { name: "3 Resources" }));
    const resDialog3 = await screen.findByRole("dialog", { name: "Resources" });
    const webRow = within(resDialog3).getByText("Datadog Dashboard: Storage Latency").closest("div")!;
    fireEvent.click(within(webRow).getByRole("button", { name: "Remove" }));

    expect(screen.getByRole("button", { name: "2 Resources" })).toBeInTheDocument();
    unmount();

    render(<SessionAssets task={makeTask()} entries={entries} head="feat/session" />);
    expect(await screen.findByRole("button", { name: "2 Resources" })).toBeInTheDocument();
  });
});

describe("SessionAssets binary file artifacts", () => {
  const entries: AgentEntry[] = [
    {
      type: "tool",
      id: "t-doc",
      title: "Write spec",
      kind: "edit",
      status: "completed",
      locations: ["/repo/spec.docx"],
      output: null,
      diffs: [{ path: "/repo/spec.docx", added: 1, removed: 0 }],
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    resetSessionAssetsCacheForTests();
    clearDismissedAssets("task-1");
    useAgents.setState({ composers: new Map([["task-1", emptyDraft()]]) });
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    vi.spyOn(ipc, "call").mockImplementation(async (promise) => promise);
    vi.spyOn(ipc.commands, "vcsRemotes").mockResolvedValue([] as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function openArtifact() {
    render(<SessionAssets task={makeTask()} entries={entries} head="feat/session" />);
    fireEvent.click(await screen.findByRole("button", { name: "1 Resource" }));
    const dialog = await screen.findByRole("dialog", { name: "Resources" });
    fireEvent.click(within(dialog).getByText("spec.docx"));
  }

  it("opens a binary file with its application through the backend's checked command", async () => {
    const open = vi.spyOn(ipc.commands, "fsOpenWithSystem").mockResolvedValue(null as never);
    await openArtifact();
    await waitFor(() => expect(open).toHaveBeenCalledWith("/repo/spec.docx"));
    expect(openFileMock).not.toHaveBeenCalled();
  });

  it("falls back to the editor when the backend refuses the launch", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const open = vi
      .spyOn(ipc.commands, "fsOpenWithSystem")
      .mockRejectedValue({ kind: "unavailable", message: "Project is in Restricted Mode." } as never);
    await openArtifact();
    await waitFor(() => expect(openFileMock).toHaveBeenCalledWith("/repo/spec.docx", { focus: true }));
    expect(open).toHaveBeenCalledWith("/repo/spec.docx");
  });

  it("expands tilde paths with home instead of prefixing cwd, and surfaces openFile errors", async () => {
    const homeEntries: AgentEntry[] = [
      {
        type: "tool",
        id: "t-skill",
        title: "Edit SKILL.md",
        kind: "edit",
        status: "completed",
        locations: ["~/.freehand/skills/demo/SKILL.md"],
        output: null,
        diffs: [],
      },
      {
        type: "tool",
        id: "t-pdf",
        title: "Read spec.pdf",
        kind: "read",
        status: "completed",
        locations: ["~/docs/spec.pdf"],
        output: null,
        diffs: [],
      },
    ];
    expect(extractSessionAssets({ task: makeTask(), entries: homeEntries }).artifacts).toEqual([]);
    expect(extractSessionAssets({ task: makeTask(), entries: homeEntries, home: "/Users/alice" }).artifacts).toEqual([
      {
        key: "file:/Users/alice/docs/spec.pdf",
        kind: "file",
        name: "spec.pdf",
        path: "/Users/alice/docs/spec.pdf",
        rel: null,
        externalBinary: false,
      },
      {
        key: "file:/Users/alice/.freehand/skills/demo/SKILL.md",
        kind: "file",
        name: "SKILL.md",
        path: "/Users/alice/.freehand/skills/demo/SKILL.md",
        rel: null,
        externalBinary: false,
      },
    ]);

    openFileMock.mockRejectedValueOnce(new Error("Permission denied"));
    const externalEntries: AgentEntry[] = [
      {
        type: "tool",
        id: "t-ext",
        title: "Edit external SKILL.md",
        kind: "edit",
        status: "completed",
        locations: ["/Users/alice/.freehand/skills/demo/SKILL.md"],
        output: null,
        diffs: [],
      },
    ];
    render(<SessionAssets task={makeTask()} entries={externalEntries} head="feat/session" />);
    fireEvent.click(await screen.findByRole("button", { name: "1 Resource" }));
    const dialog = await screen.findByRole("dialog", { name: "Resources" });
    fireEvent.click(within(dialog).getByText("SKILL.md"));
    await waitFor(() =>
      expect(notifyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warning",
          title: "Cannot open file",
          body: "Permission denied",
        }),
      ),
    );
  });
});

describe("multi-repo PR resolution", () => {
  const execTool = (id: string, title: string): AgentEntry => ({
    type: "tool",
    id,
    title,
    kind: "execute",
    status: "completed",
    locations: [],
    output: null,
    diffs: [],
  });

  it("resolves leading cd <path> against matching repoRemotes and drops unresolvable bare numbers", () => {
    const repoRemotes = new Map<string, string | null>([
      ["/work/repos/Alpha", "git@github.com:other/alpha.git"],
      ["/work/repos/checkout-api", "git@github-personal:acme/checkout-api.git"],
      ["/work/repos/my repo", "https://github.com/acme/my-repo.git"],
    ]);
    const entries: AgentEntry[] = [
      execTool(
        "t-chained-cd",
        'cd /work/repos/checkout-api && gh pr view 410 --json title,files,body && echo "---" && gh pr view 411 --json title,files,body',
      ),
      execTool("t-quoted-cd", 'cd "my repo"; gh pr view 412'),
      execTool("t-mid-cd", "cd /work/repos/checkout-api && gh pr view 413 && cd ../Alpha && gh pr view 999"),
      execTool("t-unknown-cd", "cd /tmp/other && gh pr view 998"),
      execTool("t-dynamic-cd", 'cd "$TARGET" && gh pr view 997'),
      execTool("t-bare-non-git", "gh pr view 996"),
      execTool("t-explicit-flag", "gh pr checks 414 --repo acme/checkout-api"),
    ];

    const result = extractSessionAssets({
      task: { cwd: "/work/repos", projectRoot: "/work/repos" },
      entries,
      remoteUrl: null,
      repoRemotes,
    });

    expect(result.pullRequests.map((p) => [p.repo, p.number])).toEqual([
      ["acme/checkout-api", 414],
      ["acme/checkout-api", 413],
      ["acme/my-repo", 412],
      ["acme/checkout-api", 411],
      ["acme/checkout-api", 410],
    ]);
  });

  it("does not fall back to the alphabetically first sibling repo in a multi-repo parent folder", async () => {
    vi.clearAllMocks();
    resetSessionAssetsCacheForTests();
    clearDismissedAssets("task-parent");
    useAgents.setState({ composers: new Map([["task-parent", emptyDraft()]]) });
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    vi.spyOn(ipc, "call").mockImplementation(async (promise) => promise);
    vi.spyOn(openUrlMod, "openExternalUrl").mockResolvedValue();

    vi.spyOn(ipc.commands, "vcsRoots").mockResolvedValue([
      { root: "/work/repos/Alpha", kind: "git", head: "feat/unrelated" },
      { root: "/work/repos/checkout-api", kind: "git", head: "main" },
    ] as never);
    const vcsRemotes = vi.spyOn(ipc.commands, "vcsRemotes").mockImplementation(((repo: string | null) => {
      if (repo === "/work/repos/checkout-api") {
        return Promise.resolve([{ name: "origin", url: "git@github-personal:acme/checkout-api.git" }]);
      }
      return Promise.resolve([{ name: "origin", url: "git@github.com:other/alpha.git" }]);
    }) as never);
    const ghPrList = vi.spyOn(ipc.commands, "ghPrList").mockResolvedValue([] as never);
    const ghApi = vi.spyOn(ipc.commands, "ghApi").mockImplementation(((
      _repo: string | null,
      req: { endpoint: string },
    ) => {
      if (req.endpoint === "repos/acme/checkout-api/pulls/410") {
        return Promise.resolve(JSON.stringify({ title: "fix(api): guard timeout", state: "closed", merged: true }));
      }
      if (req.endpoint === "repos/acme/checkout-api/pulls/411") {
        return Promise.resolve(JSON.stringify({ title: "feat(api): stream metrics", state: "open", draft: false }));
      }
      return Promise.resolve("{}");
    }) as never);

    const entries: AgentEntry[] = [
      execTool(
        "t-cd-gh",
        'cd /work/repos/checkout-api && gh pr view 410 --json title,files,body && echo "---" && gh pr view 411 --json title,files,body',
      ),
      execTool("t-bare", "gh pr view 999"),
    ];

    render(
      <SessionAssets
        task={makeTask({ id: "task-parent", cwd: "/work/repos", projectRoot: "/work/repos" })}
        entries={entries}
        head="feat/unrelated"
      />,
    );

    const prPill = await screen.findByRole("button", { name: "2 Pull Requests" });
    fireEvent.click(prPill);
    const dialog = await screen.findByRole("dialog", { name: "Pull Requests" });

    await waitFor(() => {
      expect(within(dialog).getByText("feat(api): stream metrics")).toBeInTheDocument();
      expect(within(dialog).getByText("fix(api): guard timeout")).toBeInTheDocument();
    });
    expect(within(dialog).queryByText("other/alpha")).toBeNull();
    expect(within(dialog).queryByText("#999")).toBeNull();

    expect(vcsRemotes).toHaveBeenCalledWith("/work/repos/checkout-api");
    expect(vcsRemotes).not.toHaveBeenCalledWith(null);
    expect(vcsRemotes).not.toHaveBeenCalledWith("/work/repos/Alpha");
    expect(ghPrList).not.toHaveBeenCalled();
    expect(ghApi).toHaveBeenCalledWith(
      "/work/repos/checkout-api",
      expect.objectContaining({ endpoint: "repos/acme/checkout-api/pulls/411" }),
    );

    fireEvent.click(within(dialog).getByText("feat(api): stream metrics"));
    expect(openUrlMod.openExternalUrl).toHaveBeenCalledWith("https://github.com/acme/checkout-api/pull/411");
    vi.restoreAllMocks();
  });

  it("keeps linking bare numbers as today in a single-repo window and scopes nested local sessions", async () => {
    vi.clearAllMocks();
    resetSessionAssetsCacheForTests();
    clearDismissedAssets("task-single");
    useAgents.setState({ composers: new Map([["task-single", emptyDraft()]]) });
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    vi.spyOn(ipc, "call").mockImplementation(async (promise) => promise);

    vi.spyOn(ipc.commands, "vcsRoots").mockResolvedValue([
      { root: "/work/repos/checkout-api", kind: "git", head: "feat/checkout" },
    ] as never);
    const vcsRemotes = vi
      .spyOn(ipc.commands, "vcsRemotes")
      .mockResolvedValue([{ name: "origin", url: "git@github.com:acme/checkout-api.git" }] as never);
    const ghPrList = vi.spyOn(ipc.commands, "ghPrList").mockResolvedValue([] as never);
    vi.spyOn(ipc.commands, "ghApi").mockResolvedValue(
      JSON.stringify({ title: "fix(api): single repo PR", state: "open", draft: false }) as never,
    );

    render(
      <SessionAssets
        task={makeTask({ id: "task-single", cwd: "/work/repos/checkout-api", projectRoot: "/work/repos/checkout-api" })}
        entries={[execTool("t-single", "gh pr checks 512")]}
        head="feat/checkout"
      />,
    );

    const prPill = await screen.findByRole("button", { name: "1 Pull Request" });
    fireEvent.click(prPill);
    const dialog = await screen.findByRole("dialog", { name: "Pull Requests" });
    await waitFor(() => {
      expect(within(dialog).getByText("fix(api): single repo PR")).toBeInTheDocument();
    });

    expect(vcsRemotes).toHaveBeenCalledWith("/work/repos/checkout-api");
    expect(ghPrList).toHaveBeenCalledWith(
      "/work/repos/checkout-api",
      expect.objectContaining({ search: "head:feat/checkout" }),
    );
    vi.restoreAllMocks();
  });
});

describe("branch pull requests refresh", () => {
  const REPO = "/work/repos/checkout-api";
  const OTHER = "/work/repos/Alpha";

  beforeEach(() => {
    vi.clearAllMocks();
    resetSessionAssetsCacheForTests();
    clearDismissedAssets("task-1");
    useAgents.setState({ composers: new Map([["task-1", emptyDraft()]]) });
    vi.useFakeTimers();
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    vi.spyOn(ipc, "call").mockImplementation(async (promise) => promise);
    vi.spyOn(ipc.commands, "vcsRemotes").mockResolvedValue([] as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  const emit = (root: string, times = 1) =>
    act(() => {
      for (let i = 0; i < times; i++) ipc.emitLocalIdeEvent({ type: "vcsChanged", root });
    });

  async function open(roots: string[] = [REPO], overrides: Partial<AgentTask> = {}) {
    vi.spyOn(ipc.commands, "vcsRoots").mockResolvedValue(
      roots.map((root) => ({
        root,
        kind: "git",
        head: "feat/checkout",
      })) as never,
    );
    const ghPrList = vi.spyOn(ipc.commands, "ghPrList").mockResolvedValue([] as never);
    const task = makeTask({ cwd: REPO, projectRoot: REPO, ...overrides });
    const view = render(<SessionAssets task={task} entries={[]} head="feat/checkout" />);
    await advance(0);
    expect(ghPrList).toHaveBeenCalledTimes(1);
    return { ...view, task, ghPrList };
  }

  it("reads once after a burst of repository changes", async () => {
    const { ghPrList } = await open();
    ghPrList.mockClear();
    await emit(REPO, 10);
    await advance(2_000);
    expect(ghPrList).toHaveBeenCalledTimes(1);
  });

  it("ignores a change in another repository of the window", async () => {
    const { ghPrList } = await open([OTHER, REPO], {
      projectRoot: "/work/repos",
    });
    ghPrList.mockClear();
    await emit(OTHER);
    await advance(10_000);
    expect(ghPrList).not.toHaveBeenCalled();
  });

  it("reads once more after the changes that arrived during a read", async () => {
    const { ghPrList } = await open();
    ghPrList.mockClear();
    let finish = () => {};
    ghPrList.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve([] as never);
        }),
    );
    await emit(REPO);
    await advance(2_000);
    expect(ghPrList).toHaveBeenCalledTimes(1);
    await emit(REPO, 3);
    await act(async () => finish());
    await advance(2_000);
    expect(ghPrList).toHaveBeenCalledTimes(2);
  });

  it("reads at once when the turn ends", async () => {
    const { ghPrList, task, rerender } = await open([REPO], {
      status: "running",
    });
    ghPrList.mockClear();
    rerender(<SessionAssets task={{ ...task, status: "ready" }} entries={[]} head="feat/checkout" />);
    expect(ghPrList).toHaveBeenCalledTimes(1);
  });

  it("reads after a change reported for the window root", async () => {
    const { ghPrList } = await open([OTHER, REPO], {
      projectRoot: "/work/repos",
    });
    ghPrList.mockClear();
    await emit("/work/repos");
    await advance(2_000);
    expect(ghPrList).toHaveBeenCalledTimes(1);
  });

  it("drops a pending read when unmounted", async () => {
    const { ghPrList, unmount } = await open();
    ghPrList.mockClear();
    const timers = vi.getTimerCount();
    await emit(REPO);
    unmount();
    await advance(10_000);
    expect(ghPrList).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBeLessThanOrEqual(timers);
  });
});

describe("SessionAssets lazy popup enrichment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSessionAssetsCacheForTests();
    clearDismissedAssets("task-lazy");
    useAgents.setState({ composers: new Map([["task-lazy", emptyDraft()]]) });
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    vi.spyOn(ipc, "call").mockImplementation(async (promise) => promise);
    vi.spyOn(ipc.commands, "vcsRoots").mockResolvedValue([{ root: "/repo", kind: "git", head: "main" }] as never);
    vi.spyOn(ipc.commands, "vcsRemotes").mockResolvedValue([
      { name: "origin", url: "git@github.com:acme/monorepo.git" },
    ] as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("defers multi-PR and issue ghApi enrichment until the popup opens, while enriching a single PR pill eagerly", async () => {
    const ghApi = vi.spyOn(ipc.commands, "ghApi").mockImplementation(((
      _repo: string | null,
      req: { endpoint: string },
    ) => {
      if (req.endpoint.endsWith("/pulls/101")) {
        return Promise.resolve(JSON.stringify({ title: "PR 101 title", state: "open", draft: false, merged: false }));
      }
      if (req.endpoint.endsWith("/pulls/102")) {
        return Promise.resolve(JSON.stringify({ title: "PR 102 title", state: "open", draft: false, merged: false }));
      }
      return Promise.resolve("{}");
    }) as never);

    const singlePrEntries: AgentEntry[] = [
      {
        type: "tool",
        id: "t1",
        title: "gh pr checks 101",
        kind: "execute",
        status: "completed",
        locations: [],
        output: "",
        diffs: [],
      },
    ];
    const singleView = render(
      <SessionAssets task={makeTask({ id: "task-lazy" })} entries={singlePrEntries} head="main" />,
    );
    await waitFor(() =>
      expect(ghApi).toHaveBeenCalledWith(
        "/repo",
        expect.objectContaining({ endpoint: "repos/acme/monorepo/pulls/101" }),
      ),
    );
    singleView.unmount();

    ghApi.mockClear();
    resetSessionAssetsCacheForTests();

    const multiPrEntries: AgentEntry[] = [
      {
        type: "tool",
        id: "t1",
        title: "gh pr checks 101",
        kind: "execute",
        status: "completed",
        locations: [],
        output: "",
        diffs: [],
      },
      {
        type: "tool",
        id: "t2",
        title: "gh pr checks 102",
        kind: "execute",
        status: "completed",
        locations: [],
        output: "",
        diffs: [],
      },
      {
        type: "tool",
        id: "t3",
        title: "gh issue create -R acme/monorepo",
        kind: "execute",
        status: "completed",
        locations: [],
        output: "https://github.com/acme/monorepo/issues/55",
        diffs: [],
      },
    ];
    render(<SessionAssets task={makeTask({ id: "task-lazy" })} entries={multiPrEntries} head="main" />);
    const prPill = await screen.findByRole("button", { name: "2 Pull Requests" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(ghApi).not.toHaveBeenCalled();

    fireEvent.click(prPill);
    const prDialog = await screen.findByRole("dialog", { name: "Pull Requests" });
    await waitFor(() => {
      expect(within(prDialog).getByText("PR 101 title")).toBeInTheDocument();
      expect(within(prDialog).getByText("PR 102 title")).toBeInTheDocument();
    });
  });
});
