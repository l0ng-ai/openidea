/**
 * Live templates (⌘J, Tab expansion, Surround With ⌥⌘T), postfix completion
 * (`expr.if` …), Emmet (Tab expansion, Surround With, Update Tag with Emmet) and file
 * templates ("New ▸ …").
 */
import { lazyWhen } from "@/ui";
import { registerActions, type Action } from "@/platform/actions";
import { getContext } from "@/platform/context";
import { activeEditor, isLibraryPath, registerEditorContribution } from "@/editor/api";
import { isArchivePath } from "@/platform/paths";
import {
  notifications,
  registerMenuGroup,
  registerOverlay,
  hasRunConfiguration,
  type MenuGroupContext,
} from "@/workbench/contributions";
import { templateTarget } from "./target";
import { openNewFileDialog, useNewFile } from "./files/newFileState";
import { openResourceBundleDialog, useResourceBundle } from "./files/resourceBundleState";
import { openSaveFileTemplateDialog, useSaveFileTemplate } from "./files/saveTemplateState";
import { defaultDirectory } from "./files/create";
import { availableFileTemplates, fileTemplates, useFileTemplates, watchTemplateProject } from "./files/store";
import type { FileTemplate } from "./files/model";
import { templateIcon } from "./files/icon";
import { syncTemplatesFromStorage } from "./sync";
import { EDIT_POINT_LANGUAGES, moveToEditPoint } from "./emmet/editPoints";
import { tagAtCaret, updateTag } from "./emmet/editor";
import { loadEmmet } from "./emmet/model";
import { useEmmetSettings, watchEmmetSettings } from "./emmet/store";
import { promptAbbreviation, usePrompt } from "./emmet/abbreviationPrompt";
import { tx, txPart } from "@/platform/i18n";
import type { ProjectType } from "@/ui/projectType";
import { useChooser } from "./popup/store";
import {
  insertLiveTemplate,
  saveAsLiveTemplate,
  surroundTarget,
  surroundWith,
  templateEditorExtension,
} from "./editor";

const ChooserHost = lazyWhen(
  () => useChooser((s) => s.request !== null),
  () => import("./popup/Chooser").then((m) => m.ChooserHost),
  { prefetch: true },
);

const AbbreviationDialogHost = lazyWhen(
  () => usePrompt((s) => s.pending !== null),
  () => import("./emmet/AbbreviationDialog").then((m) => m.AbbreviationDialogHost),
);

const SaveFileTemplateDialogHost = lazyWhen(
  () => useSaveFileTemplate((s) => s.request !== null),
  () => import("./files/SaveFileTemplateDialog").then((m) => m.SaveFileTemplateDialogHost),
);

const ResourceBundleDialogHost = lazyWhen(
  () => useResourceBundle((s) => s.directory !== null),
  () => import("./files/ResourceBundleDialog").then((m) => m.ResourceBundleDialogHost),
);

const NewFileDialogHost = lazyWhen(
  () => useNewFile((s) => s.request !== null),
  () => import("./files/NewFileDialog").then((m) => m.NewFileDialogHost),
);

const EDITOR_WHEN = "textEditorActive && !editorReadOnly && (editorFocus || !toolWindowFocus) && !embeddedEditorFocus";
const EDIT_POINT_WHEN = `textEditorActive && (editorFocus || !toolWindowFocus) && !embeddedEditorFocus && (${EDIT_POINT_LANGUAGES.map((id) => `editorLangId == ${id}`).join(" || ")})`;
const TEMPLATE_EDIT_WHEN = `${EDITOR_WHEN} || diffEditorFocus || embeddedEditorFocus`;
const diffPaneFocus = () => {
  const ctx = getContext();
  return !!(ctx.diffEditorFocus || ctx.embeddedEditorFocus);
};
const templateActionEnabled = () => !diffPaneFocus() || !!templateTarget();
const MARKUP_PATH = /\.(html?|xhtml|shtml|vue|svelte|xml)$/i;

