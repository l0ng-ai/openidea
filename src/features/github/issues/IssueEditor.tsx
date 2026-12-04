import { useCallback, useState } from "react";
import { tx } from "@/platform/i18n";
import type { EditorInput } from "@/workbench/contributions";
import { Button, EmptyState, IconButton, Spinner, T } from "@/ui";
import { executeAction } from "@/platform/actions";
import { currentUserHasPermission, repositoryKey, useGhRepository, type GHConnection } from "../data/repository";
import { openInBrowser } from "../data/local";
import { CommentEditor, CommentItem, submitShortcut } from "../timeline/comments";
import { LabelChip } from "../ui/chips";
import timeline from "../timeline/Timeline.module.css";
import { issueDetails, postIssueComment, type IssueComment } from "./api";
import { issueData } from "./input";
import { usePages } from "./usePages";
import styles from "./Issues.module.css";

export function IssueEditor({ input }: { input: EditorInput }) {
  const data = issueData(input);
  const connection = useGhRepository((s) => s.connection);
  if (!connection || !data || repositoryKey(connection.coordinates) !== data.repository)
    return <EmptyState title="Connect GitHub Issues to this repository" />;
  return <Discussion key={input.key + connection.currentUser.login} connection={connection} number={data.number} />;
}

function Discussion({ connection, number }: { connection: GHConnection; number: number }) {
  const fetchPage = useCallback(
    (cursor: string | null) => issueDetails(connection.coordinates, number, cursor),
    [connection, number],
  );
  const page = usePages(fetchPage);
  const [posted, setPosted] = useState<IssueComment[]>([]);
  const issue = page.items[0];
  const retry = (
    <Button size="small" onClick={() => void page.more()}>
      <T>Retry</T>
    </Button>
  );
  if (!issue)
    return (
      <div className={timeline.placeholder}>
        {page.loading ? (
          <Spinner />
        ) : (
          <EmptyState title="Could not load issue" actions={retry}>
            {page.error}
          </EmptyState>
        )}
      </div>
    );
  const seen = new Set<string>();
  const comments: IssueComment[] = [];
  for (const item of page.items) {
    for (const c of item.comments.nodes) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      comments.push(c);
    }
  }
  return (
    <div className={timeline.scroll}>
      <div className={timeline.column}>
        <h2 className={timeline.title}>
          {issue.title}{" "}
          <a
            className={timeline.link}
            href={issue.url}
            onClick={(e) => {
              e.preventDefault();
              void openInBrowser(issue.url);
            }}
          >
            #{number}
          </a>
        </h2>
        <div className={styles.metadata}>
          <T>{issue.state === "OPEN" ? "Open" : "Closed"}</T>
          {issue.labels.nodes.map((l) => (
            <LabelChip key={l.name} label={l} />
          ))}
          {issue.assignees.nodes.map((u) => (
            <span key={u.login}>@{u.login}</span>
          ))}
          <Button
            size="small"
            icon="branch"
            onClick={() =>
              void executeAction("github.issue.createBranch", {
                repository: repositoryKey(connection.coordinates),
                number: issue.number,
                title: issue.title,
                state: issue.state,
              })
            }
          >
            <T>Create Branch…</T>
          </Button>
          <IconButton size="small" title="Refresh" icon="refresh" onClick={() => void page.refresh()} />
        </div>
        <CommentItem
          author={issue.author}
          createdAt={issue.createdAt}
          body={issue.body}
          emptyText="No description provided"
        />
        {comments.map((c) => (
          <CommentItem key={c.id} {...c} />
        ))}
        {page.error && (
          <div className={timeline.status} role="alert">
            {page.error}
            {retry}
          </div>
        )}
        {page.next && !page.error && (
          <div className={timeline.status}>
            <Button size="small" disabled={page.loading} onClick={() => void page.more()}>
              <T>Load more comments</T>
            </Button>
          </div>
        )}
        {posted
          .filter((c) => !seen.has(c.id))
          .map((c) => (
            <CommentItem key={c.id} {...c} />
          ))}
        {(!issue.locked || currentUserHasPermission("WRITE")) && (
          <div className={timeline.composer}>
            <CommentEditor
              showAvatar
              clearOnSubmit
              submitLabel="Comment"
              submitHint={tx`${submitShortcut()} to comment`}
              onSubmit={async (text) => {
                const comment = await postIssueComment(issue.id, text);
                setPosted((prev) => [...prev, comment]);
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
