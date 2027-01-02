import { onEditorEvent } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { baseName, dirName, relTo } from "./model";
import { runOp } from "./ops";
import { repoOf, useVcs, vcsKindOf } from "./store";

const MAX_LISTED = 5;

/** A save can make a staged addition ignorable, but only the user can take it out of the index. */
export function installIgnoredAdditions() {
  const declined = new Map<string, Set<string>>();
  let session = new AbortController();
  let queue = Promise.resolve();

  async function check(path: string, signal: AbortSignal) {
    const { available, operations } = useVcs.getState();
    const repo = repoOf(path);
    if (signal.aborted || !useProject.getState().project?.trusted || !available || !repo || vcsKindOf(repo) !== "git")
      return;
    if (operations[repo]) return;

    // The saved rule and an immediately preceding git add can both predate the next status refresh.
    const additions = await call(commands.vcsIgnoredAdditions(path));
    if (signal.aborted || repoOf(path) !== repo) return;
    const directory = dirName(path) + "/";
    const matches = additions.filter((file) => file.startsWith(directory) && repoOf(file) === repo);
    const previous = declined.get(path);
    const files = matches.filter((file) => !previous?.has(file));
    const skipped = new Set(matches.filter((file) => previous?.has(file)));
    if (skipped.size) declined.set(path, skipped);
    else declined.delete(path);
    if (!files.length) return;

    // Offered once per set of files: a later save asks again only about newly matched ones.
    declined.set(path, new Set(matches));
    const rule = relTo(repo, path);
    const title = tx("Unstage Ignored Files");
    const shown = files.slice(0, MAX_LISTED).map((file) => relTo(repo, file));
    if (files.length > MAX_LISTED) shown.push("…");
    notifications().notify({
      group: "vcs",
      level: "info",
      key: `vcs.ignoredAdditions:${path}`,
      title,
      body: `${tx`Unstage the new files matched by ${rule}? Git will ignore them and keep the local copies.`} ${shown.join(", ")}`,
      actions: [
        {
          label: tx("Unstage"),
          run: () => {
            if (signal.aborted || repoOf(path) !== repo) return;
            void runOp(title, () => call(commands.vcsUnstageIgnoredAdditions(path, files)));
          },
        },
      ],
    });
  }

  const stopEditor = onEditorEvent((event) => {
    if (event.type !== "docSaved" || baseName(event.path) !== ".gitignore") return;
    // Save All can write several nested ignore files. Present one question at a time.
    const { signal } = session;
    queue = queue
      .then(() => check(event.path, signal))
      .catch((error) => {
        console.warn("Could not check staged additions against .gitignore", error);
      });
  });
  const stopProject = useProject.subscribe((state, previous) => {
    if (state.project === previous.project) return;
    session.abort();
    session = new AbortController();
    declined.clear();
  });
  return () => {
    stopEditor();
    stopProject();
    session.abort();
  };
}
