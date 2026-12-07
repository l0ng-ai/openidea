/**
 * An issue list row, matching `PullRequestRow`:
 * First line: title (with truncation tooltip) + labels icon on the left; CLOSED pill,
 * up to 2 assignee avatars and comment counter on the right. Second line:
 * `#N · created {date}, by {login}`.
 */
import { memo } from "react";
import { Icon } from "@/ui";
import { Avatar, AvatarStack, AVATAR_SIZE } from "../ui/Avatar";
import { labelColor, StateTag } from "../ui/chips";
import { prettyDate } from "../ui/prettyDate";
import { HoverBalloon, type BalloonItem } from "../list/HoverBalloon";
import { assigneesTitle, infoLine, labelsTitle } from "../list/model";
import { titleTooltip } from "../list/PullRequestRow";
import styles from "../list/List.module.css";
import type { IssueRow } from "./api";
import { issueCommentsTooltip } from "./model";

const MAX_AVATARS = 2;

export const IssueRowView = memo(function IssueRowView({ issue }: { issue: IssueRow }) {
  const labels = issue.labels?.nodes ?? [];
  const assignees = issue.assignees?.nodes ?? [];
  const comments = issue.comments?.totalCount ?? 0;

  const labelItems: BalloonItem[] = labels.map((l) => ({
    key: l.id || l.name,
    icon: (
      <span className={styles.tintedIcon} style={{ color: labelColor(l) }}>
        <Icon name="branch-label" size={16} />
      </span>
    ),
    text: l.name,
  }));

  const assigneeItems: BalloonItem[] = assignees.map((u) => ({
    key: u.id || u.login,
    icon: <Avatar url={u.avatarUrl} name={u.login} size={AVATAR_SIZE.BASE} title={null} />,
    text: u.login,
  }));

  return (
    <div className={styles.row} data-issue={issue.number}>
      <div className={styles.line}>
        <div className={styles.left}>
          <span className={styles.title} onPointerEnter={titleTooltip}>
            {issue.title}
          </span>
          {labels.length > 0 && (
            <HoverBalloon title={labelsTitle(labels.length)} items={labelItems} className={styles.icon}>
              <Icon name="branch-label" size={16} />
            </HoverBalloon>
          )}
        </div>
        <div className={styles.right}>
          <StateTag state={issue.state} isDraft={false} />
          {assignees.length > 0 && (
            <HoverBalloon title={assigneesTitle(assignees.length)} items={assigneeItems} className={styles.icon}>
              <AvatarStack
                max={MAX_AVATARS}
                size={AVATAR_SIZE.BASE}
                items={assignees.map((u) => ({ key: u.id || u.login, url: u.avatarUrl, name: u.login }))}
                title={null}
              />
            </HoverBalloon>
          )}
          <span className={styles.comments} data-tooltip={issueCommentsTooltip(comments)}>
            <Icon name="review-comment" size={16} />
            {comments}
          </span>
        </div>
      </div>
      <div className={styles.info}>
        {issue.createdAt
          ? infoLine(issue.number, prettyDate(issue.createdAt), issue.author?.login)
          : `#${issue.number}`}
      </div>
    </div>
  );
});
