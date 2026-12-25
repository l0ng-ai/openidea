/** The review's commands (`agents.review.*`), in Find Action and on their shortcuts. */
import { activeEditor } from "@/editor/api";
import { registerActions } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { hunkAtCaret, reviewHunks } from "./hunks";
import { keepFiles, keepInEditor } from "./keep";
import { goToChange, goToFile } from "./navigation";
import { useReview } from "./store";
import { undoFiles, undoInEditor } from "./undo";

const queued = () => [...useReview.getState().files.values()];

export function registerReviewActions(): () => void {
  const sync = () => setContext("agentReviewQueue", useReview.getState().files.size > 0);
  sync();
  const unsubscribe = useReview.subscribe(sync);
  const step = (id: string, title: string, run: () => Promise<void>) => ({
    id: `agents.review.${id}`,
    title,
    category: "Agents",
    when: "agentReviewQueue",
    // In a terminal every key is the program's.
    keyWhen: "!terminalFocus && !embeddedTerminalFocus",
    run,
  });
  const unregister = registerActions([
    step("nextChange", "Next Agent Change", () => goToChange(1)),
    step("previousChange", "Previous Agent Change", () => goToChange(-1)),
    step("nextFile", "Next File with Agent Changes", () => goToFile(1)),
    step("previousFile", "Previous File with Agent Changes", () => goToFile(-1)),
    {
      id: "agents.review.undoChange",
      title: "Undo Agent Change",
      category: "Agents",
      when: "agentReviewQueue",
      // Elsewhere the keystroke is the editor's.
      keyWhen: "editorFocus && agentReviewHunk",
      run: async () => {
        const editor = activeEditor();
        const hunk = editor && hunkAtCaret(editor.view.state);
        if (hunk) await undoInEditor(editor.view, editor.ctx, hunk);
      },
    },
    {
      id: "agents.review.keepChange",
      title: "Keep Agent Change",
      category: "Agents",
      when: "agentReviewQueue",
      keyWhen: "editorFocus && agentReviewHunk",
      run: async () => {
        const editor = activeEditor();
        const hunk = editor && hunkAtCaret(editor.view.state);
        if (hunk) await keepInEditor(editor.view, editor.ctx, hunk);
      },
    },
    {
      id: "agents.review.keepFile",
      title: "Keep Agent Changes in File",
      category: "Agents",
      when: "agentReviewQueue",
      keyWhen: "editorFocus && agentReviewFile",
      run: async () => {
        const editor = activeEditor();
        if (editor && reviewHunks(editor.view.state).length) await keepInEditor(editor.view, editor.ctx);
      },
    },
    {
      id: "agents.review.keepAll",
      title: "Keep All Agent Changes",
      category: "Agents",
      when: "agentReviewQueue",
      run: () => keepFiles(queued().map(({ path, revision }) => ({ path, revision, hunk: null }))),
    },
    {
      id: "agents.review.undoFile",
      title: "Undo Agent Changes in File",
      category: "Agents",
      when: "agentReviewQueue",
      run: async () => {
        const editor = activeEditor();
        if (editor && reviewHunks(editor.view.state).length) await undoInEditor(editor.view, editor.ctx);
      },
    },
    {
      id: "agents.review.undoAll",
      title: "Undo All Agent Changes",
      category: "Agents",
      when: "agentReviewQueue",
      run: async () => void (await undoFiles(queued(), true)),
    },
  ]);
  return () => {
    unregister();
    unsubscribe();
    clearContext("agentReviewQueue");
  };
}
