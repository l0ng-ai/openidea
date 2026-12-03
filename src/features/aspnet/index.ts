/**
 * ASP.NET Core MVC and Razor Pages: Navigate › Related Symbol between a controller (and the
 * action at the caret) and its views, a page and its page model, and a view, page or component
 * and its scoped CSS and JavaScript; Go to Declaration on the names of views, partials, layouts,
 * actions, controllers and pages in strings (`<partial name="_Nav" />`, `asp-action="Index"`,
 * `return View("Edit")`).
 */
import { Text } from "@codemirror/state";
import { offsetsToRange, registerNavigationProvider, registerRelatedProvider } from "@/editor/api";
import { docOf } from "@/editor/lsp/lsp";
import { tx } from "@/platform/i18n";
import { call, commands, type Location } from "@/platform/ipc";
import { aspNetTargets, type AspNetFs, type AspNetGroup, type AspNetTarget } from "./conventions";
import { aspNetReferenceAt, resolveAspNetReference } from "./references";

const fs: AspNetFs = {
  list: async (dir) => {
    try {
      return (await call(commands.fsReadDir(dir))).filter((e) => e.kind !== "dir").map((e) => e.name);
    } catch {
      return null;
    }
  },
  dirs: async (dir) => {
    try {
      return (await call(commands.fsReadDir(dir))).filter((e) => e.kind === "dir").map((e) => e.name);
    } catch {
      return [];
    }
  },
  read: async (path) => {
    try {
      return await call(commands.fsReadText(path));
    } catch {
      return null;
    }
  },
};

const GROUPS: Record<AspNetGroup, () => string> = {
  view: () => tx("View"),
  controller: () => tx("Controller"),
  page: () => tx("Page"),
  pageModel: () => tx("Page Model"),
  codeBehind: () => tx("Code-Behind"),
  component: () => tx("Component"),
  styles: () => tx("Styles"),
  script: () => tx("Script"),
};

/** A file of the project: `.cshtml`, `.razor`, or C# that may be a controller or page model. */
const RELEVANT = /\.(?:cshtml|razor|cs|css|js)$/;

/** `target` as a navigation location, read for the position of its method when it has one. */
async function location(target: AspNetTarget): Promise<Location & { name?: string }> {
  let range = offsetsToRange(Text.of([""]), 0, 0);
  if (target.line !== undefined) {
    const text = (await fs.read(target.path)) ?? "";
    const doc = Text.of(text.split("\n"));
    const line = doc.line(Math.min(target.line + 1, doc.lines));
    const from = line.from + Math.min(target.col ?? 0, line.length);
    range = offsetsToRange(doc, from, from);
  }
  return { path: target.path, range, name: target.label };
}

export function activate(): () => void {
  const unregisterRelated = registerRelatedProvider(async (ctx) => {
    if (!RELEVANT.test(ctx.path)) return [];
    const targets = await aspNetTargets(ctx.path, ctx.text, ctx.offset, fs);
    return targets.map((t) => ({ path: t.path, line: t.line, col: t.col, label: t.label, group: GROUPS[t.group]() }));
  });
  const unregisterNavigation = registerNavigationProvider(async (view, offset) => {
    const doc = docOf(view);
    if (!doc || doc.virtual || !/\.(?:cshtml|razor|cs)$/.test(doc.path)) return null;
    const ref = aspNetReferenceAt(view.state.doc.toString(), offset);
    if (!ref) return null;
    const target = await resolveAspNetReference(doc.path, ref, fs);
    return target ? { from: ref.from, to: ref.to, targets: [await location(target)] } : null;
  });
  return () => {
    unregisterNavigation();
    unregisterRelated();
  };
}
