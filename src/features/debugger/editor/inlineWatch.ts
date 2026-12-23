/** Inline watches of the suspended frame's file, after the line's inline values. */
import type { Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { showHint } from "@/editor/lsp/hint";
import { tx } from "@/platform/i18n";
import { iconMarkup } from "@/ui/icons";
import { debugDocPath, inlineWatchesOf, removeInlineWatch, useInlineWatches, type InlineWatch } from "../inlineWatches";
import { activeSession, useExecutionPoint } from "../state";
import { inlineValue, oneLine, shownValue } from "../values";
import { valueHint } from "./valueTooltip";
import styles from "./editor.module.css";

const MAX_VALUE = 40;

class InlineWatchWidget extends WidgetType {
  constructor(
    readonly watch: InlineWatch,
    readonly value: string,
    readonly failed: boolean,
  ) {
    super();
  }
  eq(o: InlineWatchWidget) {
    return (
      o.watch.id === this.watch.id &&
      o.watch.expression === this.watch.expression &&
      o.value === this.value &&
      o.failed === this.failed
    );
  }
  toDOM(view: EditorView) {
    const { id, expression } = this.watch;
    const span = document.createElement("span");
    span.className = `${styles.inlineValue} ${styles.inlineWatch}`;
    const text = document.createElement("span");
    text.className = this.failed ? styles.inlineWatchError! : styles.inlineValuePart!;
    text.textContent = `${inlineValue(expression, MAX_VALUE)}: ${inlineValue(this.value, MAX_VALUE)}`;
    text.title = `${expression} = ${this.value}`;
    text.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const session = activeSession();
      const variable = useInlineWatches.getState().results[id]?.variable;
      if (session?.status !== "paused" || !variable) return;
      const pos = view.posAtDOM(span);
      showHint(view, () => valueHint(view, expression, variable, session.id, null, { pos }), {
        pos,
        timeout: 60_000,
      });
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = styles.inlineWatchRemove!;
    remove.title = tx("Remove Inline Watch");
    remove.setAttribute("aria-label", `${tx("Remove Inline Watch")}: ${oneLine(expression)}`);
    remove.innerHTML = iconMarkup("close", 12) ?? "";
    remove.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    remove.addEventListener("click", () => removeInlineWatch(id));
    span.append(text, remove);
    return span;
  }
  ignoreEvent() {
    return true;
  }
}

/** Goes after `breakpointGutter`, which moves the stored lines with an edit. */
export function inlineWatches(ctx: EditorDocContext): Extension {
  const { path } = ctx;
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private pending = false;
      private destroyed = false;
      private unsubs: Array<() => void>;
      constructor(readonly view: EditorView) {
        this.decorations = this.build();
        this.unsubs = [
          useInlineWatches.subscribe(() => this.refresh()),
          useExecutionPoint.subscribe((s, prev) => {
            if (s.path !== prev.path) this.refresh();
          }),
        ];
      }

      refresh() {
        if (this.pending) return;
        this.pending = true;
        queueMicrotask(() => {
          this.pending = false;
          if (this.destroyed) return;
          const next = this.build();
          if (!next.size && !this.decorations.size) return;
          this.decorations = next;
          this.view.dispatch({});
        });
      }

      update(u: ViewUpdate) {
        if (u.docChanged) this.decorations = this.build();
      }

      build(): DecorationSet {
        if (useExecutionPoint.getState().path !== path) return Decoration.none;
        const { results } = useInlineWatches.getState();
        const { doc } = this.view.state;
        const widgets = inlineWatchesOf(path).flatMap((watch) => {
          const result = results[watch.id];
          if (!result || watch.line >= doc.lines) return [];
          const { variable, error } = result;
          const shown = variable && shownValue(variable.value, variable.typeName);
          const value = error ?? (shown?.text || shown?.label || variable?.value || "");
          const widget = new InlineWatchWidget(watch, value, error != null);
          return [Decoration.widget({ widget, side: 2 }).range(doc.line(watch.line + 1).to)];
        });
        return Decoration.set(widgets, true);
      }

      destroy() {
        this.destroyed = true;
        this.unsubs.forEach((u) => u());
      }
    },
    { decorations: (v) => v.decorations },
  );
  return [debugDocPath.of(path), plugin];
}
