/**
 * Django in editors: URL names, settings constants, field lookups, Meta options, templates and type
 * stubs. Loads with the first Python file or template (`index.ts`).
 */
import { registerEditorContribution, registerNavigationProvider } from "@/editor/api";
import { docOf } from "@/editor/lsp/lsp";
import { forgetTemplates, isTemplateFilesChange, isTemplateRootSource } from "@/editor/templateResolution";
import { onIndexListChanged } from "@/platform/indexState";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { registerEditorBanner } from "@/workbench/contributions";
import { locateManage } from "./manage";
import { metaCompletionExtension } from "./meta";
import { forgetModels, isModels, lookupCompletionExtension } from "./models";
import { forgetSettings, isSettings, settingsCompletionExtension, settingsNavigation } from "./settings";
import { checkStubs, isCurrent, resetStubs, snapshotRetryDelay, startCheck, useStubs, useStubsBanner } from "./stubs";
import { djangoTemplateBlockCompletionExtension, forgetTemplateBlocks } from "./templateBlocks";
import { djangoTemplateGutter } from "./templateGutter";
import { templateInspectionExtension } from "./templateInspections";
import { djangoTemplatePartialExtension, partialNavigation } from "./templatePartials";
import {
  djangoTemplateNameCompletionExtension,
  djangoTemplateNavigation,
  djangoTemplateUrlArgumentCompletionExtension,
  djangoTemplateUrlCompletionExtension,
  forgetTemplateData,
} from "./templates";
import { templateLoadInspectionExtension } from "./templateLoadInspections";
import { templateText } from "./templateSnapshot";
import { djangoTemplateTagFilterCompletionExtension } from "./templateTagFilterCompletion";
import { djangoTemplateVariableCompletionExtension, templateVariableNavigation } from "./templateVariables";
import { templateSyntaxInspectionExtension } from "./templateSyntaxInspections";
import { templateTransIntentionExtension } from "./templateTransIntention";
import { staticReferenceInspectionExtension } from "./staticReferenceInspections";
import { forgetTemplateLibraries } from "./templatetags";
import { urlArgumentInspectionExtension } from "./urlArgumentInspections";
import { urlInspectionExtension } from "./urlInspections";
import { forgetUrlNames, urlCompletionExtension, urlNavigation } from "./urls";
import {
  djangoStaticCompletionExtension,
  djangoStaticNavigation,
  forgetStaticFiles,
  isStaticFilesChange,
} from "./staticFiles";

/** What URL names are read from: a manage.py tells which folder modules are imported from. */
const isUrls = (path: string) => /\/(?:urls|manage)\.py$/.test(path);
const isPythonFile = (path: string) => path.endsWith(".py");
const isTemplateTags = (path: string) => /[\\/]templatetags[\\/]/.test(path);

/** A Django project's interpreter without type stubs gets the banner. */
async function checkProject(attempt = 0) {
  const token = startCheck();
  const { manage, python } = await locateManage().catch(() => ({ manage: null, python: null }));
  // No longer a Django project (another interpreter, manage.py gone): the previous banner goes.
  if (!manage) return checkStubs(null, undefined, token);
  const container = await call(commands.sdkContainerPython()).catch(() => null);
  if (!container) return checkStubs(python, undefined, token);
  // The snapshot is being taken: its packages and interpreter come once it is done.
  const delay = container.updating ? snapshotRetryDelay(attempt) : null;
  if (delay !== null) setTimeout(() => isCurrent(token) && void checkProject(attempt + 1), delay);
  const packages = container.packages.map((p) => p.name);
  return checkStubs(container.stubsPython, packages, token);
}