async function updateTagWithEmmet() {
  if (!useEmmetSettings.getState().enabled) return;
  const target = templateTarget();
  if (!target) return;
  const tag = tagAtCaret(target.view, target.ctx.language);
  if (!tag) {
    notifications().notify({ level: "info", title: "No tag at the caret", key: "emmet-update-tag" });
    return;
  }
  const [abbreviation] = await Promise.all([
    promptAbbreviation({
      title: "Update Tag with Emmet",
      label: tx`Abbreviation for <${tag}>, e.g.`,
      example: "section.card#main[data-x=1]",
    }),
    loadEmmet(),
  ]);
  target.view.focus();
  if (abbreviation && !updateTag(target.view, target.ctx.language, abbreviation))
    notifications().notify({
      level: "warning",
      title: "Cannot update the tag",
      body: tx`'${abbreviation}' does not describe a single element.`,
      key: "emmet-update-tag",
    });
}

const editPointAction = (id: string, title: string, dir: 1 | -1): Action => ({
  id,
  title,
  category: "Navigate",
  when: EDIT_POINT_WHEN,
  keywords: ["emmet", "empty", "attribute", "tag"],
  run: () => {
    const view = activeEditor()?.view;
    if (view) moveToEditPoint(dir)(view);
  },
});

interface NewFileArg {
  directory?: string;
  templateId?: string;
  /** Without `templateId`: the template for this file extension (one with `kindId` preferred). */
  extension?: string;
  name?: string;
  kindId?: string;
  /** An ad-hoc template from another feature (New › HTTP Request), not kept in the template store. */
  template?: FileTemplate;
}

const isTemplate = (t: unknown): t is FileTemplate =>
  !!t &&
  typeof (t as FileTemplate).name === "string" &&
  Array.isArray((t as FileTemplate).kinds) &&
  (t as FileTemplate).kinds.length > 0;

function templateForExtension(extension: string | undefined, kindId: string | undefined): string | undefined {
  if (!extension) return undefined;
  const matching = availableFileTemplates(fileTemplates()).filter((t) => t.extension === extension);
  return (matching.find((t) => t.kinds.some((k) => k.id === kindId)) ?? matching[0])?.id;
}

function directoryOf(arg: unknown): string | null {
  const a = (arg ?? {}) as NewFileArg;
  const dir = a.directory ?? defaultDirectory();
  return dir && !isArchivePath(dir) && !isLibraryPath(dir) ? dir : null;
}

function newFileAction(t: FileTemplate): Action {
  return {
    id: `templates.new.${t.id}`,
    title: t.id === "file" ? "New Empty File…" : tx`New ${txPart(t.name)}…`,
    category: "File",
    icon: templateIcon(t),
    when: "projectOpen",
    keywords: [
      ...new Set(["new", "create", "template", t.extension, ...t.kinds.map((k) => k.extension), t.defaultName]),
    ].filter((k): k is string => !!k),
    run: ({ arg }) => {
      const directory = directoryOf(arg);
      if (directory) openNewFileDialog({ directory, templateId: t.id });
    },
  };
}

// Generic templates (including JavaScript and TypeScript) and user or plugin templates
// have no project type restriction.
const templateProjectTypes: Partial<Record<string, readonly ProjectType[]>> = {
  vue: ["vite", "node"],
  svelte: ["vite", "node"],
  rust: ["cargo"],
  python: ["python"],
  jupyter: ["python"],
  go: ["go"],
  "go-mod": ["go"],
  zig: ["zig"],
  "cpp-source": ["cmake", "make", "unreal"],
  "cpp-header": ["cmake", "make", "unreal"],
  php: ["php"],
  "php-class": ["php"],
  java: ["maven", "gradle", "android"],
  kotlin: ["maven", "gradle", "android"],
  "resource-bundle": ["maven", "gradle", "android"],
};

