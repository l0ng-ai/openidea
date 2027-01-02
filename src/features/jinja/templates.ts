/**
 * Template names in Jinja2 `extends` / `include` / `import` / `from` tags and in Flask's,
 * FastAPI's and Django's rendering calls (and Django's `inclusion_tag`, `template_name` and admin
 * templates): completion and go to definition. The shared resolution is in
 * `@/editor/templateResolution`, so Django's template navigation and gutters use the same
 * `templates` folders cache and Flask `template_folder` declarations.
 */
export {
  flaskTemplateFolders,
  forgetTemplates,
  isTemplateFilesChange,
  isTemplateRootSource,
  isTemplateSource,
  resolveTemplate,
  templateCompletion,
  templateCompletionExtension,
  templateFiles,
  templateName,
  templateNameAt,
  templateNavigation,
} from "@/editor/templateResolution";
