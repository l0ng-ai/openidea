/**
 * GitHub pull requests, ported from IntelliJ's GitHub plugin: the Pull Requests tool window
 * (list, `#N` details tabs, New Pull Request), the timeline editor, review in the diff
 * viewer and review mode. GitHub is reached through gh (`api/`), cached per repository
 * and pull request (`data/`); shared components live in `ui/`, the shell in `toolwindow/`.
 *
 * Action ids map IntelliJ's (`Github.PullRequest.Show` → `github.pullRequest.show`);
 * `github.pullRequests`, `.createPullRequest`, `.checkoutPullRequest`, `.openInBrowser`
 * and `.refresh` are the Git › GitHub menu's.
 */
import "./ui/palette.css";
import { ISSUE_KIND, issueData } from "./issues/input";
import { registerActions, type Action } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { whileGitEnabled } from "@/platform/gitEnabled";
import { lazyComponent } from "@/ui";
import { githubCloneSource } from "./clone/source";
import {
  maybeEditorService,
  registerCloneSource,
  registerEditorKind,
  registerGitLogChecks,
  registerOverlay,
  registerToolWindow,
} from "@/workbench/contributions";
import { useGithubShell } from "./shell";
import { githubHandler, handlerContextKey } from "./toolwindow/handlers";
import { GithubDialogHost } from "./ui/dialogs";
import { activateSettingsPages } from "./settingsPages";

const WINDOW = "pullRequests";
const ISSUES_WINDOW = "githubIssues";
const ACTIONS_WINDOW = "githubActions";
const TIMELINE_KIND = "github.timeline";
const WHEN = "projectOpen";
const CONNECTED = "projectOpen && githubConnected";
const IN_WINDOW = `activeToolWindow == '${WINDOW}'`;
const IN_ISSUES_WINDOW = `activeToolWindow == '${ISSUES_WINDOW}'`;

/** The pull requests UI and data load after start-up (or on first use); registrations stay here. */
type Runtime = typeof import("./runtime");
let runtime: Runtime | null = null;
let loading: Promise<Runtime> | null = null;
let dispose: (() => void) | null = null;
let active = false;

function load(): Promise<Runtime> {
  return (loading ??= import("./runtime").then(
    (m) => {
      runtime = m;
      if (active && !dispose) dispose = m.activate();
      return m;
    },
    (e: unknown) => {
      loading = null; // A failed chunk load may succeed later.
      throw e;
    },
  ));
}

type ActionSpec = Omit<Action, "run"> & { run?: Action["run"] };