function fitsProject(id: string, known: MenuGroupContext["projectTypes"]): boolean {
  const types = templateProjectTypes[id];
  return !types || !known?.length || types.some((type) => known.includes(type));
}

/** New popup / New › entries: the enabled templates ("File" is the project view's own entry), then From Template…. */
function registerNewMenuGroups(): () => void {
  const arg = (ctx: MenuGroupContext) => (ctx.paths[0] ? { directory: ctx.paths[0] } : undefined);
  const disposers = [
    registerMenuGroup({
      id: "templates.new",
      menus: ["new"],
      order: 10,
      items: (_menu, ctx) => {
        const directory = ctx.paths[0];
        const tomcat = directory !== undefined && hasRunConfiguration("tomcat", directory);
        return availableFileTemplates(fileTemplates())
          .filter((t) => {
            if (t.id === "file") return false;
            if (t.id === "tomcat-context") return tomcat;
            return fitsProject(t.id, ctx.projectTypes);
          })
          .map((t) => ({
            kind: "action",
            action: `templates.new.${t.id}`,
            arg: arg(ctx),
            label: t.name,
            icon: templateIcon(t),
          }));
      },
    }),
    registerMenuGroup({
      id: "templates.newResourceBundle",
      menus: ["new"],
      order: 20,
      items: (_menu, ctx) =>
        fitsProject("resource-bundle", ctx.projectTypes)
          ? [{ kind: "action", action: "templates.newResourceBundle", arg: arg(ctx), label: "Resource Bundle" }]
          : [],
    }),
    registerMenuGroup({
      id: "templates.newFromTemplate",
      menus: ["new"],
      order: 100,
      items: (_menu, ctx) => [
        { kind: "action", action: "templates.newFromTemplate", arg: arg(ctx), label: "From Template…" },
      ],
    }),
  ];
  return () => disposers.forEach((d) => d());
}

function registerFileTemplateActions(): () => void {
  let dispose = () => {};
  const sync = (templates: FileTemplate[]) => {
    dispose();
    dispose = registerActions(availableFileTemplates(templates).map(newFileAction));
  };
  sync(useFileTemplates.getState().templates);
  const unsub = useFileTemplates.subscribe((s, prev) => {
    if (s.templates !== prev.templates) sync(s.templates);
  });
  return () => {
    unsub();
    dispose();
  };
}

