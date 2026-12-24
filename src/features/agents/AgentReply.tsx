import { useEffect, useState } from "react";
import type { RowTask } from "./session/shared";
import { useFormFactor } from "@/platform/formFactor";
import { useProject } from "@/platform/project";
import { IconButton, Menu, type MenuItem } from "@/ui";
import { Markdown } from "./Markdown";
import { useReadAloud } from "./readAloud";
import { copyReplyAction, readReplyAloudAction, type CopyReply } from "./replyActions";
import { replyOperations, type ReplyTurn } from "./model";
import styles from "./Session.module.css";

export function AgentReply({
  text,
  streaming,
  cwd,
  task,
  sessionKey,
  entryIndex,
  reply,
  turnCount = 0,
  onDiagramDrawn,
  actions = true,
}: {
  text: string;
  streaming?: boolean;
  cwd: string;
  task?: RowTask;
  sessionKey?: string;
  entryIndex?: number;
  reply?: ReplyTurn;
  turnCount?: number;
  onDiagramDrawn?: () => void;
  /** False when the caller supplies the message footer. */
  actions?: boolean;
}) {
  return (
    <div className={styles.reply}>
      <Markdown
        text={text}
        streaming={streaming}
        cwd={cwd}
        projectRoot={task?.projectRoot}
        isolation={task?.isolation}
        sessionKey={sessionKey ?? task?.id}
        entryIndex={entryIndex}
        onDiagramDrawn={onDiagramDrawn}
      />
      {actions && text.trim() && (
        <div className={styles.replyFooter}>
          <ReplyActions text={text} task={task} reply={reply} turnCount={turnCount} />
        </div>
      )}
    </div>
  );
}

type MessageAction = {
  icon: string;
  title: string;
  iconSize?: number;
  disabled?: boolean;
  pressed?: boolean;
} & ({ action: string; actionArg: unknown } | { onClick: () => void });

function actionItem(item: MessageAction): MenuItem {
  const row = { label: item.title, icon: item.icon, disabled: item.disabled };
  return "action" in item
    ? { ...row, kind: "action", action: item.action, arg: item.actionArg }
    : { ...row, run: item.onClick };
}

export function MessageActions({
  items: candidates,
  copied = false,
  reply = false,
}: {
  items: (MessageAction | false)[];
  copied?: boolean;
  reply?: boolean;
}) {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const items = candidates.filter((item) => item !== false);
  // Keep Copy Markdown and the active speech control within one tap.
  const inline = (item: MessageAction) =>
    !phone || items.length === 1 || item.pressed || ("action" in item && item.action === copyReplyAction.id);
  const overflow = phone ? items.filter((item) => !inline(item)) : [];
  const label = reply ? "Reply Actions" : "Message Actions";
  return (
    <span className={styles.messageActions} data-copied={copied || undefined}>
      {items.map(
        (item) =>
          inline(item) && <IconButton key={"action" in item ? item.action : item.icon} size="small" {...item} />,
      )}
      {overflow.length > 0 && (
        <>
          <IconButton
            icon="more-horizontal"
            size="small"
            title={label}
            aria-haspopup="menu"
            aria-expanded={!!anchor}
            onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
          />
          {anchor && (
            <Menu
              open
              anchor={anchor}
              aria-label={label}
              placement={reply ? "bottom-start" : "bottom-end"}
              items={overflow.map(actionItem)}
              onClose={() => setAnchor(null)}
            />
          )}
        </>
      )}
    </span>
  );
}

/** Shared action row for a reply in either the conversation or a subagent preview. */
export function ReplyActions({
  text,
  task,
  reply,
  turnCount = 0,
}: {
  text: string;
  task?: RowTask;
  reply?: ReplyTurn;
  turnCount?: number;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const canRead = useReadAloud((s) => s.available);
  const reading = useReadAloud((s) => s.speaking === text);
  const projectRoot = useProject((s) => s.project?.root ?? null);
  const operations = task ? replyOperations(task, reply, turnCount, projectRoot) : { regenerate: false, fork: false };
  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const items: MessageAction[] = [
    {
      icon: copied === text ? "check" : "copy",
      title: copied === text ? "Copied" : "Copy Markdown",
      action: copyReplyAction.id,
      actionArg: { text, onCopied: () => setCopied(text) } satisfies CopyReply,
    },
  ];
  if (canRead)
    items.push({
      icon: "speaker",
      title: reading ? "Stop Reading" : "Read Aloud",
      pressed: reading,
      action: readReplyAloudAction.id,
      actionArg: { text },
    });
  if (task && task.status !== "archived")
    items.push({
      icon: "quote",
      title: "Quote Reply",
      action: "agents.quoteReply",
      actionArg: { task: task.id, text },
    });
  if (task && reply) {
    const actionArg = { task: task.id, turn: reply.turn };
    if (operations.regenerate)
      items.push({ icon: "refresh", title: "Regenerate Response", action: "agents.regenerateReply", actionArg });
    if (operations.fork) items.push({ icon: "branch", title: "Fork", action: "agents.forkReply", actionArg });
    items.push({
      icon: "toolwindow-profiler",
      title: "View Trace",
      action: "agents.showUsage",
      actionArg: { task: task.id, turn: reply.turn + 1, facet: "trace" },
    });
  }
  return <MessageActions reply items={items} copied={copied === text} />;
}
