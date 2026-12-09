import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, showTooltip, type Tooltip } from "@codemirror/view";
import { offsetToPos } from "@/editor/api";
import { inlayDecorations } from "@/editor/lsp/inlay";
import { editorPrefs } from "@/platform/editorSettings";
import { useProject } from "@/platform/project";
import type { DbCompletion, InlayHint } from "@/platform/ipc";
import { insertValueLists, valuesSlot, type InsertValues } from "./sql/analyze";
import { nameMatcher, type SqlDriver } from "./sql/dialect";
import { sourceOf } from "./sqlSupport";
import { useDatabase } from "./store";

function targetTable(target: InsertValues["target"], model: DbCompletion | null, driver: SqlDriver) {
  if (!model || target.database) return undefined;
  const eq = nameMatcher(driver);
  const schema = target.schema ?? model.defaultSchema;
  const matches = model.tables.filter((t) => eq(t.name, target.name) && (!schema || eq(t.schema, schema)));
  return matches.length === 1 ? matches[0] : undefined;
}

const refresh = StateEffect.define<null>();

export function valuesInfo(path: string): Extension {
  const parse = (state: EditorState, driver: SqlDriver) => ({
    driver,
    lists: insertValueLists(state.doc.toString(), driver),
  });
  const parsed = StateField.define<ReturnType<typeof parse>>({
    create: (state) => parse(state, sourceOf(path).driver),
    update(value, tr) {
      if (!tr.docChanged && !tr.effects.some((e) => e.is(refresh))) return value;
      const { driver } = sourceOf(path);
      return tr.docChanged || driver !== value.driver ? parse(tr.state, driver) : value;
    },
  });

  function tooltip(state: EditorState): Tooltip | null {
    const sel = state.selection.main;
    if (!sel.empty) return null;
    const slot = valuesSlot(state.field(parsed).lists, sel.head);
    if (!slot) return null;
    const { driver, model } = sourceOf(path);
    const table = targetTable(slot.target, model, driver);
    const names = slot.columns ?? table?.columns.map((c) => c.name);
    if (!names?.length) return null;
    const eq = nameMatcher(driver);
    return {
      pos: sel.head,
      above: true,
      create: () => {
        const dom = document.createElement("div");
        dom.className = "cm-openidea-db-params";
        names.forEach((n, i) => {
          if (i) dom.append(", ");
          const span = document.createElement("span");
          if (i === slot.index) span.className = "cm-openidea-db-param-current";
          const type = table?.columns.find((c) => eq(c.name, n))?.dataType;
          span.textContent = type ? `${n}:${type}` : n;
          dom.append(span);
        });
        return { dom };
      },
    };
  }

  function decorations(view: EditorView) {
    const prefs = editorPrefs().inlay;
    const hints: InlayHint[] = [];
    if (
      useProject.getState().settings?.editor?.inlayHints !== false &&
      prefs.parameters &&
      !prefs.disabledLanguages.includes("sql")
    ) {
      const { driver, model } = sourceOf(path);
      const { from, to } = view.viewport;
      for (const list of view.state.field(parsed).lists) {
        if (list.slots[0]!.from > to) break;
        if (list.slots.at(-1)!.to < from) continue;
        const names = list.columns ?? targetTable(list.target, model, driver)?.columns.map((c) => c.name);
        if (!names?.length) continue;
        for (const slot of list.slots) {
          if (slot.from > to) break;
          if (slot.value === null || slot.value < from || slot.value > to) continue;
          const name = names[slot.index];
          if (!name) continue;
          hints.push({
            position: offsetToPos(view.state.doc, slot.value),
            label: name + ":",
            kind: "parameter",
            paddingLeft: false,
            paddingRight: true,
            tooltip: null,
            parts: [],
            textEdits: [],
          });
        }
      }
    }
    return inlayDecorations(view, hints);
  }

  return [
    parsed,
    StateField.define<Tooltip | null>({
      create: tooltip,
      update: (value, tr) =>
        tr.docChanged || tr.selection || tr.effects.some((e) => e.is(refresh)) ? tooltip(tr.state) : value,
      provide: (f) => showTooltip.from(f),
    }),
    ViewPlugin.define(
      (view) => {
        let alive = true;
        let pending = false;
        // Bindings, metadata and hint preferences can change without a document edit.
        const schedule = () => {
          if (pending) return;
          pending = true;
          queueMicrotask(() => {
            pending = false;
            if (alive) view.dispatch({ effects: refresh.of(null) });
          });
        };
        const db = useDatabase.subscribe((s, p) => {
          if (
            s.completion !== p.completion ||
            s.consoles !== p.consoles ||
            s.consoleSchemas !== p.consoleSchemas ||
            s.sources !== p.sources
          )
            schedule();
        });
        const project = useProject.subscribe((s, p) => {
          if (s.settings !== p.settings) schedule();
        });
        return {
          decorations: decorations(view),
          update(u) {
            if (
              u.docChanged ||
              u.viewportChanged ||
              u.transactions.some((tr) => tr.effects.some((e) => e.is(refresh)))
            ) {
              this.decorations = decorations(u.view);
            }
          },
          destroy() {
            alive = false;
            db();
            project();
          },
        };
      },
      { decorations: (plugin) => plugin.decorations },
    ),
  ];
}
