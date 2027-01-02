import { useEffect, useRef, useState, type ReactNode } from "react";
import type { GhAvailability } from "@/platform/ipc";
import { isCancelled } from "@/platform/ipc";
import { GH_MANUAL_INSTALL_URL, installGhTool } from "@/platform/ghTool";
import { tx } from "@/platform/i18n";
import { Button, EmptyState, Select, Spinner, T } from "@/ui";
import { CliSignInDialog } from "@/workbench/CliSignInDialog";
import {
  loadProjectGithubAccount,
  projectAccountOptions,
  refreshAfterGithubSignIn,
  setProjectGithubAccount,
  useGhProjectAccount,
} from "../data/account";
import { connect, repositoryKey, refreshConnection, sameRepository, useGhRepository } from "../data/repository";
import { repositoryDisplayName } from "../data/model";
import { openInBrowser } from "../data/local";
import styles from "./ToolWindow.module.css";

export function useGhSignIn() {
  const [open, setOpen] = useState(false);
  const prevLoginsRef = useRef<Set<string>>(new Set());
  const start = () => {
    prevLoginsRef.current = new Set((useGhProjectAccount.getState().status?.accounts ?? []).map((a) => a.login));
    setOpen(true);
  };
  const dialog = open ? (
    <CliSignInDialog
      target={{ kind: "gh" }}
      onClose={() => setOpen(false)}
      onCompleted={() => {
        const beforeRev = useGhProjectAccount.getState().revision;
        void refreshAfterGithubSignIn(prevLoginsRef.current).finally(() => {
          // `setProjectGithubAccount` already bumps `revision` (which triggers `refreshConnection` in runtime.ts);
          // refresh explicitly when the active account changed under `Automatic` without changing `revision`.
          if (useGhProjectAccount.getState().revision === beforeRev) {
            void refreshConnection();
          }
        });
      }}
    />
  ) : null;
  return { start, dialog };
}

function ProjectAccountInline({ onAddAccount }: { onAddAccount?: () => void }) {
  const status = useGhProjectAccount((s) => s.status);
  const saving = useGhProjectAccount((s) => s.saving);
  if (!status || (status.accounts.length === 0 && !(onAddAccount && status.ghInstalled))) return null;
  const suggested = !status.configuredAccount ? status.suggestedAccount : null;
  return (
    <div className={styles.accountInline}>
      {suggested && (
        <Button
          size="small"
          variant="primary"
          disabled={saving}
          onClick={() => void setProjectGithubAccount(suggested)}
        >
          {tx`Use ${suggested} for this project`}
        </Button>
      )}
      <div className={styles.accountInlineRow}>
        {status.accounts.length > 0 && (
          <Select
            aria-label="GitHub account"
            value={status.configuredAccount}
            disabled={saving}
            options={projectAccountOptions(status)}
            onChange={(next) => void setProjectGithubAccount(next)}
          />
        )}
        {onAddAccount && status.ghInstalled && (
          <Button size="small" disabled={saving} onClick={onAddAccount}>
            <T>{status.accounts.length > 0 ? "Add account…" : "Sign In…"}</T>
          </Button>
        )}
      </div>
      {status.configuredAccount && (
        <div className={styles.hint}>
          <T>
            Passes this account&apos;s GH_TOKEN to processes started in this project (terminals, agents, Git, and run
            configurations).
          </T>
        </div>
      )}
    </div>
  );
}

