/** A task's Plan editor tab: the plan document rendered as Markdown, with the plan file one click away. */
import { call, commands } from "@/platform/ipc";
import { useTx } from "@/platform/i18n";
import { Button, EmptyState, Icon, Spinner, T } from "@/ui";
import { editorService, type EditorInput } from "@/workbench/contributions";
import { useEffect, useState } from "react";
import { Markdown } from "./Markdown";
import { latestPlanDocument } from "./planDocument";
import styles from "./Session.module.css";
import { loadEntries, useAgents } from "./store";

interface PlanTabData {
  task: string;
  path?: string;
  markdown?: string;
}

export function PlanTab({ input }: { input: EditorInput }) {
  const tx = useTx();
  const data = (input.data ?? {}) as Partial<PlanTabData>;
  const taskId = data.task ?? "";
  const task = useAgents((s) => s.tasks.get(taskId));
  const entries = useAgents((s) => s.entries.get(taskId) ?? null);
  const revision = useAgents((s) => s.entryRevisions.get(taskId) ?? 0);
  const connected = useAgents((s) => s.loaded);
  const [loaded, setLoaded] = useState<{ path: string; text?: string; error?: string } | null>(null);

  useEffect(() => {
    if (connected && taskId && !useAgents.getState().entries.has(taskId)) {
      void loadEntries(taskId).catch(() => undefined);
    }
  }, [connected, taskId]);

  const current = latestPlanDocument(entries);
  const path = data.path ?? current?.path ?? null;
  useEffect(() => {
    if (!path) return;
    let live = true;
    void call(commands.fsReadText(path)).then(
      (text) => live && setLoaded({ path, text }),
      (error: unknown) => live && setLoaded({ path, error: String(error) }),
    );
    return () => {
      live = false;
    };
  }, [path, revision]);

  if (!task) return <EmptyState title="This agent task no longer exists" />;
  const file =
    path && loaded?.path === path
      ? loaded.text !== undefined
        ? { text: loaded.text }
        : { error: loaded.error ?? "" }
      : null;
  const fallback = data.markdown || current?.markdown || "";
  const markdown = file && "text" in file && file.text !== undefined ? file.text : fallback;
  const error = file && "error" in file && !markdown ? file.error || tx("Couldn't load the plan") : null;
  const loading = !!path && !file && !fallback;

  const openFile = () => {
    if (path) void editorService().openFile(path, { focus: true });
  };

  return (
    <div className={styles.planDoc} data-testid="plan-document">
      <div className={styles.planDocHeader}>
        <span className={styles.planDocTitle}>
          <Icon name="plan" size={14} />
          <T>Plan</T>
        </span>
        {path && (
          <Button size="small" variant="primary" onClick={openFile}>
            <T>Open File</T>
          </Button>
        )}
      </div>
      <div className={styles.planDocBody}>
        {loading ? (
          <div className={styles.planDocStatus} role="status">
            <Spinner size={14} />
            <T>Loading plan…</T>
          </div>
        ) : error ? (
          <div className={styles.planDocStatus} role="alert">
            {error}
          </div>
        ) : markdown.trim() ? (
          <div className={styles.planDocContent}>
            <Markdown
              text={markdown}
              cwd={task.cwd}
              projectRoot={task.projectRoot}
              isolation={task.isolation}
              sessionKey={task.id}
            />
          </div>
        ) : (
          <EmptyState title={tx("This plan has no content yet.")} />
        )}
      </div>
    </div>
  );
}