export function activate(): () => void {
  const disposers = [
    registerNavigationProvider(async (view, offset) => {
      const doc = docOf(view);
      if (!doc || doc.virtual || doc.language !== "python") return null;
      const line = view.state.doc.lineAt(offset);
      // With what comes before the line: `reverse(` may end the one above.
      const base = Math.max(0, line.from - 200);
      return urlNavigation(view.state.doc.sliceString(base, line.to), base, offset);
    }),
    registerNavigationProvider(async (view, offset) => {
      const doc = docOf(view);
      if (!doc || doc.virtual || doc.language !== "python") return null;
      return settingsNavigation(templateText(view.state.doc), offset);
    }),
    registerNavigationProvider(async (view, offset) => {
      const doc = docOf(view);
      if (!doc || doc.virtual || doc.language !== "django-html") return null;
      return djangoTemplateNavigation(doc.path, templateText(view.state.doc), offset);
    }),
    registerNavigationProvider(async (view, offset) => {
      const doc = docOf(view);
      if (!doc || doc.virtual || doc.language !== "django-html") return null;
      return djangoStaticNavigation(templateText(view.state.doc), offset);
    }),
    registerEditorContribution({ id: "django.urlNames", extensions: urlCompletionExtension }),
    registerEditorContribution({ id: "django.settings", extensions: settingsCompletionExtension }),
    registerEditorContribution({ id: "django.lookups", extensions: lookupCompletionExtension }),
    registerEditorContribution({ id: "django.metaOptions", extensions: metaCompletionExtension }),
    registerEditorContribution({ id: "django.templates", extensions: djangoTemplateGutter }),
    registerEditorContribution({ id: "django.templateUrls", extensions: djangoTemplateUrlCompletionExtension }),
    registerEditorContribution({
      id: "django.templateUrlArguments",
      extensions: djangoTemplateUrlArgumentCompletionExtension,
    }),
    registerEditorContribution({ id: "django.templateNames", extensions: djangoTemplateNameCompletionExtension }),
    registerEditorContribution({ id: "django.templateInspections", extensions: templateInspectionExtension }),
    registerEditorContribution({ id: "django.urlInspections", extensions: urlInspectionExtension }),
    registerEditorContribution({
      id: "django.urlArgumentInspections",
      extensions: urlArgumentInspectionExtension,
    }),
    registerEditorContribution({ id: "django.templateBlocks", extensions: djangoTemplateBlockCompletionExtension }),
    registerEditorContribution({
      id: "django.templateLoadInspections",
      extensions: templateLoadInspectionExtension,
    }),
    registerEditorContribution({ id: "django.staticPaths", extensions: djangoStaticCompletionExtension }),
    registerEditorBanner({ id: "django.stubs", order: 12, useBanner: useStubsBanner }),
    onIdeEvent("fsChanged", (e) => {
      const changed = [...e.created, ...e.modified, ...e.removed];
      if (changed.some(isUrls)) forgetUrlNames();
      if (changed.some(isModels)) forgetModels();
      if (changed.some(isSettings)) forgetSettings();
      if (changed.some((path) => isPythonFile(path) || isTemplateFilesChange(path))) forgetTemplateData();
      if (changed.some(isTemplateFilesChange)) forgetTemplateBlocks();
      if (changed.some((path) => isTemplateTags(path) || isSettings(path))) forgetTemplateLibraries();
      if (
        [...e.created, ...e.removed].some((path) => isTemplateFilesChange(String(path))) ||
        e.modified.some((path) => isTemplateRootSource(String(path)))
      )
        forgetTemplates();
      if (changed.some(isStaticFilesChange)) forgetStaticFiles();
    }),
    // A fresh open races the index: manage.py, urls.py, models.py, templates and templatetags may not be indexed yet.
    onIndexListChanged(() => {
      forgetUrlNames();
      forgetModels();
      forgetSettings();
      forgetTemplates();
      forgetTemplateData();
      forgetTemplateBlocks();
      forgetTemplateLibraries();
      forgetStaticFiles();
      if (!useStubs.getState().python) void checkProject();
    }),
    // Another interpreter for the project.
    onIdeEvent("settingsChanged", (e) => e.key.startsWith("languages.python") && void checkProject()),
    useProject.subscribe((s, prev) => {
      if (s.project?.root === prev.project?.root) return;
      forgetUrlNames();
      forgetModels();
      forgetSettings();
      forgetTemplates();
      forgetTemplateData();
      forgetTemplateBlocks();
      forgetTemplateLibraries();
      forgetStaticFiles();
      resetStubs();
      if (s.project) void checkProject();
    }),
    registerNavigationProvider(async (view, offset) => {
      const doc = docOf(view);
      if (!doc || doc.virtual || doc.language !== "django-html") return null;
      return partialNavigation(doc.language, doc.path, templateText(view.state.doc), offset);
    }),
    registerEditorContribution({ id: "django.templatePartials", extensions: djangoTemplatePartialExtension }),
    registerNavigationProvider(async (view, offset) => {
      const doc = docOf(view);
      if (!doc || doc.virtual || doc.language !== "django-html") return null;
      return templateVariableNavigation(doc.path, templateText(view.state.doc), offset);
    }),
    registerEditorContribution({
      id: "django.templateVariables",
      extensions: djangoTemplateVariableCompletionExtension,
    }),
    registerEditorContribution({
      id: "django.templateSyntaxInspections",
      extensions: templateSyntaxInspectionExtension,
    }),
    registerEditorContribution({
      id: "django.templateTagFilterCompletion",
      extensions: djangoTemplateTagFilterCompletionExtension,
    }),
    registerEditorContribution({
      id: "django.staticReferenceInspections",
      extensions: staticReferenceInspectionExtension,
    }),
    registerEditorContribution({
      id: "django.templateTransIntention",
      extensions: templateTransIntentionExtension,
    }),
  ];
  if (useProject.getState().project) void checkProject();
  return () => disposers.reverse().forEach((d) => d());
}