function Unavailable({
  availability,
  onSignIn,
  issues,
}: {
  issues: boolean;
  availability: GhAvailability;
  onSignIn: () => void;
}) {
  const [installingGh, setInstallingGh] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const installGh = () => {
    if (installingGh) return;
    setInstallingGh(true);
    setInstallError(null);
    void installGhTool()
      .promise.then((installed) => {
        if (installed) {
          void loadProjectGithubAccount();
          void refreshConnection();
        }
      })
      .catch((e: unknown) => {
        if (!isCancelled(e)) setInstallError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setInstallingGh(false));
  };
  const retry = (
    <Button size="small" onClick={() => void refreshConnection()}>
      <T>Retry</T>
    </Button>
  );
  switch (availability.kind) {
    case "notInstalled":
      return (
        <EmptyState
          title="GitHub CLI is not installed"
          actions={
            <>
              <Button size="small" variant="primary" disabled={installingGh} onClick={installGh}>
                {installingGh ? (
                  <>
                    <Spinner size={12} /> <T>Installing…</T>
                  </>
                ) : (
                  <T>Install GitHub CLI</T>
                )}
              </Button>
              <Button size="small" onClick={() => void openInBrowser(GH_MANUAL_INSTALL_URL)}>
                <T>Download manually…</T>
              </Button>
              {retry}
            </>
          }
        >
          <T>{issues ? "GitHub Issues uses the" : "Pull requests use the"}</T> <code>gh</code>{" "}
          <T>command line tool. Install it, then run</T> <code>gh auth login</code>.
          {installError && <div className={styles.hint}>{installError}</div>}
        </EmptyState>
      );
    case "notLoggedIn":
      return (
        <EmptyState
          title="Not logged in to GitHub"
          actions={
            <>
              <Button size="small" variant="primary" onClick={onSignIn}>
                <T>Sign In…</T>
              </Button>
              {retry}
            </>
          }
        >
          <T>
            {issues
              ? "Sign in with GitHub CLI to view issues."
              : "Sign in with GitHub CLI to view and review pull requests."}
          </T>
          <ProjectAccountInline />
        </EmptyState>
      );
    case "notGitHub":
      return (
        <EmptyState title="No GitHub repository" actions={retry}>
          <div>
            <T>This project has no remote on GitHub.</T>
          </div>
          <div className={styles.hint}>{availability.message}</div>
        </EmptyState>
      );
    case "error":
      return (
        <EmptyState title="Could not reach GitHub" actions={retry}>
          <div>{availability.message}</div>
          <ProjectAccountInline onAddAccount={onSignIn} />
        </EmptyState>
      );
    default:
      return null;
  }
}

/** IntelliJ's repository selector: the repositories (owner always shown), project account, and "View Pull Requests". */
function RepositorySelector({ onSignIn, connectLabel }: { onSignIn: () => void; connectLabel: string }) {
  const remotes = useGhRepository((s) => s.remotes);
  const defaultRemote = useGhRepository((s) => s.defaultRemote);
  const connecting = useGhRepository((s) => s.connecting);
  const error = useGhRepository((s) => s.connectionError);
  const status = useGhProjectAccount((s) => s.status);
  const savingAccount = useGhProjectAccount((s) => s.saving);
  const [chosen, setChosen] = useState<string | null>(null);
  const value =
    chosen ??
    repositoryKey(remotes.find((r) => sameRepository(r, defaultRemote)) ?? remotes[0] ?? { owner: "", name: "" });
  const target = remotes.find((r) => repositoryKey(r) === value);
  // Remotes on more than one host (an Enterprise server and github.com) say which.
  const hosts = new Set(remotes.map((r) => r.host ?? "github.com")).size > 1;
  return (
    <div className={styles.selector}>
      {status && (status.accounts.length > 0 || status.ghInstalled) && (
        <>
          <div className={styles.selectorRow}>
            {status.accounts.length > 0 && (
              <Select
                aria-label="GitHub account"
                value={status.configuredAccount}
                disabled={savingAccount}
                options={projectAccountOptions(status)}
                onChange={(next) => void setProjectGithubAccount(next)}
              />
            )}
            {status.ghInstalled && (
              <Button size="small" disabled={savingAccount} onClick={onSignIn}>
                <T>{status.accounts.length > 0 ? "Add account…" : "Sign In…"}</T>
              </Button>
            )}
            {!status.configuredAccount && status.suggestedAccount && (
              <Button
                size="small"
                disabled={savingAccount}
                onClick={() => void setProjectGithubAccount(status.suggestedAccount!)}
              >
                {tx`Use ${status.suggestedAccount} for this project`}
              </Button>
            )}
          </div>
          {status.configuredAccount && (
            <div className={styles.hint}>
              <T>
                Passes this account&apos;s GH_TOKEN to processes started in this project (terminals, agents, Git, and
                run configurations).
              </T>
            </div>
          )}
        </>
      )}
      <div className={styles.selectorRow}>
        <Select
          value={value}
          options={remotes.map((r) => ({
            value: repositoryKey(r),
            verbatim: true,
            label: `${repositoryDisplayName(remotes, r, true)}${hosts ? ` · ${r.host ?? "github.com"}` : ""}`,
          }))}
          onChange={setChosen}
          aria-label="Repository"
        />
        <Button
          size="small"
          variant="primary"
          disabled={!target || connecting}
          onClick={() => target && void connect(target)}
        >
          <T>{connectLabel}</T>
        </Button>
        {connecting && <Spinner size={14} />}
      </div>
      {error && <div className={styles.error}>{error}</div>}
    </div>
  );
}

export function GithubConnectionGate({ children, issues = false }: { children: ReactNode; issues?: boolean }) {
  const availability = useGhRepository((s) => s.availability);
  const checking = useGhRepository((s) => s.checking);
  const connected = useGhRepository((s) => !!s.connection);
  const connecting = useGhRepository((s) => s.connecting);
  const signIn = useGhSignIn();
  useEffect(() => {
    if (!useGhProjectAccount.getState().status) void loadProjectGithubAccount();
    // An action that opened this window may be connecting already; a second check would cancel its own.
    const { availability, checking } = useGhRepository.getState();
    if (!availability && !checking) void refreshConnection();
  }, []);
  if (!availability)
    return (
      <div className={styles.loading}>
        {checking && <Spinner size={14} />} {tx("Connecting to GitHub…")}
      </div>
    );
  if (availability.kind !== "ready")
    return (
      <>
        <Unavailable issues={issues} availability={availability} onSignIn={signIn.start} />
        {signIn.dialog}
      </>
    );
  if (connected) return <>{children}</>;
  if (connecting)
    return (
      <div className={styles.loading}>
        <Spinner size={14} /> {tx("Connecting to GitHub…")}
      </div>
    );
  return (
    <>
      <RepositorySelector connectLabel={issues ? "View GitHub Issues" : "View Pull Requests"} onSignIn={signIn.start} />
      {signIn.dialog}
    </>
  );
}
