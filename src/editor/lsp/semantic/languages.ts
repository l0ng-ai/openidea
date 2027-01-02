/**
 * Per-language semantics behind `lsp/semantic`: each language folder
 * (`python/`, `php/`) registers a provider here, and feature code looks it up
 * by the document's language instead of branching on language names.
 */
import type { EditorState, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import type { CodeAction, Diagnostic, Pos, RequestId, WorkspaceEdit } from "@/bindings";

/** One decorated range; `source` says which parse-tree pass produced it. */
export interface SemanticRange {
  from: number;
  to: number;
  className: string;
  source?: "syntax" | "fallback";
}

/** A server token, with the classes the generic mapping already produced. */
export interface SemanticToken {
  type: string;
  modifiers: readonly string[];
  /** Kind from the language's own `symbolKinds` classification, when present. */
  kind: string | undefined;
  /** The server's legend has a `local` modifier, so a token without it is not a local. */
  marksLocals?: boolean;
  /** Classes accumulated so far; the hook appends or removes. */
  classes: string[];
  /** Where the token is, for hooks that look at the parse tree around it. */
  from: number;
  doc: Text;
  tree: Tree | undefined;
  /** Set by the hook: whether the token is a local for rainbow colouring, overriding `isLocal`. */
  local?: boolean;
}

/** Documentation of a language construct that has no source declaration. */
export interface ConstructDoc {
  from: number;
  to: number;
  markdown: string;
  /** Trusted external documentation supplied by the language, never parsed from Markdown. */
  externalUrl?: string;
}

export interface RenameContext {
  view: EditorView;
  pos: Pos;
  oldName: string;
  newName: string;
  edit: WorkspaceEdit;
  request: RequestId;
  current: () => boolean;
}

export interface RelatedRename {
  edit: WorkspaceEdit;
  path: string;
  details: string[];
  remember?: () => void;
}

export interface LanguageSemantics {
  /** Additional edits tied to a declaration the language server is already renaming. */
  renameRelated?(context: RenameContext): Promise<RelatedRename | null>;
  /** Classifies identifiers from the parse tree (`"from:to"` → kind). */
  symbolKinds?(tree: Tree, doc: Text): Map<string, string>;
  /** With `rangesIn`: the `symbolKinds` entry for the identifier at `from..to`, resolved lazily. */
  symbolKindAt?(tree: Tree, doc: Text, from: number, to: number): string | undefined;
  /** Parse-tree ranges styling what the LSP tokens do not cover; `format` is `editor.docstringFormat`. */
  syntaxRanges?(tree: Tree, doc: Text, symbols: Map<string, string>, format?: string): SemanticRange[];
  /** Fast local guesses shown while the server is pending. */
  fallbackRanges?(
    tree: Tree,
    doc: Text,
    rainbow: ((name: string) => string) | undefined,
    symbols: Map<string, string>,
  ): SemanticRange[];
  /**
   * `syntaxRanges` and `fallbackRanges` (without symbols), at least those of the nodes overlapping `windows`
   * (sorted line ranges), for a language whose ranges each depend only on their node, its line and the text up to
   * `rangesReach` before it: equal there to the whole-tree passes, so an edit recomputes the lines it touches
   * instead of the whole file. `format` is `editor.docstringFormat`.
   */
  rangesIn?(
    tree: Tree,
    doc: Text,
    windows: ReadonlyArray<{ from: number; to: number }>,
    rainbow?: (name: string) => string,
    format?: string,
  ): { syntax: SemanticRange[]; fallback: SemanticRange[] };
  /** With `rangesIn`: how far past an edit (in UTF-16 units) the edited text can change a range. */
  rangesReach?: number;
  /** Extra classes for a server token, on top of the generic ones. */
  tokenClasses?(token: SemanticToken): void;
  /** Whether a server token counts as a local for rainbow colouring; default: the generic rule. */
  isLocal?(token: Pick<SemanticToken, "type" | "modifiers" | "kind">): boolean;
  /** Display the leading signature in Quick Documentation without changing the server response. */
  formatDocSignature?(text: string): string;
  /** Documentation of the language construct called at `pos`, if there is one. */
  constructAt?(state: EditorState, pos: number): ConstructDoc | null;
  /** Construct documentation by name (completion item detail). */
  constructDocumentation?(name: string): string | null;
  /** Keywords that fit where a word starts at `from`, but that the language's servers don't list. */
  missingKeywords?(state: EditorState, from: number): string[];
  /** Bulb intentions contributed on this language's documents. */
  intentions?(view: EditorView): ContributedIntention[];
  /**
   * Local fixes of the problems at `from..to` on this language's documents (also listed by ⌥↵ at the caret),
   * or of `problem` there when it is known.
   */
  quickFixes?(view: EditorView, from: number, to: number, problem?: Diagnostic): ContributedIntention[];
  /** Intentions that need the language server's answer first; `signal` aborts when the caret moved on. */
  asyncIntentions?(view: EditorView, signal: AbortSignal): Promise<ContributedIntention[]>;
  /** Fallback for the Implement Methods action when the server offers no code action. */
  implementMethods?(view: EditorView): Promise<boolean>;
  /** Fallback for the Override Methods action when the server offers no code action. */
  overrideMethods?(view: EditorView): Promise<boolean>;
  /** Range to ask the server about for Generate when the selection alone misses relevant actions. */
  generateRange?(state: EditorState): GenerateRange | undefined;
  /** Generate (⌘N) entries when the server offers no code action (or beside its actions, see `generateWithServer`). */
  generate?(view: EditorView): GenerateEntry[];
  /** List the `generate` entries before the server's generate actions instead of only when it has none. */
  generateWithServer?: boolean;
}

/** A server action with an optional local step before applyCodeAction runs its edit. */
export type GenerateAction = CodeAction & { run?: () => Promise<void> };

export interface GenerateRange {
  from: number;
  to: number;
  /** Adapt the server's generators to the original invocation site. */
  prepare?(view: EditorView, actions: CodeAction[]): Promise<GenerateAction[]>;
}

/** A row of the Generate popup contributed by a language. */
export interface GenerateEntry {
  id: string;
  label: string;
  icon: string;
  run: () => unknown;
  /** Shown greyed out with this reason (e.g. no field to write an accessor for). */
  disabled?: string;
}

const registry: Record<string, LanguageSemantics> = {};
const listeners = new Set<() => void>();

/**
 * Semantics modules load the first time a document of their language asks for
 * them, so PHP/Python/etc. rules never download in a Java-only session.
 */
const modules = {
  cpp: () => import("./cpp"),
  csharp: () => import("./csharp"),
  go: () => import("./go"),
  groovy: () => import("./groovy"),
  java: () => import("./java"),
  javascript: () => import("./javascript"),
  json: () => import("./json"),
  kotlin: () => import("./kotlin"),
  markdown: () => import("./markdown"),
  php: () => import("./php"),
  properties: () => import("./properties"),
  python: () => import("./python"),
  razor: () => import("./razor"),
  ruby: () => import("./ruby"),
  rust: () => import("./rust"),
  scala: () => import("./scala"),
  shell: () => import("./shell"),
  toml: () => import("./toml"),
  yaml: () => import("./yaml"),
};
const loaders: Record<string, keyof typeof modules> = {
  c: "cpp",
  cpp: "cpp",
  "objective-c": "cpp",
  "objective-cpp": "cpp",
  csharp: "csharp",
  go: "go",
  groovy: "groovy",
  java: "java",
  javascript: "javascript",
  javascriptreact: "javascript",
  typescript: "javascript",
  typescriptreact: "javascript",
  svelte: "javascript",
  vue: "javascript",
  json: "json",
  jsonc: "json",
  kotlin: "kotlin",
  markdown: "markdown",
  php: "php",
  properties: "properties",
  python: "python",
  razor: "razor",
  ruby: "ruby",
  rust: "rust",
  scala: "scala",
  shellscript: "shell",
  toml: "toml",
  yaml: "yaml",
};
const loading = new Map<string, Promise<void>>();
const attempted = new Set<string>();

export function registerLanguageSemantics(languages: string | readonly string[], semantics: LanguageSemantics): void {
  for (const language of typeof languages === "string" ? [languages] : languages) {
    const id = language.toLowerCase();
    registry[id] = { ...registry[id], ...semantics };
  }
  for (const listener of listeners) listener();
}

/** Calls `listener` when a language's semantics finish registering (asynchronously imported). */
export function onLanguageSemanticsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function ensureLanguageSemantics(language: string | null | undefined): Promise<void> {
  if (!language) return Promise.resolve();
  const id = language.toLowerCase();
  if (registry[id]) return Promise.resolve();
  const module = loaders[id];
  if (!module) return Promise.resolve();
  let pending = loading.get(module);
  if (!pending) {
    attempted.add(id);
    pending = Promise.resolve(modules[module]())
      .then(() => undefined)
      .catch((e: unknown) => {
        attempted.delete(id);
        console.warn(`cannot load ${id} semantics`, e);
      })
      .finally(() => loading.delete(module));
    loading.set(module, pending);
  }
  return pending;
}

export function languageSemantics(language: string | null | undefined): LanguageSemantics | undefined {
  if (!language) return undefined;
  const id = language.toLowerCase();
  const found = registry[id];
  if (!found && !attempted.has(id)) void ensureLanguageSemantics(id);
  return found;
}
