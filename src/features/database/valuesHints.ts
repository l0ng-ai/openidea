import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, showTooltip, type Tooltip } from "@codemirror/view";
import { offsetToPos } from "@/editor/api";
import { inlayDecorations } from "@/editor/lsp/inlay";
import { editorPrefs } from "@/platform/editorSettings";
import { useProject } from "@/platform/project";
import type { DbCompletion, InlayHint } from "@/platform/ipc";
import { analyzeInserts, valuesSlot, type ColumnSpan, type InsertSelect, type InsertValues } from "./sql/analyze";
import { identName } from "./sql/lexer";
import { nameMatcher, type SqlDriver } from "./sql/dialect";
import { exceedsSqlCodeInsightLimit, sourceOf } from "./sqlSupport";
import { useDatabase } from "./store";

function targetTable(target: InsertValues["target"], model: DbCompletion | null, driver: SqlDriver) {
  if (!model || target.database) return undefined;
  const eq = nameMatcher(driver);
  const schema = target.schema ?? model.defaultSchema;
  const matches = model.tables.filter((t) => eq(t.name, target.name) && (!schema || eq(t.schema, schema)));
  return matches.length === 1 ? matches[0] : undefined;
}

const refresh = StateEffect.define<null>();
const pairMark = Decoration.mark({ class: "cm-openidea-db-insert-peer" });
const targetMark = Decoration.mark({ class: "cm-openidea-db-insert-peer cm-openidea-db-insert-target" });

function selectNames(list: InsertSelect, model: DbCompletion | null, driver: SqlDriver) {
  const names = list.fields.length
    ? list.fields.map(identName)
    : targetTable(list.target, model, driver)?.columns.map((c) => c.name);
  return names?.length && list.branches.every((b) => b.length === names.length) ? names : null;
}

export function valuesInfo(path: string): Extension {
  const parse = (state: EditorState, driver: SqlDriver) =>
    exceedsSqlCodeInsightLimit(state.doc)
      ? { driver, values: [], selects: [] }
      : { driver, ...analyzeInserts(state.doc.toString(), driver) };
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
    const slot = valuesSlot(state.field(parsed).values, sel.head);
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

  function insertPair(state: EditorState) {
    if (!editorPrefs().codeEditing.highlightUsages) return Decoration.none;
    const sel = state.selection.main;
    const hit = (s: ColumnSpan) => s.from <= sel.from && sel.to <= s.to;
    const { values, selects } = state.field(parsed);
    for (const { fields, slots } of values) {
      if (!fields.length || sel.from > slots.at(-1)!.to) continue;
      if (sel.to < fields[0]!.from) break;
      const column = fields.findIndex(hit);
      // A target covers every row. A value points back to just its target.
      const active = column < 0 ? slots.find((s) => s.value && hit(s.value)) : undefined;
      const index = active?.index ?? column;
      const field = fields[index];
      if (!field) continue;
      const marks = [targetMark.range(field.from, field.to)];
      for (const slot of active ? [active] : slots) {
        if (slot.index === index && slot.value) marks.push(pairMark.range(slot.value.from, slot.value.to));
      }
      return Decoration.set(marks);
    }
    for (const list of selects) {
      const { fields, branches } = list;
      if (sel.to < (fields[0] ?? branches[0]![0]!).from) break;
      if (sel.from > branches.at(-1)!.at(-1)!.to) continue;
      let index = fields.findIndex(hit);
      let current: ColumnSpan | undefined;
      if (index < 0) {
        for (const branch of branches) {
          index = branch.findIndex(hit);
          if (index >= 0) {
            current = branch[index];
            break;
          }
        }
      }
      if (index < 0) continue;
      const { model, driver } = sourceOf(path);
      if (!selectNames(list, model, driver)) continue;
      const marks = [];
      const field = fields[index];
      if (field) marks.push(targetMark.range(field.from, field.to));
      for (const branch of branches) {
        const output = branch[index]!;
        if (output !== current) marks.push(pairMark.range(output.from, output.to));
        else {
          const word = state.wordAt(sel.head);
          if (word && word.from >= output.from && word.to <= output.to) marks.push(pairMark.range(word.from, word.to));
        }
      }
      return Decoration.set(marks, true);
    }
    return Decoration.none;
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
      const add = (at: number, label: string) =>
        hints.push({
          position: offsetToPos(view.state.doc, at),
          label,
          kind: "parameter",
          paddingLeft: false,
          paddingRight: true,
          tooltip: null,
          parts: [],
          textEdits: [],
        });
      for (const list of view.state.field(parsed).values) {
        if (list.slots[0]!.from > to) break;
        if (list.slots.at(-1)!.to < from) continue;
        const names = list.columns ?? targetTable(list.target, model, driver)?.columns.map((c) => c.name);
        if (!names?.length) continue;
        for (const slot of list.slots) {
          if (slot.from > to) break;
          if (!slot.value || slot.value.from < from || slot.value.from > to) continue;
          const name = names[slot.index];
          if (!name) continue;
          add(slot.value.from, name + ":");
        }
      }
      const equal = nameMatcher(driver);
      for (const list of view.state.field(parsed).selects) {
        if (list.branches[0]![0]!.from > to) break;
        if (list.branches.at(-1)!.at(-1)!.to < from) continue;
        const names = selectNames(list, model, driver);
        if (!names) continue;
        for (const branch of list.branches) {
          branch.forEach((output, index) => {
            const name = names[index]!;
            if (output.from >= from && output.from <= to && !output.aliased && !equal(output.sourceName, name))
              add(output.from, name);
          });
        }
      }
    }
    return inlayDecorations(view, hints);
  }

  return [
    parsed,
    StateField.define<ReturnType<typeof insertPair>>({
      create: insertPair,
      update: (old, tr) =>
        tr.docChanged || tr.selection || tr.effects.some((e) => e.is(refresh)) ? insertPair(tr.state) : old,
      provide: (f) => EditorView.decorations.from(f),
    }),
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
