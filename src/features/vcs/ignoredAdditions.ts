import { onEditorEvent } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { ask } from "@/workbench/messages";
import { baseName, dirName, relTo } from "./model";
import { runOp } from "./ops";
import { repoOf, useVcs, vcsKindOf } from "./store";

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

    const rule = relTo(repo, path);
    const question = tx`Unstage the new files matched by ${rule}? Git will ignore them and keep the local copies.`;
    const title = tx("Unstage Ignored Files");
    const body = [question, "", ...files.map((file) => relTo(repo, file))].join("\n");
    const { button } = await ask({
      title,
      body,
      buttons: [{ id: "unstage", label: "Unstage", primary: true }],
      focusCancel: true,
      signal,
    });
    if (signal.aborted || repoOf(path) !== repo) return;
    if (button !== "unstage") {
      declined.set(path, new Set(matches));
      return;
    }
    await runOp(title, () => call(commands.vcsUnstageIgnoredAdditions(path, files)));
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