function actions(): ActionSpec[] {
  return [
    {
      id: "github.issue.create",
      title: "New Issue on GitHub…",
      category: "GitHub",
      icon: "plus",
      when: CONNECTED,
      run: async () => (await import("./issues/actions")).newIssue(),
    },
    {
      id: "github.issue.show",
      title: "View Issue",
      description: "View issue description and comments",
      category: "GitHub",
      when: CONNECTED,
      run: async ({ arg }) => (await import("./issues/actions")).openIssue(arg),
    },
    {
      id: "github.issue.createBranch",
      title: "Create Branch from Issue…",
      category: "GitHub",
      icon: "branch",
      when: CONNECTED,
      enabled: ({ arg }) => Boolean(arg) || maybeEditorService()?.activeInput?.()?.kind === ISSUE_KIND,
      run: async ({ arg }) => (await import("./issues/actions")).createIssueBranch(arg),
    },
    {
      id: "github.issue.openInBrowser",
      title: "View Issue in Browser",
      category: "GitHub",
      icon: "external-link",
      when: CONNECTED,
      run: async ({ arg }) => (await import("./issues/actions")).openIssueInBrowser(arg),
    },
    {
      id: "github.issue.copyUrl",
      title: "Copy Issue URL",
      category: "GitHub",
      icon: "copy",
      when: CONNECTED,
      run: async ({ arg }) => (await import("./issues/actions")).copyIssueUrl(arg),
    },
    {
      id: "github.issue.refresh",
      title: "Refresh Issues List",
      category: "GitHub",
      icon: "refresh",
      keywords: ["refresh list", "reload"],
      when: WHEN,
      keyWhen: IN_ISSUES_WINDOW,
      run: async () => (await import("./issues/actions")).refreshIssues(),
    },
    // Git › GitHub
    {
      // Github.View.Pull.Request
      id: "github.pullRequests",
      title: "View Pull Requests",
      category: "GitHub",
      icon: "toolwindow-pull-requests",
      keywords: ["github", "pr", "review", "merge request", "code review"],
      when: WHEN,
    },
    {
      // Github.Create.Pull.Request
      id: "github.createPullRequest",
      title: "Create Pull Request…",
      category: "GitHub",
      icon: "plus",
      keywords: ["github", "pr", "new pull request", "start pull request", "merge request", "code review"],
      when: WHEN,
      keyWhen: IN_WINDOW,
    },
    {
      id: "github.checkoutPullRequest",
      title: "Checkout Pull Request…",
      description: "Checks out the selected pull request, a number given as argument, or asks for one.",
      category: "GitHub",
      icon: "branch",
      keywords: ["github", "pr"],
      when: WHEN,
    },
    {
      // Github.Open.In.Browser
      id: "github.openInBrowser",
      title: "Open on GitHub",
      category: "GitHub",
      icon: "external-link",
      when: WHEN,
    },
    {
      // Github.Create.Gist
      id: "github.createGist",
      title: "Create Gist…",
      description: "Shares the selection, the file or the selected files as a GitHub gist.",
      category: "GitHub",
      keywords: ["github", "gist", "snippet", "share", "paste"],
      when: WHEN,
    },
    {
      // Github.Share
      id: "github.shareProject",
      title: "Share Project on GitHub",
      description: "Creates a GitHub repository for the project, adds it as a remote and pushes.",
      category: "GitHub",
      keywords: ["github", "share", "publish", "create repository", "new repository", "push"],
      when: WHEN,
    },
    {
      id: "github.actions.show",
      title: "GitHub Actions",
      description: "Workflow runs of the current branch, their job logs and re-runs.",
      category: "GitHub",
      icon: "toolwindow-github-actions",
      keywords: ["github", "actions", "workflow", "ci", "checks", "runs", "logs"],
      when: WHEN,
    },
    {
      id: "github.actions.refresh",
      title: "Refresh Workflow Runs",
      category: "GitHub",
      icon: "refresh",
      when: CONNECTED,
    },
    {
      id: "github.actions.rerunFailedJobs",
      title: "Re-run Failed Jobs",
      category: "GitHub",
      // The tool window's buttons: they act on its selection, which only it shows.
      hidden: true,
      icon: "rerun",
      when: CONNECTED,
    },
    {
      id: "github.actions.rerunAllJobs",
      title: "Re-run All Jobs",
      category: "GitHub",
      hidden: true,
      icon: "rerun",
      when: CONNECTED,
    },
    {
      id: "github.actions.rerunJob",
      title: "Re-run Job",
      category: "GitHub",
      hidden: true,
      icon: "run",
      when: CONNECTED,
    },
    {
      id: "github.actions.openInBrowser",
      title: "Open Workflow Run in Browser",
      category: "GitHub",
      icon: "external-link",
      when: CONNECTED,
    },
    {
      // Github.PullRequest.List.Reload
      id: "github.refresh",
      title: "Refresh Pull Requests List",
      category: "GitHub",
      icon: "refresh",
      keywords: ["refresh list", "reload"],
      when: WHEN,
      keyWhen: `${IN_WINDOW} && githubPrTab == 'list'`,
    },
    // Tool window
    {
      // GHPRSwitchRemoteAction
      id: "github.changeRepository",
      title: "Change Repository or Account…",
      category: "GitHub",
      when: WHEN,
    },
    {
      // pull.request.select.action
      id: "github.selectOpenedPullRequest",
      title: "Select Opened Pull Request",
      category: "GitHub",
      icon: "locate",
      when: `${CONNECTED} && githubTimelineActive`,
    },
    // A pull request
    {
      // Github.PullRequest.Show
      id: "github.pullRequest.show",
      title: "View Pull Request",
      description: "View pull request information and timeline",
      category: "GitHub",
      when: CONNECTED,
    },
    {
      // Github.PullRequest.Timeline.Show
      id: "github.pullRequest.showTimeline",
      title: "View Timeline",
      description: "View pull request timeline",
      category: "GitHub",
      icon: "github-timeline",
      when: CONNECTED,
    },
    {
      // Github.PullRequest.Details.Reload
      id: "github.pullRequest.refresh",
      title: "Refresh Pull Request",
      category: "GitHub",
      icon: "refresh",
      when: CONNECTED,
      keyWhen: `${IN_WINDOW} && githubPrTab == 'pr'`,
    },
    {
      // Github.PullRequest.Timeline.Update
      id: "github.pullRequest.timeline.refresh",
      title: "Refresh Timeline",
      description: "Check for new timeline events",
      category: "GitHub",
      icon: "refresh",
      when: `${CONNECTED} && githubTimelineActive`,
      keyWhen: "editorAreaFocus",
    },
    {
      // Github.PullRequest.Open.Link
      id: "github.pullRequest.openInBrowser",
      title: "View Pull Request in Browser",
      category: "GitHub",
      icon: "external-link",
      keywords: ["open pull request in github"],
      when: CONNECTED,
    },
    {
      // Github.PullRequest.Copy.Link
      id: "github.pullRequest.copyUrl",
      title: "Copy Pull Request URL",
      category: "GitHub",
      icon: "copy",
      when: CONNECTED,
    },
    {
      // Github.PullRequest.CheckoutBranch
      id: "github.pullRequest.checkoutBranch",
      title: "Checkout Branch",
      description: "Fetch and checkout the pull request branch",
      category: "GitHub",
      icon: "branch",
      when: CONNECTED,
    },
    {
      // Github.PullRequest.OpenInWorktree
      id: "github.pullRequest.openInWorktree",
      title: "Open in Worktree",
      description: "Fetch and open the pull request branch in a Git worktree",
      category: "GitHub",
      when: CONNECTED,
    },
    {
      // GitHub.Timeline.DeleteMergedBranch
      id: "github.pullRequest.deleteMergedBranch",
      title: "Delete Branch",
      description: "Delete the merged branch on GitHub",
      category: "GitHub",
      icon: "trash",
      hidden: true,
      when: CONNECTED,
    },
    // Implemented by other parts (`provideGithubHandler`)
    {
      // Github.PullRequest.Review.Submit
      id: "github.pullRequest.submitReview",
      title: "Submit Review…",
      category: "GitHub",
      // The details panel's popup; without it (the branch popup in review mode) one of its own.
      when: `${CONNECTED} && (${handlerContextKey("submitReview")} || githubCurrentBranchPullRequest)`,
    },
    {
      // Github.PullRequest.Changed.MarkViewed.Toggle
      id: "github.pullRequest.toggleViewed",
      title: "Toggle viewed/not viewed state",
      description: "Toggle viewed/not viewed state for the selection or file",
      category: "GitHub",
      // The file of the focused review diff, else the details panel's selection.
      when: `${CONNECTED} && (${handlerContextKey("toggleViewed")} || githubReviewDiff)`,
    },
    {
      // Github.Pull.Request.Show.In.Toolwindow
      id: "github.pullRequest.showInToolWindow",
      title: "Show Pull Request in the Tool Window",
      category: "GitHub",
      icon: "toolwindow-pull-requests",
      when: `${CONNECTED} && ${handlerContextKey("showCurrentBranchPullRequest")}`,
      run: () => githubHandler("showCurrentBranchPullRequest")?.(),
    },
    {
      // Github.Pull.Request.Branch.Update
      id: "github.pullRequest.updateBranch",
      title: "Update to Enable Review Mode…",
      category: "GitHub",
      icon: "github-warning",
      when: `${CONNECTED} && ${handlerContextKey("updateReviewBranch")}`,
      run: () => githubHandler("updateReviewBranch")?.(),
    },
    {
      // Github.Pull.Request.Review.In.Editor.Toggle
      id: "github.pullRequest.reviewMode",
      title: "Review Mode",
      category: "GitHub",
      when: `${CONNECTED} && ${handlerContextKey("toggleReviewMode")}`,
      toggled: () => githubHandler("isReviewModeOn")?.() ?? false,
      run: () => githubHandler("toggleReviewMode")?.(),
    },
  ];
}

