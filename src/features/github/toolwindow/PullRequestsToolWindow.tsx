/**
 * The Pull Requests tool window shell (IntelliJ's `GHPRToolWindowFactory` /
 * `GHPRToolWindowTabComponentFactory`): gh availability states, the repository selector
 * (projects with several GitHub remotes), then the content tabs — the list tab named after
 * the repository, `#N` tabs and "New Pull Request at {repo}" — in the header.
 */
import { useEffect, useRef, type RefObject } from "react";
import type { GhProjectAccountStatus } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { IconButton, Spinner, Tabs, showContextMenu, type MenuItem } from "@/ui";
import { CreatePanel } from "../create/CreatePanel";
import { DetailsPanel } from "../details/DetailsPanel";
import { ListPanel } from "../list/ListPanel";
import { setProjectGithubAccount, useGhProjectAccount } from "../data/account";
import { reloadList, useGhPrList } from "../data/list";
import { cancelBusy, useGhBusy } from "../data/local";
import { repositoryDisplayName } from "../data/model";
import { cachedDetails } from "../data/pullRequest";
import { disconnect, nameWithOwner, useGhRepository } from "../data/repository";
import { closeTab, selectTab, tabId, useGhTabs, type GhTabId } from "./store";
import { GithubConnectionGate, useGhSignIn } from "./GithubConnectionGate";
import styles from "./ToolWindow.module.css";

function BusyBanner() {
  const busy = useGhBusy((s) => s.busy);
  if (!busy) return null;
  return (
    <div className={styles.banner} role="status">
      <Spinner size={12} />
      <span>{busy.title}</span>
      <span className={styles.bannerText}>{busy.line}</span>
      <IconButton icon="close" size="small" title="Cancel" onClick={cancelBusy} />
    </div>
  );
}

