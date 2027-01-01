/** The styling and link actions of Markdown source, loaded with the first Markdown editor. */
import { registerEditorContribution } from "@/editor/api";

const load = () => Promise.all([import("./markdownStyle"), import("./markdownLink")]);
type Loaded = Awaited<ReturnType<typeof load>>;

let editing: (Loaded[0] & Loaded[1]) | null = null;
let pending: Promise<void> | null = null;

/** Null until a Markdown editor opened. */
export const markdownEditing = () => editing;

export function loadMarkdownEditing(): Promise<void> {
  return (pending ??= load().then(
    ([style, link]) => {
      editing = { ...style, ...link };
    },
    (error: unknown) => {
      pending = null; // The next Markdown editor tries again.
      throw error;
    },
  ));
}

export function installMarkdownEditing(): () => void {
  const start = ({ language }: { language: string }) => {
    if (language === "markdown")
      loadMarkdownEditing().catch((e: unknown) => console.error("could not load Markdown editing", e));
    return [];
  };
  return registerEditorContribution({ id: "markdown.editing", extensions: start, cellExtensions: start });
}