const lazyView = (name: "PullRequestsToolWindow" | "PullRequestsTabs" | "PullRequestsHeaderActions") =>
  lazyComponent<{ id: string }>(() => import("./toolwindow/PullRequestsToolWindow").then((m) => m[name]));

const lazyIssueView = (name: "IssuesToolWindow" | "IssuesHeaderTabs" | "IssuesHeaderActions") =>
  lazyComponent<{ id: string }>(() => import("./issues/IssuesToolWindow").then((m) => m[name]));

const useHeaderMenu = () => useGithubShell((s) => s.headerMenu);

export function activate(): () => void {
  active = true;
  setContext("githubPrTab", "list");
  const disposers = [
    activateSettingsPages(),
    registerEditorKind({
      kind: TIMELINE_KIND,
      component: lazyComponent(() => import("./timeline/TimelineEditor").then((m) => m.TimelineEditor)),
      title: (input) =>
        runtime?.timeline.title(input) ?? `#${(input.data as { number?: number } | undefined)?.number ?? "?"}`,
      icon: (input) => runtime?.timeline.icon(input) ?? "github-timeline",
    }),
    registerOverlay({ id: "github.dialogs", component: GithubDialogHost }),
    // Pull requests, GitHub clone and actions need Git (Settings › Git › Enable Git integration).
    whileGitEnabled(() => {
      const git = [
        registerCloneSource(githubCloneSource),
        registerGitLogChecks(lazyComponent(() => import("./LogCommitChecks").then((m) => m.LogCommitChecks))),
        registerToolWindow({
          id: WINDOW,
          title: "Pull Requests",
          icon: "toolwindow-pull-requests",
          anchor: "left",
          order: 2,
          stripe: "onUse",
          component: lazyView("PullRequestsToolWindow"),
          headerContent: lazyView("PullRequestsTabs"),
          headerActions: lazyView("PullRequestsHeaderActions"),
          headerMenu: useHeaderMenu,
        }),
        registerEditorKind({
          kind: ISSUE_KIND,
          component: lazyComponent(() => import("./issues/IssueEditor").then((m) => m.IssueEditor)),
          title: (input) => {
            const d = issueData(input);
            return d ? `${d.title} #${d.number}` : "GitHub Issues";
          },
          icon: (input) => (issueData(input)?.state === "CLOSED" ? "issue-closed" : "issue-open"),
        }),
        registerToolWindow({
          id: ISSUES_WINDOW,
          title: "GitHub Issues",
          icon: "toolwindow-github-issues",
          anchor: "left",
          order: 3,
          stripe: "onUse",
          component: lazyIssueView("IssuesToolWindow"),
          headerContent: lazyIssueView("IssuesHeaderTabs"),
          headerActions: lazyIssueView("IssuesHeaderActions"),
          headerMenu: useHeaderMenu,
        }),
        registerToolWindow({
          id: ACTIONS_WINDOW,
          title: "GitHub Actions",
          icon: "toolwindow-github-actions",
          anchor: "bottom",
          stripe: "onUse",
          component: lazyComponent<{ id: string }>(() =>
            import("./actions/ActionsToolWindow").then((m) => m.ActionsToolWindow),
          ),
        }),
        registerActions(actions().map((a) => ({ ...a, run: a.run ?? (async (c) => (await load()).runs[a.id]!(c)) }))),
      ];
      return () => git.reverse().forEach((d) => d());
    }),
  ];
  // Review mode follows the current branch: start once the window is up.
  const idle = typeof requestIdleCallback === "function" ? requestIdleCallback : (f: () => void) => setTimeout(f, 200);
  idle(() => void load().catch((e: unknown) => console.error("could not load GitHub", e)));
  return () => {
    active = false;
    dispose?.();
    dispose = null;
    disposers.reverse().forEach((d) => d());
  };
}
