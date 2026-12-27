/** Jinja2 support loads with the first editor that can name a template. */
import { activateForLanguages } from "@/editor/languageActivation";

export const activate = () =>
  activateForLanguages("jinja", ["jinja", "jinja-html", "python"], () => import("./editor"));
