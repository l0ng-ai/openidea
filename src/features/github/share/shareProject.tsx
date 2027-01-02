/**
 * Git › GitHub › Share Project on GitHub (IntelliJ's `GHShareProjectUtil`): asks for the
 * repository, initializes Git when needed, confirms what will be pushed (the branch's
 * commits, or the files of an initial commit), then creates the repository through
 * `gh api`, adds it as a remote and pushes the branch with its upstream set.
 */
import { Channel } from "@tauri-apps/api/core";
import { useState } from "react";
import { logConsole, runRemote } from "@/features/vcs/ops";
import { discoverRoots } from "@/features/vcs/store";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId, type Commit_Serialize, type Remote } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import { basename, useProject } from "@/platform/project";
import { Checkbox, Dialog, Input, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { errorMessage, rest } from "../api/client";
import { refreshConnection, useGhRepository } from "../data/repository";
import { openDialog } from "../ui/dialogs";
import styles from "../ui/ui.module.css";
import {
  containingRoot,
  defaultRepositoryName,
  githubRemote,
  remoteNameProblem,
  remotePath,
  repositoryNameProblem,
} from "./model";

interface ShareForm {
  name: string;
  remote: string;
  description: string;
  private: boolean;
}

interface CreatedRepository {
  html_url: string;
  clone_url: string;
  full_name: string;
}

const notify = (n: Parameters<ReturnType<typeof notifications>["notify"]>[0]) =>
  notifications().notify({ group: "vcs", key: "github-share", userInitiated: true, ...n });

/** The commits the confirmation lists; the push takes the whole branch. */
const SHOWN_COMMITS = 50;

function ShareDialog(props: {
  folder: string;
  login: string;
  remotes: string[];
  init: boolean;
  onDone: (v: ShareForm | null) => void;
}) {
  const [form, setForm] = useState<ShareForm>({
    name: defaultRepositoryName(props.folder),
    remote: props.remotes.includes("origin") ? "github" : "origin",
    description: "",
    private: true,
  });
  const set = <K extends keyof ShareForm>(k: K, v: ShareForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const problem = repositoryNameProblem(form.name) ?? remoteNameProblem(form.remote, props.remotes);
  return (
    <Dialog
      open
      title="Share Project on GitHub"
      onClose={() => props.onDone(null)}
      width={480}
      buttons={[
        { label: "Share", role: "default", disabled: !!problem, onClick: () => props.onDone(form) },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <label className={styles.fieldLabel}>
          <T>Repository name:</T>
        </label>
        <Input
          data-autofocus
          aria-label="Repository name"
          value={form.name}
          onChange={(e) => set("name", e.target.value)}
        />
        <Checkbox label="Private" checked={form.private} onChange={(v) => set("private", v)} />
        <label className={styles.fieldLabel}>
          <T>Remote:</T>
        </label>
        <Input aria-label="Remote" value={form.remote} onChange={(e) => set("remote", e.target.value)} />
        <label className={styles.fieldLabel}>
          <T>Description:</T>
        </label>
        <textarea
          aria-label={tx("Description")}
          className={styles.textarea}
          rows={3}
          value={form.description}
          onChange={(e) => set("description", e.target.value)}
        />
        <div className={styles.fieldLabel}>{tx`Share by: ${props.login}`}</div>
        {props.init && (
          <div className={styles.fieldLabel}>
            <T>The project folder is not a Git repository yet; one will be created.</T>
          </div>
        )}
        {problem && <div className={styles.error}>{problem}</div>}
      </div>
    </Dialog>
  );
}

/** A file of the initial commit: its absolute path and its path in the repository. */
interface NewFile {
  path: string;
  rel: string;
}

type Push = { kind: "commits"; branch: string; commits: Commit_Serialize[] } | { kind: "files"; files: NewFile[] };

interface Confirmed {
  /** Absolute paths. */
  files: string[];
  message: string;
}

function ConfirmDialog(props: { target: string; form: ShareForm; push: Push; onDone: (v: Confirmed | null) => void }) {
  const files = props.push.kind === "files" ? props.push.files : [];
  const [checked, setChecked] = useState(() => new Set(files.map((f) => f.path)));
  const [message, setMessage] = useState("Initial commit");
  const toggle = (f: string, on: boolean) =>
    setChecked((s) => {
      const next = new Set(s);
      if (on) next.add(f);
      else next.delete(f);
      return next;
    });
  const ok = props.push.kind === "commits" || (checked.size > 0 && !!message.trim());
  const { target } = props;
  const { remote } = props.form;
  return (
    <Dialog
      open
      title="Push to GitHub"
      onClose={() => props.onDone(null)}
      width={560}
      buttons={[
        {
          label: "Create and Push",
          role: "default",
          disabled: !ok,
          onClick: () => props.onDone({ files: [...checked], message }),
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <div>
          {props.form.private
            ? tx`A private repository ${target} will be created and added as remote ${remote}.`
            : tx`A public repository ${target} will be created and added as remote ${remote}.`}
        </div>
        {props.push.kind === "commits" ? (
          <>
            <div className={styles.fieldLabel}>
              {tx`Branch ${props.push.branch} will be pushed with these commits:`}
            </div>
            <ul className={styles.shareList} aria-label={tx("Commits to push")}>
              {props.push.commits.slice(0, SHOWN_COMMITS).map((c) => (
                <li key={c.id}>
                  <code>{c.shortId}</code> {c.summary}
                </li>
              ))}
              {props.push.commits.length > SHOWN_COMMITS && (
                <li>
                  <T>…and older commits</T>
                </li>
              )}
            </ul>
          </>
        ) : (
          <>
            <div className={styles.fieldLabel}>
              <T>Files of the initial commit:</T>
            </div>
            <ul className={styles.shareList} aria-label={tx("Files to commit")}>
              {files.map((f) => (
                <li key={f.path}>
                  <Checkbox label={f.rel} checked={checked.has(f.path)} onChange={(on) => toggle(f.path, on)} />
                </li>
              ))}
            </ul>
            <label className={styles.fieldLabel}>
              <T>Commit message:</T>
            </label>
            <textarea
              aria-label={tx("Commit message")}
              className={styles.textarea}
              rows={2}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
            />
          </>
        )}
      </div>
    </Dialog>
  );
}

/** The repository holding the project folder (the folder itself or one above it), once there is one. */
async function projectRepository(root: string): Promise<string | null> {
  const roots = await call(commands.vcsRoots()).catch(() => []);
  return containingRoot(
    root,
    roots.map((r) => r.root),
  );
}

export async function shareProject(): Promise<void> {
  const project = useProject.getState().project;
  if (!project) return;
  let user: { login: string; html_url: string };
  try {
    // A GitHub Enterprise project shares to its server: find the project's repository first.
    if (!useGhRepository.getState().availability) await refreshConnection();
    user = await rest<{ login: string; html_url: string }>("GET", "user");
  } catch (e) {
    notify({ level: "error", title: "Couldn't reach GitHub", body: errorMessage(e) });
    return;
  }
  const host = new URL(user.html_url).hostname;
  let repo = await projectRepository(project.root);
  const remotes: Remote[] = repo ? await call(commands.vcsRemotes(repo)).catch(() => []) : [];
  const existing = githubRemote(remotes, host);
  if (existing) {
    const path = remotePath(existing.url);
    const url = path ? `https://${host}/${path}` : null;
    notify({
      level: "info",
      title: "The project is already on GitHub",
      body: tx`Remote ${existing.name}: ${existing.url}`,
      actions: url ? [{ label: "Open on GitHub", run: () => void openExternalUrl(url) }] : [],
    });
    return;
  }

  const form = await openDialog<ShareForm>((done) => (
    <ShareDialog
      folder={basename(project.root)}
      login={user.login}
      remotes={remotes.map((r) => r.name)}
      init={!repo}
      onDone={done}
    />
  ));
  if (!form) return;
  const name = form.name.trim();
  const remote = form.remote.trim();

  let created: CreatedRepository | null = null;
  try {
    if (!repo) {
      await call(commands.vcsInit(project.root));
      await discoverRoots();
      repo = await projectRepository(project.root);
      if (!repo) throw new Error(tx("The new Git repository was not detected"));
    }
    const branch = await call(commands.vcsBranchInfo(repo));
    if (!branch.head) throw new Error(tx("Check out a branch first"));
    const push: Push = branch.headCommit
      ? {
          kind: "commits",
          branch: branch.head,
          commits: await call(
            commands.vcsLog(repo, {
              branch: branch.head,
              path: null,
              author: null,
              text: null,
              skip: 0,
              limit: SHOWN_COMMITS + 1,
            }),
          ),
        }
      : {
          kind: "files",
          files: (await call(commands.vcsStatus()))
            .filter((f) => f.path.startsWith(repo!) && (f.unstaged === "untracked" || f.staged === "added"))
            .map((f) => ({ path: f.path, rel: f.relPath }))
            .sort((a, b) => a.rel.localeCompare(b.rel)),
        };
    const confirmed = await openDialog<Confirmed>((done) => (
      <ConfirmDialog target={`${user.login}/${name}`} form={form} push={push} onDone={done} />
    ));
    if (!confirmed) return;

    if (push.kind === "files") {
      await call(
        commands.vcsCommit(
          repo,
          confirmed.message.trim(),
          {
            amend: false,
            signOff: false,
            author: null,
            runHooks: true,
            // Only the checked files: whatever else is staged (or hidden from the list) stays out.
            exclude: [repo],
            stage: confirmed.files,
          },
          nextRequestId(),
          new Channel<string>((text) => logConsole("out", text)),
        ),
      );
    }
    const made = await rest<CreatedRepository>("POST", "user/repos", {
      name,
      description: form.description.trim(),
      private: form.private,
    });
    created = made;
    await call(commands.vcsEditRemote(repo, { op: "add", name: remote, url: made.clone_url }));
    const pushed = await runRemote(
      {
        op: "pushBranch",
        branch: branch.head,
        revision: null,
        force_with_lease: false,
        target: branch.head,
        remote,
        set_upstream: true,
      },
      `${branch.head} → ${remote}/${branch.head}`,
      [repo],
    );
    if (!pushed) return; // runRemote reported the failure; the repository and remote stay for a retry.
    notify({
      level: "info",
      title: "Shared project on GitHub",
      body: made.html_url,
      actions: [{ label: "Open on GitHub", run: () => void openExternalUrl(made.html_url) }],
    });
  } catch (e) {
    const url = created?.html_url;
    const error = errorMessage(e);
    notify({
      level: "error",
      title: "Couldn't share the project on GitHub",
      body: url ? tx`Repository ${url} was created, but: ${error}` : error,
      actions: url ? [{ label: "Open on GitHub", run: () => void openExternalUrl(url) }] : [],
    });
  }
}
