import { LanguageDescription } from "@codemirror/language";

/** The mode itself, with the JavaScript one for its scripts, loads with the first request file. */
export const httpLanguageDescription = LanguageDescription.of({
  name: "HTTP",
  extensions: ["http", "rest"],
  load: () => import("./language").then((m) => m.httpSupport),
});
