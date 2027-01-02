/**
 * Editor gutter SVG thumbnails for Kotlin `ImageVector.Builder` and Android `<vector>` XML files.
 */
import { RangeSet, StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, gutter } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { gutterIconsOn } from "@/editor/core/cm/localAppearance";
import { onEditorEvent } from "@/editor/api";
import type { ParsedImageVector } from "@/platform/ipc";
import { isAndroidDrawableXmlPath, isKotlinSourcePath } from "./paths";
import { fetchVectorIcons, invalidateVectorIcons } from "./vectorIconCache";

const setVectorIcons = StateEffect.define<ParsedImageVector[]>();

class VectorIconMarker extends GutterMarker {
  readonly icon: ParsedImageVector;
  readonly src: string;

  constructor(icon: ParsedImageVector) {
    super();
    this.icon = icon;
    this.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(icon.svg)}`;
  }

  override eq(other: GutterMarker): boolean {
    return other instanceof VectorIconMarker && other.icon.line === this.icon.line && other.icon.svg === this.icon.svg;
  }

  override toDOM(): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "cm-openidea-vector-gutter-icon";
    const w = this.icon.defaultWidthDp !== null ? Math.round(this.icon.defaultWidthDp) : "?";
    const h = this.icon.defaultHeightDp !== null ? Math.round(this.icon.defaultHeightDp) : "?";
    wrap.title = `${this.icon.name} (${w}×${h}dp)`;
    wrap.style.display = "inline-flex";
    wrap.style.alignItems = "center";
    wrap.style.justifyContent = "center";
    wrap.style.width = "14px";
    wrap.style.height = "14px";
    wrap.style.verticalAlign = "middle";
    wrap.style.borderRadius = "2px";
    wrap.style.background = "rgba(128, 128, 128, 0.16)";
    const img = document.createElement("img");
    img.src = this.src;
    img.alt = this.icon.name;
    img.width = 12;
    img.height = 12;
    img.style.display = "block";
    img.style.objectFit = "contain";
    wrap.appendChild(img);
    return wrap;
  }
}

const vectorMarkersField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(markers, tr) {
    let next = markers.map(tr.changes);
    for (const eff of tr.effects) {
      if (eff.is(setVectorIcons)) {
        const list = eff.value;
        if (list.length === 0) {
          next = RangeSet.empty;
        } else {
          const ranges = [];
          const seenLines = new Set<number>();
          for (const icon of list) {
            const lineNum = Math.max(1, Math.min(icon.line, tr.state.doc.lines));
            if (seenLines.has(lineNum)) continue;
            seenLines.add(lineNum);
            const line = tr.state.doc.line(lineNum);
            ranges.push(new VectorIconMarker(icon).range(line.from));
          }
          ranges.sort((a, b) => a.from - b.from);
          next = RangeSet.of(ranges);
        }
      }
    }
    return next;
  },
});

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

export function vectorPreviewGutter(ctx: EditorDocContext): Extension {
  if (!isKotlinSourcePath(ctx.path) && !isAndroidDrawableXmlPath(ctx.path)) {
    return [];
  }

  const loader = ViewPlugin.fromClass(
    class {
      private destroyed = false;
      private offSave: () => void;

      constructor(private readonly view: EditorView) {
        this.refresh();
        const target = normalizePath(ctx.path);
        this.offSave = onEditorEvent((ev) => {
          if (ev.type === "docSaved" && normalizePath(ev.path) === target) {
            invalidateVectorIcons(ctx.path);
            this.refresh();
          }
        });
      }

      private refresh() {
        void fetchVectorIcons(ctx.path).then((icons) => {
          if (this.destroyed) return;
          this.view.dispatch({ effects: setVectorIcons.of(icons) });
        });
      }

      destroy() {
        this.destroyed = true;
        this.offSave();
      }
    },
  );

  return [
    vectorMarkersField,
    loader,
    gutter({
      class: "cm-openidea-vector-gutter",
      markers: (view) => (gutterIconsOn(view.state, "colors") ? view.state.field(vectorMarkersField) : RangeSet.empty),
    }),
  ];
}
