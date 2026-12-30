/**
 * Django template navigation gutter icons: Python render calls and `template_name` open the
 * template they name; a template's first line opens the views rendering it; `extends` and
 * `include` open the referenced template; `{% block name %}` jumps to the matching base block
 * or to the blocks overriding it.
 */
import { RangeSet, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { GutterMarker, ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import {
  iconAreaSource,
  mapLineStart,
  onEditorEvent,
  onNavigationProvidersChanged,
  type EditorDocContext,
} from "@/editor/api";
import { gutterIconsOn, localAppearanceField } from "@/editor/core/cm/localAppearance";
import { locationItems, navigateTo } from "@/editor/lsp/navigation";
import { openPopup } from "@/editor/lsp/popupStore";
import {
  forgetTemplates,
  isTemplateFilesChange,
  isTemplateRootSource,
  templateFiles,
} from "@/editor/templateResolution";
import { isCancelled, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { gutterIconMarkup } from "@/ui";
import styles from "./DjangoTemplates.module.css";
import { templateText, templateTree } from "./templateSnapshot";
import {
  blockLineMark,
  blockTargetsFor,
  forgetTemplateContent,
  forgetTemplateData,
  mayNameTemplate,
  parseDjangoTemplate,
  pythonTemplateMarks,
  templateTagMarks,
  templateViewTargets,
  viewLineMark,
  type LineMark,
  type TemplateMarkSpec,
  type TemplateTarget,
} from "./templates";

interface PlacedMark {
  pos: number;
  mark: TemplateMarkSpec;
}

const setMarks = StateEffect.define<PlacedMark[]>();

const marksField = StateField.define<PlacedMark[]>({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setMarks)) return effect.value;
    if (!tr.docChanged || !value.length) return value;
    return value.map((placed) => ({ ...placed, pos: mapLineStart(tr, placed.pos) }));
  },
});

const watchesPath = (language: string, path: string) =>
  language === "python" ? isTemplateFilesChange(path) : path.endsWith(".py") || isTemplateFilesChange(path);

function mergeMarks(marks: TemplateMarkSpec[]): TemplateMarkSpec {
  if (marks.length === 1) return marks[0]!;
  const targets: TemplateTarget[] = [];
  for (const mark of marks)
    for (const target of mark.targets)
      if (
        !targets.some(
          (seen) =>
            seen.path === target.path &&
            seen.range.start.line === target.range.start.line &&
            seen.range.start.col === target.range.start.col,
        )
      )
        targets.push(target);
  const [first] = marks;
  return {
    source: first!.source,
    kind: first!.kind,
    title: [...new Set(marks.map((mark) => mark.title))].join("\n"),
    chooserTitle: first!.chooserTitle,
    symbol: first!.symbol,
    targets,
  };
}

/** Places line marks in `doc`, one marker per line and icon source. */
export function placeTemplateMarks(doc: Text, lines: readonly LineMark[]): PlacedMark[] {
  const groups = new Map<string, { pos: number; marks: TemplateMarkSpec[] }>();
  for (const { line, mark } of lines) {
    if (!Number.isInteger(line) || line < 0 || line >= doc.lines || !mark.targets.length) continue;
    const pos = doc.line(line + 1).from;
    const key = `${pos}:${mark.source}`;
    const group = groups.get(key);
    if (group) group.marks.push(mark);
    else groups.set(key, { pos, marks: [mark] });
  }
  return [...groups.values()].map(({ pos, marks }) => ({ pos, mark: mergeMarks(marks) }));
}

function sameTargets(a: readonly TemplateTarget[], b: readonly TemplateTarget[]): boolean {
  return (
    a.length === b.length &&
    a.every((target, i) => {
      const other = b[i]!;
      return (
        target.path === other.path &&
        target.name === other.name &&
        target.range.start.line === other.range.start.line &&
        target.range.start.col === other.range.start.col &&
        target.range.end.line === other.range.end.line &&
        target.range.end.col === other.range.end.col
      );
    })
  );
}

async function openMarkTargets(
  targets: readonly TemplateTarget[],
  anchor: { x: number; y: number },
  title: string,
): Promise<void> {
  if (!targets.length) return;
  if (targets.length === 1) {
    await navigateTo(targets[0]!);
    return;
  }
  openPopup({
    kind: "list",
    anchor,
    title,
    targetKind: "djangoTemplate",
    items: await locationItems(targets),
  });
}

class TemplateMarker extends GutterMarker {
  constructor(readonly mark: TemplateMarkSpec) {
    super();
  }

  override eq(other: GutterMarker): boolean {
    return (
      other instanceof TemplateMarker &&
      other.mark.kind === this.mark.kind &&
      other.mark.title === this.mark.title &&
      other.mark.chooserTitle === this.mark.chooserTitle &&
      other.mark.symbol === this.mark.symbol &&
      sameTargets(other.mark.targets, this.mark.targets)
    );
  }

  override toDOM(): Node {
    const button = document.createElement("button");
    button.type = "button";
    button.className = styles.marker ?? "";
    button.dataset.djangoTemplate = this.mark.kind;
    button.title = this.mark.title;
    button.setAttribute("aria-label", this.mark.title);
    button.innerHTML = gutterIconMarkup("gutter-navigate") ?? "";
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const rect = button.getBoundingClientRect();
      void openMarkTargets(this.mark.targets, { x: rect.left, y: rect.bottom + 2 }, this.mark.chooserTitle).catch(
        (error: unknown) => console.debug("[Django templates]", error),
      );
    });
    return button;
  }
}

const markerCache = new WeakMap<PlacedMark[], { main: RangeSet<GutterMarker>; views: RangeSet<GutterMarker> }>();

