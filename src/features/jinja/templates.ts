/**
 * Jinja2 template names: completion and go to definition for template names in tags and
 * rendering calls. The shared resolution is in `@/editor/templateResolution`, so Django's
 * template navigation and gutters use the same `templates` folders cache.
 */
export {
  forgetTemplates,
  isTemplateSource,
  resolveTemplate,
  templateCompletion,
  templateCompletionExtension,
  templateFiles,
  templateName,
  templateNameAt,
  templateNavigation,
} from "@/editor/templateResolution";
