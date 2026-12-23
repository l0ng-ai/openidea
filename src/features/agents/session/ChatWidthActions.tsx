import type { AgentTask } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { IconButton } from "@/ui";
import { useChatWidth } from "../chatWidth";
import styles from "../Session.module.css";

/** Normal / Wide / Full column width of one chat. Hidden by CSS in a panel where they all look the same. */
export function ChatWidthActions({ task }: { task: AgentTask }) {
  const tx = useTx();
  const width = useChatWidth(task);
  return (
    <div className={styles.chatWidthActions} role="toolbar" aria-label={tx("Chat width")}>
      <IconButton
        icon="chat-width-normal"
        size="small"
        title="Normal Width"
        action="agents.chatWidthNormal"
        actionArg={task.id}
        pressed={width === "normal"}
      />
      <IconButton
        icon="chat-width-wide"
        size="small"
        title="Wide"
        action="agents.chatWidthWide"
        actionArg={task.id}
        pressed={width === "wide"}
      />
      <IconButton
        icon="chat-width-full"
        size="small"
        title="Full Width"
        action="agents.chatWidthFull"
        actionArg={task.id}
        pressed={width === "full"}
      />
    </div>
  );
}
