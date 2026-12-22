import { useEffect, useMemo, useRef, useState } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Commit } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { notifications, type EditorInput } from "@/workbench/contributions";
import {
  Dialog,
  EmptyState,
  IconButton,
  SearchField,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tree,
  T,
  copyText,
  showContextMenu,
} from "@/ui";
import { openDialog } from "./dialogs";

import { commitRepo, type RepoCommit } from "./multiRoot";
import { currentRepoRoot } from "./store";
import { repositoryPath } from "./repositoryPaths";
import { firstLineOf, languageFor, viewerBase } from "./cm";
import styles from "./GitLog.module.css";
import diffStyles from "./DiffEditor.module.css";
import { editorIn, usePaneFind } from "@/editor/core/view/paneFind";
import { choosePaths } from "@/platform/choosePath";
import { openLogTab } from "./logStore";
import { openRevisionFile, type RevisionData } from "./revisionInput";

export async function openExternalLog() {
  const paths = await choosePaths({ title: tx("Open Git Log"), directory: true });
  if (!paths.length) return;
  try {
    const roots = await Promise.all(paths.map((path) => call(commands.vcsOpenExternalLog(path))));
    openLogTab("external", roots.join(", "), "editor", roots);
  } catch (error) {
    notifications().notify({ group: "vcs", level: "error", title: "Could not open Git log", body: String(error) });
  }
}

export function browseRepositoryAt(commit: Commit) {
  const repo = commitRepo(commit) ?? currentRepoRoot();
  if (!repo) return;
  openDialog((close) => (
    <RevisionBrowser repo={repo} revision={commit.id} external={(commit as RepoCommit).readOnly} onClose={close} />
  ));
}

function RevisionBrowser({
  repo,
  revision,
  external,
  onClose,
}: {
  repo: string;
  revision: string;
  external?: boolean;
  onClose: () => void;
}) {
  const [directories, setDirectories] = useState<Record<string, string[]>>({});
  const files = directories[""] ?? null;
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [searchFiles, setSearchFiles] = useState<string[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void call(commands.vcsRevisionChildren(repo, revision, ""))
      .then((files) => {
        if (alive) setDirectories({ "": files });
      })
      .catch((error) => {
        if (alive) setError(String(error));
      });
    return () => {
      alive = false;
    };
  }, [repo, revision]);
  useEffect(() => {
    if (!query || searchFiles) return;
    let alive = true;
    const timer = setTimeout(
      () =>
        void call(commands.vcsRevisionFiles(repo, revision))
          .then((files) => {
            if (alive) setSearchFiles(files);
          })
          .catch((error) => {
            if (alive) setError(String(error));
          }),
      250,
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [query, searchFiles, repo, revision]);
  const tree = useMemo(
    () =>
      (query ? (searchFiles ?? []) : (files ?? [])).filter(
        (path) => !query || path.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
      ),
    [files, query, searchFiles],
  );
  const load = async (path: string) => {
    const children = await call(commands.vcsRevisionChildren(repo, revision, path.replace(/\/$/, "")));
    setDirectories((current) => ({ ...current, [path]: children }));
  };
  const open = (path: string) => openRevisionFile(repo, revision, path, external);
  return (
    <Dialog open title={tx`Repository at ${revision.slice(0, 8)}`} onClose={onClose} width={1000}>
      <div style={{ height: "min(70vh, 640px)", display: "flex", flexDirection: "column" }}>
        <SearchField
          value={query}
          onChange={setQuery}
          placeholder="Search repository files"
          aria-label="Search repository files"
        />
        {error ? (
          <div role="alert">{error}</div>
        ) : !files ? (
          <Spinner />
        ) : (
          <SplitGroup orientation="horizontal" id="git-revision-browser" storageKey="openidea.vcs.revisionBrowserSplit">
            <SplitPanel id="files" defaultSize="30%" minSize="20%">
              <Tree
                roots={tree}
                getKey={(n) => n}
                getLabel={(n) => n.replace(/\/$/, "").split("/").at(-1)!}
                getChildren={(n) => directories[n]}
                isExpandable={(n) => n.endsWith("/")}
                loadChildren={load}
                onSelectionChange={(_, n) => {
                  if (n && !n.endsWith("/")) setSelected(n);
                }}
                onActivate={(n) => {
                  if (!n.endsWith("/")) open(n);
                }}
                onContextMenu={(node, _selection, e) => {
                  if (!node) return;
                  e.preventDefault();
                  showContextMenu(e, [
                    { label: "Open Revision in Editor", disabled: node.endsWith("/"), run: () => open(node) },
                    { label: "Copy Path", run: () => copyText(node) },
                    {
                      label: "Show History",
                      run: () => openLogTab("history", repositoryPath(repo, node.replace(/\/$/, "")), "editor"),
                    },
                  ]);
                }}
                aria-label="Repository files"
              />
            </SplitPanel>
            <SplitHandle />
            <SplitPanel id="source" minSize="30%">
              {selected ? (
                <div className={styles.filesPane}>
                  <div className={styles.detailsBar}>
                    {selected}
                    <IconButton icon="external-link" title="Open Revision in Editor" onClick={() => open(selected)} />
                  </div>
                  <RevisionSource key={selected} repo={repo} revision={revision} path={selected} />
                </div>
              ) : (
                <EmptyState>
                  <T>Select a file to view its repository version</T>
                </EmptyState>
              )}
            </SplitPanel>
          </SplitGroup>
        )}
      </div>
    </Dialog>
  );
}

export function GitRevisionEditor({ input }: { input: EditorInput }) {
  return <RevisionSource {...(input.data as RevisionData)} />;
}

function RevisionSource({ repo, revision, path, external }: RevisionData) {
  const host = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const key = `${repo}\0${revision}\0${path}`;
  const find = usePaneFind(`revision:${key}`, root, () => editorIn(host.current));
  const findKeys = find.keys;
  const [error, setError] = useState<{ key: string; message: string } | null>(null);
  useEffect(() => {
    let alive = true;
    let view: EditorView | null = null;
    const absolute = repositoryPath(repo, path);
    const content = async () => {
      if (external) await call(commands.vcsOpenExternalLog(repo));
      return call(commands.vcsFileAt(absolute, revision));
    };
    void content()
      .then(async (text) => [text, await languageFor(absolute, text == null ? null : firstLineOf(text))] as const)
      .then(([text, language]) => {
        if (!alive || !host.current) return;
        view = new EditorView({
          parent: host.current,
          state: EditorState.create({
            doc: text ?? "",
            extensions: [
              viewerBase({ readOnly: true, path: absolute, findBar: true }),
              findKeys(0),
              ...(language ? [language] : []),
            ],
          }),
        });
      })
      .catch((error) => {
        if (alive) setError({ key, message: String(error) });
      });
    return () => {
      alive = false;
      view?.destroy();
    };
  }, [repo, revision, path, external, key, findKeys]);
  return (
    <div className={styles.revisionSource} ref={root} onKeyDown={find.onKeyDown}>
      {error?.key === key && <div role="alert">{error.message}</div>}
      {find.isOpen() && (
        <div className={diffStyles.findRow}>
          <div>{find.panel()}</div>
        </div>
      )}
      <div className={styles.revisionSource} ref={host} />
    </div>
  );
}
