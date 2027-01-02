import { useEffect, useState } from "react";
import { CommentEditor as ReviewCommentEditor, type CommentEditorProps } from "@/workbench/review/CommentEditor";
import { useGhRepository, useRepositoryList } from "../../data/repository";
import { createGitHubCommentDraftTracker } from "../../diff/newComments";
import { Avatar } from "../../ui/Avatar";
import { filterMentions } from "../model";
import { avatarSize, type ChatItemVariant } from "./ChatItem";

export { submitShortcut } from "@/workbench/review/CommentEditor";

interface Props extends Omit<CommentEditorProps, "path" | "avatar" | "mentions" | "compact"> {
  showAvatar?: boolean;
  variant?: ChatItemVariant;
  /** Saved text to compare against for the hibernation guard (defaults to initialText, or "" for new comments). */
  draftBaseline?: string;
}

/** The repository supplies the signed-in author and its mentionable users. */
export function CommentEditor({
  showAvatar,
  variant = "full",
  draftBaseline,
  onTextChange,
  initialText,
  ...props
}: Props) {
  const me = useGhRepository((s) => s.connection?.currentUser ?? null);
  const users = useRepositoryList("mentionableUsers").items;
  const [baseline] = useState(() => (draftBaseline ?? initialText ?? "").trim());
  const [tracker] = useState(createGitHubCommentDraftTracker);
  useEffect(() => {
    if (initialText !== undefined && initialText.trim() !== baseline) {
      tracker.setDirty(true);
    }
    return () => tracker.dispose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tracker]);
  const handleTextChange = (text: string) => {
    tracker.setDirty(text.trim() !== baseline);
    onTextChange?.(text);
  };
  return (
    <ReviewCommentEditor
      {...props}
      initialText={initialText}
      onTextChange={handleTextChange}
      path="openidea://github-comment"
      compact={variant !== "full"}
      avatar={showAvatar && me && <Avatar url={me.avatarUrl} name={me.name || me.login} size={avatarSize(variant)} />}
      mentions={(query) =>
        filterMentions(users, query).map((u) => ({
          key: u.id || u.login,
          login: u.login,
          name: u.name,
          avatar: <Avatar url={u.avatarUrl} name={u.login} size={16} title={null} />,
        }))
      }
    />
  );
}
