import { createStore } from "zustand/vanilla";

// A diff inlay can unmount mid-request. Keep the text and its submission state together.
export function createCommentDraft(text = "") {
  return createStore<{ text: string; busy: boolean; error: string | null }>(() => ({ text, busy: false, error: null }));
}

export type CommentDraft = ReturnType<typeof createCommentDraft>;