export function activate(): () => void {
  const disposers = [
    // Not loaded with the first editor: Tab typed before it arrived would indent instead of expanding.
    registerEditorContribution({
      id: "templates",
      order: 90,
      extensions: templateEditorExtension,
      diffEditExtensions: templateEditorExtension,
    }),
    registerOverlay({ id: "templates.chooser", component: ChooserHost }),
    registerOverlay({ id: "templates.newFile", component: NewFileDialogHost }),
    registerOverlay({ id: "templates.newResourceBundle", component: ResourceBundleDialogHost }),
    registerOverlay({ id: "templates.saveFileAsTemplate", component: SaveFileTemplateDialogHost }),
    registerOverlay({ id: "templates.emmetAbbreviation", component: AbbreviationDialogHost }),
    registerMenuGroup({
      id: "templates.emmet",
      menus: ["editor"],
      order: 60,
      items: (_menu, { paths: [path] }) =>
        path && MARKUP_PATH.test(path) ? [{ kind: "action", action: "emmet.updateTag" }] : [],
    }),
    registerActions([
      {
        id: "code.insertLiveTemplate",
        title: "Insert Live Template…",
        category: "Code",
        when: TEMPLATE_EDIT_WHEN,
        enabled: templateActionEnabled,
        keywords: ["snippet", "template", "abbreviation"],
        run: () => {
          const target = templateTarget();
          if (target) insertLiveTemplate(target.view);
        },
      },
      {
        id: "code.surroundWith",
        title: "Surround With…",
        category: "Code",
        when: TEMPLATE_EDIT_WHEN,
        enabled: templateActionEnabled,
        keywords: ["wrap", "if", "try", "region"],
        run: async () => {
          const target = templateTarget();
          if (!target) return;
          const range = await surroundTarget(target.view, target.ctx);
          if (templateTarget()?.view === target.view) surroundWith(target.view, range);
        },
      },
      {
        id: "code.surroundWithLiveTemplate",
        title: "Surround with Live Template…",
        category: "Code",
        when: TEMPLATE_EDIT_WHEN,
        enabled: templateActionEnabled,
        keywords: ["wrap", "snippet", "template", "selection"],
        run: async () => {
          const target = templateTarget();
          if (!target) return;
          const range = await surroundTarget(target.view, target.ctx);
          if (templateTarget()?.view === target.view) surroundWith(target.view, range, true);
        },
      },
      {
        id: "code.saveAsLiveTemplate",
        title: "Save as Live Template…",
        category: "Tools",
        when: `(textEditorActive && editorHasSelection && (editorFocus || !toolWindowFocus) && !embeddedEditorFocus) || diffEditorFocus || embeddedEditorFocus`,
        enabled: () => {
          if (!diffPaneFocus()) return true;
          const target = templateTarget();
          return !!target?.view.state.selection.ranges.some((range) => !range.empty);
        },
        keywords: ["snippet", "template", "selection"],
        run: () => {
          const target = templateTarget();
          if (target) saveAsLiveTemplate(target.view);
        },
      },
      {
        id: "templates.saveFileAsTemplate",
        title: "Save File as Template…",
        category: "File",
        when: "textEditorActive && (editorFocus || !toolWindowFocus) && !embeddedEditorFocus",
        keywords: ["file", "template", "save"],
        enabled: () => {
          const editor = activeEditor();
          return !!editor?.ctx.path && !editor.ctx.virtual;
        },
        run: () => {
          const editor = activeEditor();
          if (!editor?.ctx.path || editor.ctx.virtual) return;
          openSaveFileTemplateDialog({ path: editor.ctx.path, body: editor.view.state.doc.toString() });
        },
      },
      {
        id: "emmet.updateTag",
        title: "Update Tag with Emmet",
        category: "Code",
        when: `${EDITOR_WHEN} && (editorLangId == html || editorLangId == vue || editorLangId == svelte || editorLangId == xml)`,
        enabled: () => useEmmetSettings.getState().enabled,
        keywords: ["emmet", "tag", "rename", "class", "attribute"],
        run: updateTagWithEmmet,
      },
      editPointAction("emmet.nextEditPoint", "Next Emmet Edit Point", 1),
      editPointAction("emmet.previousEditPoint", "Previous Emmet Edit Point", -1),
      {
        id: "templates.newFromTemplate",
        title: "New from Template…",
        category: "File",
        icon: "plus",
        when: "projectOpen",
        keywords: ["new", "file", "create", "class"],
        run: ({ arg }) => {
          const directory = directoryOf(arg);
          if (!directory) return;
          const a = (arg ?? {}) as NewFileArg;
          if (isTemplate(a.template))
            return openNewFileDialog({ directory, template: a.template, name: a.name, kindId: a.kindId });
          openNewFileDialog({
            directory,
            templateId: a.templateId ?? templateForExtension(a.extension, a.kindId),
            name: a.name,
            kindId: a.kindId,
          });
        },
      },
      {
        id: "templates.newResourceBundle",
        title: "New Resource Bundle…",
        category: "File",
        icon: "file-properties",
        when: "projectOpen",
        keywords: ["new", "create", "properties", "i18n", "locale", "messages"],
        run: ({ arg }) => {
          const directory = directoryOf(arg);
          if (directory) openResourceBundleDialog(directory);
        },
      },
    ]),
    registerFileTemplateActions(),
    registerNewMenuGroups(),
    syncTemplatesFromStorage(),
    watchEmmetSettings(loadEmmet),
    watchTemplateProject(),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
