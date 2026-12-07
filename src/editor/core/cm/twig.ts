/**
 * Twig templates (Symfony, Drupal, Craft): HTML with Twig's tags, expressions
 * and comments. Twig took its delimiters and most of its syntax from Jinja, so
 * the template layer is `@codemirror/lang-jinja`'s grammar, with `{# #}`
 * comments in the markup too. Without that package's completion: its tags and
 * filters are Jinja's, and the PHP language server completes Twig's.
 */
import { LanguageSupport } from "@codemirror/language";
import { closePercentBrace, jinjaLanguage } from "@codemirror/lang-jinja";
import { html, htmlLanguage } from "@codemirror/lang-html";

const TWIG_COMMENT = { block: { open: "{#", close: "#}" } };

export function twig(): LanguageSupport {
  return new LanguageSupport(jinjaLanguage, [
    html().support,
    htmlLanguage.data.of({ commentTokens: TWIG_COMMENT, closeBrackets: { brackets: ["{"] } }),
    jinjaLanguage.data.of({ commentTokens: TWIG_COMMENT }),
    closePercentBrace,
  ]);
}
