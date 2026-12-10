/** Java `native` methods ↔ C++ JNI implementations. Ctrl+B on either
 * declaration jumps to the other side; the navigation provider does the same
 * for names that are not a declaration (C++ references, hover/⌘-click). */
import { EditorState } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import {
  CONTRIBUTED_DEFINITION,
  registerEditorContribution,
  registerNavigationProvider,
  type ContributedDefinition,
} from "@/editor/api";
import { locationItems, navigateTo } from "@/editor/lsp/navigation";
import { caretAnchor, openPopup } from "@/editor/lsp/popupStore";
import { docOf } from "@/editor/lsp/lsp";
import { tx } from "@/platform/i18n";
import { onIdeEvent } from "@/platform/ipc";
import { gitRevisionOf } from "@/platform/virtualDocs";
import {
  javaNativeAt,
  jniSymbolAt,
  mangleJni,
  parseJava,
  scanJniSymbols,
  unmangleJni,
  type JniSymbolHit,
} from "./names";
import { findCppTargets, findJavaTargets, invalidateJniCache, type JniTarget } from "./search";

const CPP_LANGUAGES = new Set(["c", "cpp", "objective-c", "objective-cpp"]);
/** Pause after the last edit before warming the parse a navigation would need. */
const WARM_DELAY_MS = 500;

/** Language-data probes hit many positions and alternate between open editors.
 * Cache per immutable Text, not in module-wide single slots. */
interface DocCache {
  text: string;
  java: boolean;
  cpp: boolean;
  tree?: Tree;
  symbols?: JniSymbolHit[];
}
const docCaches = new WeakMap<EditorState["doc"], DocCache>();
function cacheOf(state: EditorState): DocCache {
  let cache = docCaches.get(state.doc);
  if (!cache) {
    const text = state.doc.toString();
    cache = { text, java: text.includes("native"), cpp: text.includes("Java_") };
    docCaches.set(state.doc, cache);
  }
  return cache;
}

interface Hit {
  from: number;
  to: number;
  targets: () => Promise<JniTarget[]>;
}

function detect(language: string, state: EditorState, offset: number): Hit | null {
  const cache = cacheOf(state);
  if (language === "java") {
    if (!cache.java) return null;
    const tree = (cache.tree ??= parseJava(cache.text));
    const method = javaNativeAt(cache.text, offset, tree);
    if (!method) return null;
    const symbol = mangleJni(method.fqn);
    return { from: method.from, to: method.to, targets: () => findCppTargets(symbol) };
  }
  if (CPP_LANGUAGES.has(language)) {
    if (!cache.cpp) return null;
    const symbols = (cache.symbols ??= scanJniSymbols(cache.text));
    const symbol = jniSymbolAt(cache.text, offset, symbols);
    if (!symbol) return null;
    const decoded = unmangleJni(symbol.symbol);
    if (!decoded) return null;
    return {
      from: symbol.from,
      to: symbol.to,
      targets: () => findJavaTargets(decoded.fqn, decoded.method),
    };
  }
  return null;
}

async function showTargets(view: EditorView, offset: number, targets: JniTarget[]) {
  if (targets.length === 1) {
    await navigateTo(targets[0]!);
    return;
  }
  const items = await locationItems(targets);
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, offset),
    title: tx`Choose Declaration`,
    items,
  });
}

export function activate(): () => void {
  const offProvider = registerNavigationProvider(async (view, offset) => {
    const doc = docOf(view);
    if (!doc || doc.virtual || gitRevisionOf(doc.path)) return null;
    const hit = detect(doc.language, view.state, offset);
    if (!hit) return null;
    const targets = await hit.targets();
    return targets.length ? { from: hit.from, to: hit.to, targets } : null;
  });

  const offContribution = registerEditorContribution({
    id: "jni.navigation",
    extensions: (ctx) => {
      if (ctx.virtual || (ctx.language !== "java" && !CPP_LANGUAGES.has(ctx.language))) return [];
      const canHandle = (state: EditorState, pos: number) => detect(ctx.language, state, pos) !== null;
      const definition: ContributedDefinition = async (view, pos) => {
        const hit = detect(ctx.language, view.state, pos);
        if (!hit) return false;
        const targets = await hit.targets();
        if (!targets.length) return false;
        await showTargets(view, pos, targets);
        return true;
      };
      definition.canHandle = canHandle;
      // Unconditional: language data is queried on every keystroke (word characters, comment
      // tokens…), so `detect` runs only when navigating; `definition` declines other positions.
      const data = [{ [CONTRIBUTED_DEFINITION]: definition }];
      // Parse once the user pauses, so ⌘-hover / Ctrl+B after a pause finds it cached.
      const warm = ViewPlugin.fromClass(
        class {
          timer: ReturnType<typeof setTimeout> | undefined;
          constructor(view: EditorView) {
            this.schedule(view);
          }
          update(update: ViewUpdate) {
            if (update.docChanged) this.schedule(update.view);
          }
          schedule(view: EditorView) {
            clearTimeout(this.timer);
            this.timer = setTimeout(() => detect(ctx.language, view.state, 0), WARM_DELAY_MS);
          }
          destroy() {
            clearTimeout(this.timer);
          }
        },
      );
      return [EditorState.languageData.of(() => data), warm];
    },
  });

  const offEvents = onIdeEvent("fsChanged", () => invalidateJniCache());
  return () => {
    offProvider();
    offContribution();
    offEvents();
  };
}
