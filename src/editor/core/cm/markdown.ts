/**
 * Markdown with fenced code blocks highlighted in the language their info string names.
 * Each block body also carries that language as `data-language`, so a Color Scheme's
 * per-language colours apply inside it as in a file of that language.
 */
import { syntaxTree, type Language, type LanguageDescription, LanguageSupport } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import type { EditorState, Range } from "@codemirror/state";
import { Decoration, type DecorationSet } from "@codemirror/view";
import { styleTags, tags as t } from "@lezer/highlight";
import { languageScopes, scopeMark } from "./languageScope";

export interface FencedCodeMode {
  /** `LanguageDescription.name` of the mode, as an editor's `data-language`. */
  name: string;
  language: Language | LanguageDescription;
}

/** Resolves the first word of an info string (`shell`, `json title="a"` → `json`). */
export type FencedCodeResolver = (info: string) => FencedCodeMode | null;

/** `data-language` marks over the bodies of the fenced blocks in `ranges` whose info string resolves. */
export function fencedCodeScopes(
  state: EditorState,
  ranges: readonly { from: number; to: number }[],
  resolve: FencedCodeResolver,
): DecorationSet {
  const marked: Range<Decoration>[] = [];
  let last = -1;
  for (const { from, to } of ranges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        if (node.name !== "FencedCode") return;
        const info = node.node.getChild("CodeInfo");
        const body = node.node.getChild("CodeText");
        if (info && body && body.from > last) {
          const mode = resolve(state.sliceDoc(info.from, info.to).match(/^\S*/)![0]);
          if (mode) marked.push(scopeMark(mode.name).range(body.from, body.to));
          last = body.from;
        }
        return false;
      },
    });
  }
  return Decoration.set(marked, true);
}

export function markdownSupport(resolve: FencedCodeResolver): LanguageSupport {
  const base = markdown({
    base: markdownLanguage,
    codeLanguages: (info) => resolve(info)?.language ?? null,
    // Autolinks are their own link text. Explicit links and images have a separate destination.
    extensions: { props: [styleTags({ URL: t.special(t.link), "Link/URL Image/URL LinkReference/URL": t.url })] },
  });
  return new LanguageSupport(base.language, [
    base.support,
    languageScopes((state, ranges) => fencedCodeScopes(state, ranges, resolve)),
  ]);
}