/** Calls `onShown` whenever `ref` becomes visible (the tool window shown, its tab selected). */
export function useOnShown(ref: RefObject<HTMLElement | null>, onShown: () => void) {
  const callback = useRef(onShown);
  useEffect(() => {
    callback.current = onShown;
  });
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let visible = el.offsetParent !== null;
    const ro = new ResizeObserver(() => {
      const now = el.offsetParent !== null;
      if (now && !visible) callback.current();
      visible = now;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
}

function Connected() {
  const tabs = useGhTabs((s) => s.tabs);
  const active = useGhTabs((s) => s.active);
  const listRef = useRef<HTMLDivElement>(null);
  // IntelliJ refreshes the list whenever its tab is selected or the window is shown with it.
  useOnShown(listRef, () => {
    if (useGhPrList.getState().loaded) void reloadList();
  });
  const pr = tabs.find((t) => tabId(t) === active);
  return (
    <div className={styles.root}>
      <BusyBanner />
      <div ref={listRef} className={`${styles.content} ${styles.listTab}`} hidden={active !== "list"}>
        <ListPanel />
      </div>
      {pr?.kind === "pr" && (
        <div className={styles.content}>
          <DetailsPanel key={pr.number} number={pr.number} />
        </div>
      )}
      {pr?.kind === "create" && (
        <div className={styles.content}>
          <CreatePanel />
        </div>
      )}
    </div>
  );
}

/** The tool window's content. */
export function PullRequestsToolWindow() {
  return (
    <GithubConnectionGate>
      <Connected />
    </GithubConnectionGate>
  );
}

/** The tab's context menu: Close Tab / Close Other Tabs for `#N` and New Pull Request tabs. */
function tabMenu(id: GhTabId, all: GhTabId[]): MenuItem[] {
  return [
    { label: "Close Tab", disabled: id === "list", run: () => closeTab(id) },
    {
      label: "Close Other Tabs",
      disabled: all.filter((t) => t !== "list" && t !== id).length === 0,
      run: () => all.forEach((t) => t !== id && closeTab(t)),
    },
  ];
}

/** The header of a window without a connection: its tabs replace the title, so one tab carries it. */
export function TitleTab({ title }: { title: string }) {
  return (
    <Tabs
      variant="compact"
      layout="fit"
      className={styles.tabs}
      aria-label={title}
      activeId="title"
      onSelect={() => {}}
      items={[{ id: "title", label: title, closable: false }]}
    />
  );
}

/** Header content: the closable content tabs while connected. */
export function PullRequestsTabs() {
  const connection = useGhRepository((s) => s.connection);
  const remotes = useGhRepository((s) => s.remotes);
  const tabs = useGhTabs((s) => s.tabs);
  const active = useGhTabs((s) => s.active);
  if (!connection) return <TitleTab title="Pull Requests" />;
  const repo = repositoryDisplayName(remotes, connection.coordinates);
  const ids: GhTabId[] = ["list", ...tabs.map(tabId)];
  return (
    <Tabs
      variant="compact"
      layout="fit"
      className={styles.tabs}
      aria-label="Pull request tabs"
      activeId={active}
      onSelect={(id) => selectTab(id as GhTabId)}
      onClose={(id) => closeTab(id as GhTabId)}
      onContextMenu={(id, e) => showContextMenu(e, tabMenu(id as GhTabId, ids))}
      items={[
        { id: "list", label: repo, verbatim: true, tooltip: nameWithOwner(connection.coordinates), closable: false },
        ...tabs.map((t) =>
          t.kind === "pr"
            ? {
                id: tabId(t),
                label: `#${t.number}`,
                closable: true,
                tooltip: cachedDetails(t.number)?.title,
              }
            : { id: tabId(t), label: tx`New Pull Request at ${repo}`, closable: true },
        ),
      ]}
    />
  );
}

/** Account switcher badge shown in GitHub tool window headers when multiple accounts or a project account exist. */
export function GithubAccountBadge() {
  const connection = useGhRepository((s) => s.connection);
  const status = useGhProjectAccount((s) => s.status);
  const signIn = useGhSignIn();
  if (!connection) return null;
  const showAccount = (status?.accounts.length ?? 0) > 1 || !!status?.configuredAccount;
  const activeLogin = connection.currentUser.login || status?.effectiveAccount || "";
  const suggested = !status?.configuredAccount ? (status?.suggestedAccount ?? null) : null;
  if (!showAccount || !status || !activeLogin) return signIn.dialog;
  return (
    <>
      <button
        type="button"
        className={styles.accountBadge}
        title={suggested ? tx`Use ${suggested} for this project` : tx`GitHub account: @${activeLogin}`}
        onClick={(e) => {
          const configured = status.configuredAccount;
          const defaultLogin = status.accounts.find((a) => a.active)?.login ?? null;
          const autoLabel = defaultLogin ? tx`Automatic (${defaultLogin})` : tx("Automatic");
          const items: MenuItem[] = [
            ...(suggested
              ? [
                  {
                    label: tx`Use ${suggested} for this project`,
                    verbatim: true,
                    run: () => void setProjectGithubAccount(suggested),
                  },
                  { kind: "separator" as const },
                ]
              : []),
            {
              label: autoLabel,
              verbatim: true,
              checked: configured === "",
              run: () => void setProjectGithubAccount(""),
            },
            ...status.accounts.map((a) => ({
              label: `@${a.login}`,
              verbatim: true,
              checked: configured === a.login,
              run: () => void setProjectGithubAccount(a.login),
            })),
            ...(status.ghInstalled
              ? [
                  { kind: "separator" as const },
                  {
                    label: "Add account…",
                    run: signIn.start,
                  },
                ]
              : []),
          ];
          showContextMenu(e, items);
        }}
      >
        @{activeLogin}
      </button>
      {signIn.dialog}
    </>
  );
}

/** Title actions: account switcher (when multi-account), Create Pull Request… (+) and Select Opened Pull Request. */
export function PullRequestsHeaderActions() {
  const connection = useGhRepository((s) => s.connection);
  if (!connection) return null;
  return (
    <>
      <GithubAccountBadge />
      <IconButton icon="plus" size="small" iconSize={16} action="github.createPullRequest" />
      <IconButton icon="locate" size="small" iconSize={16} action="github.selectOpenedPullRequest" />
    </>
  );
}

/** The "⋮" menu's own items: suggested account (if any) and Change Repository or Account…. */
export function headerMenu(
  s: Pick<ReturnType<typeof useGhRepository.getState>, "connection" | "remotes">,
  acct?: GhProjectAccountStatus | null,
): MenuItem[] {
  if (!s.connection) return NONE;
  const suggested = !acct?.configuredAccount ? (acct?.suggestedAccount ?? null) : null;
  const multipleAccounts = (acct?.accounts.length ?? 0) > 1 || !!acct?.configuredAccount;
  if (!suggested && s.remotes.length <= 1 && !multipleAccounts) return NONE;
  return [
    ...(suggested
      ? [
          {
            label: tx`Use ${suggested} for this project`,
            verbatim: true,
            run: () => void setProjectGithubAccount(suggested),
          },
        ]
      : []),
    ...CHANGE_REPOSITORY,
  ];
}

const NONE: MenuItem[] = [];
const CHANGE_REPOSITORY: MenuItem[] = [
  { label: "Change Repository or Account…", run: () => void executeAction("github.changeRepository") },
];

/** "Change Repository or Account…": forgets the choice and shows the selector. */
export function changeRepository() {
  disconnect({ forget: true });
}
