import { useTx } from "@/platform/i18n";
import { IconButton } from "@/ui";
import type { ChatWidth } from "../chatWidth";
import styles from "../Session.module.css";

/**
 * Normal / Wide / Full column width of the chat `target`, or of new chats when it is `HOME`. Hidden
 * by CSS in a panel where they all look the same (`usePanelWidth`).
 */
export function ChatWidthActions({ target, width }: { target: string; width: ChatWidth }) {
  const tx = useTx();
  return (
    <div className={styles.chatWidthActions} role="toolbar" aria-label={tx("Chat width")}>
      <IconButton
        icon="chat-width-normal"
        size="small"
        title="Normal Width"
        action="agents.chatWidthNormal"
        actionArg={target}
        pressed={width === "normal"}
      />
      <IconButton
        icon="chat-width-wide"
        size="small"
        title="Wide"
        action="agents.chatWidthWide"
        actionArg={target}
        pressed={width === "wide"}
      />
      <IconButton
        icon="chat-width-full"
        size="small"
        title="Full Width"
        action="agents.chatWidthFull"
        actionArg={target}
        pressed={width === "full"}
      />
    </div>
  );
}
