/**
 * Create Gist…: posts the editor selection (else the whole file) or the files the menu
 * targets as a gist through `gh api`, then opens / copies its URL as the dialog chose.
 */
import { useState } from "react";
import { activeEditor, editorsFor } from "@/editor/api";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import { basename } from "@/platform/project";
import { Checkbox, Dialog, Input, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { errorMessage, rest } from "../api/client";
import { refreshConnection, useGhRepository } from "../data/repository";
import { openDialog } from "../ui/dialogs";
import styles from "../ui/ui.module.css";
import { gistBody, loadGistOptions, saveGistOptions, type GistFile, type GistOptions } from "./model";

/** The text of `path`: its open editor's (unsaved edits included), else the file on disk; null for folders and unreadable files. */
async function fileText(path: string): Promise<string | null> {
  const open = editorsFor(path)[0];
  if (open) return open.view.state.doc.toString();
  try {
    return await call(commands.fsReadText(path));
  } catch {
    return null;
  }
}

/** The menu's paths (`arg`), else the active editor's selection or whole document. */
export async function gistFiles(arg: unknown): Promise<GistFile[]> {
  const paths = typeof arg === "string" ? [arg] : Array.isArray(arg) ? arg.filter((p) => typeof p === "string") : [];
  if (!paths.length) {
    const ed = activeEditor();
    if (!ed) return [];
    const { state } = ed.view;
    const sel = state.selection.main;
    return [
      { name: basename(ed.ctx.path), content: sel.empty ? state.doc.toString() : state.sliceDoc(sel.from, sel.to) },
    ];
  }
  const texts = await Promise.all(paths.map(fileText));
  return paths.flatMap((p, i) => (texts[i] === null ? [] : [{ name: basename(p), content: texts[i]! }]));
}

interface GistDialogResult extends GistOptions {
  fileName: string;
  description: string;
}

function GistDialog(props: { fileName: string | null; onDone: (v: GistDialogResult | null) => void }) {
  const [fileName, setFileName] = useState(props.fileName ?? "");
  const [description, setDescription] = useState("");
  const [opts, setOpts] = useState(loadGistOptions);
  const flag = (k: keyof GistOptions) => (v: boolean) => setOpts((o) => ({ ...o, [k]: v }));
  return (
    <Dialog
      open
      title="Create Gist"
      onClose={() => props.onDone(null)}
      width={460}
      buttons={[
        {
          label: "Create Gist",
          role: "default",
          disabled: props.fileName !== null && !fileName.trim(),
          onClick: () => props.onDone({ ...opts, fileName, description }),
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        {props.fileName !== null && (
          <>
            <label className={styles.fieldLabel}>
              <T>Filename:</T>
            </label>
            <Input aria-label="Filename" value={fileName} onChange={(e) => setFileName(e.target.value)} />
          </>
        )}
        <label className={styles.fieldLabel}>
          <T>Description:</T>
        </label>
        <textarea
          data-autofocus
          aria-label={tx("Description")}
          className={styles.textarea}
          rows={4}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
        <Checkbox label="Secret" checked={opts.secret} onChange={flag("secret")} />
        <Checkbox label="Open in browser" checked={opts.openInBrowser} onChange={flag("openInBrowser")} />
        <Checkbox label="Copy URL" checked={opts.copyUrl} onChange={flag("copyUrl")} />
      </div>
    </Dialog>
  );
}

const notify = (n: Parameters<ReturnType<typeof notifications>["notify"]>[0]) =>
  notifications().notify({ group: "vcs", key: "github-gist", userInitiated: true, ...n });

export async function createGist(arg: unknown): Promise<void> {
  const files = (await gistFiles(arg)).filter((f) => f.content.trim());
  if (!files.length) {
    notify({ level: "warning", title: "Nothing to put in a gist", body: tx("Select some text or a non-empty file.") });
    return;
  }
  const single = files.length === 1 ? files[0]!.name : null;
  const choice = await openDialog<GistDialogResult>((done) => <GistDialog fileName={single} onDone={done} />);
  if (!choice) return;
  const { fileName, description, ...opts } = choice;
  saveGistOptions(opts);
  const named = single === null ? files : [{ ...files[0]!, name: fileName }];
  let url: string;
  try {
    // A GitHub Enterprise project's gists go to its server: find the project's repository first.
    if (!useGhRepository.getState().availability) await refreshConnection();
    url = (await rest<{ html_url: string }>("POST", "gists", gistBody(named, description, opts.secret))).html_url;
  } catch (e) {
    notify({ level: "error", title: "Couldn't create the gist", body: errorMessage(e) });
    return;
  }
  if (opts.copyUrl) await writeClipboardText(url);
  if (opts.openInBrowser) await openExternalUrl(url);
  notify({
    level: "info",
    title: opts.secret ? "Secret gist created" : "Public gist created",
    body: url,
    actions: [
      { label: "Open in Browser", run: () => void openExternalUrl(url) },
      { label: "Copy URL", run: () => void writeClipboardText(url) },
    ],
  });
}