function rangeSet(placed: PlacedMark[], source: "main" | "views"): RangeSet<GutterMarker> {
  return RangeSet.of<GutterMarker>(
    placed.filter((item) => item.mark.source === source).map((item) => new TemplateMarker(item.mark).range(item.pos)),
    true,
  );
}

function markerSet(placed: PlacedMark[], source: "main" | "views"): RangeSet<GutterMarker> {
  let sets = markerCache.get(placed);
  if (!sets) {
    sets = { main: rangeSet(placed, "main"), views: rangeSet(placed, "views") };
    markerCache.set(placed, sets);
  }
  return sets[source];
}

async function loadLines(ctx: EditorDocContext, text: string, tree?: Tree): Promise<LineMark[]> {
  if (ctx.language !== "python" && ctx.language !== "django-html") return [];
  if (ctx.language === "python" && !mayNameTemplate(text)) return [];
  const files = await templateFiles();
  if (!files.length) return [];
  if (ctx.language === "python") return pythonTemplateMarks(ctx.path, text, files);
  const info = parseDjangoTemplate(text, tree);
  const names = [...new Set(info.blocks.map((block) => block.name))];
  const [view, navigationEntries] = await Promise.all([
    templateViewTargets(ctx.path),
    Promise.all(
      names.map(async (name) => [name, await blockTargetsFor(ctx.path, text, name, { files, info })] as const),
    ),
  ]);
  const lines = templateTagMarks(ctx.path, text, files, undefined, info);
  const viewMark = viewLineMark(ctx.path, view);
  if (viewMark) lines.push(viewMark);
  const navigations = new Map(navigationEntries);
  for (const block of info.blocks) {
    const navigation = navigations.get(block.name);
    if (navigation) lines.push(blockLineMark(block, navigation));
  }
  return lines;
}

export function djangoTemplateGutter(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.virtual || (ctx.language !== "python" && ctx.language !== "django-html")) return [];
  const extensions: Extension[] = [
    marksField,
    ViewPlugin.fromClass(
      class {
        private timer: ReturnType<typeof setTimeout> | undefined;
        private generation = 0;
        private off: () => void;

        constructor(readonly view: EditorView) {
          this.refreshSoon(0);
          const offEditor = onEditorEvent((event) => {
            if (event.type !== "docChanged" && event.type !== "docSaved") return;
            if (event.path === ctx.path) {
              if (ctx.language === "django-html") forgetTemplateContent();
              else forgetTemplateData();
              this.refreshSoon(500);
              return;
            }
            if (!watchesPath(ctx.language, event.path)) return;
            if (event.path.endsWith(".py")) forgetTemplateData();
            else forgetTemplateContent();
            this.refreshSoon(500);
          });
          const offFiles = onIdeEvent("fsChanged", (event) => {
            const changed = [...event.created, ...event.modified, ...event.removed].map(String);
            if (!changed.some((path) => watchesPath(ctx.language, path))) return;
            if (
              [...event.created, ...event.removed].some((path) => isTemplateFilesChange(String(path))) ||
              event.modified.some((path) => isTemplateRootSource(String(path)))
            )
              forgetTemplates();
            forgetTemplateData();
            this.refreshSoon(500);
          });
          const offRoots = onIdeEvent("projectRootsChanged", () => {
            forgetTemplates();
            forgetTemplateData();
            this.refreshSoon(300);
          });
          const offProviders = onNavigationProvidersChanged(() => this.refreshSoon(300));
          const offSettings = useProject.subscribe((s, prev) => {
            if (s.settings !== prev.settings) this.schedule(0);
          });
          this.off = () => {
            offEditor();
            offFiles();
            offRoots();
            offProviders();
            offSettings();
          };
        }

        update(update: ViewUpdate) {
          if (update.docChanged) {
            if (ctx.language === "django-html") forgetTemplateContent();
            else forgetTemplateData();
          }
          if (
            update.startState.field(localAppearanceField, false) !== update.state.field(localAppearanceField, false)
          ) {
            this.schedule(0);
            return;
          }
          if (!update.docChanged) return;
          if (gutterIconsOn(update.state)) this.schedule();
          else if (update.state.field(marksField).length) this.schedule(0);
          else clearTimeout(this.timer);
        }

        schedule(delay = 500) {
          clearTimeout(this.timer);
          this.timer = setTimeout(() => void this.refresh(), delay);
        }

        refreshSoon(delay: number) {
          if (gutterIconsOn(this.view.state)) this.schedule(delay);
        }

        async refresh() {
          const generation = ++this.generation;
          if (!gutterIconsOn(this.view.state)) {
            if (this.view.state.field(marksField).length) this.view.dispatch({ effects: setMarks.of([]) });
            return;
          }
          const current = this.view.state.doc;
          try {
            const tree = ctx.language === "django-html" ? templateTree(current) : undefined;
            const lines = await loadLines(ctx, templateText(current), tree);
            if (generation !== this.generation || this.view.state.doc !== current) return;
            this.view.dispatch({ effects: setMarks.of(placeTemplateMarks(current, lines)) });
          } catch (error) {
            if (!isCancelled(error) && generation === this.generation) console.debug("[Django templates]", error);
          }
        }

        destroy() {
          this.off();
          clearTimeout(this.timer);
          this.generation++;
        }
      },
    ),
    iconAreaSource.of({
      order: 57,
      markers: (view) => (gutterIconsOn(view.state) ? markerSet(view.state.field(marksField), "main") : RangeSet.empty),
    }),
  ];
  if (ctx.language === "django-html") {
    extensions.push(
      iconAreaSource.of({
        order: 58,
        markers: (view) =>
          gutterIconsOn(view.state) ? markerSet(view.state.field(marksField), "views") : RangeSet.empty,
      }),
    );
  }
  return extensions;
}
