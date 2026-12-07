/**
 * Razor's token types, which Roslyn's Razor support adds to its C# legend: tag helpers and
 * components colour as the classes they are, the attributes bound to their properties as
 * properties, and directives (`@model`, `@onclick`) as keywords. Markup and the `@` keep the
 * syntax colours.
 */
import { registerLanguageSemantics, type LanguageSemantics } from "../languages";

const RAZOR_CLASSES: Record<string, string> = {
  razorTagHelperElement: "cm-sem-type",
  razorComponentElement: "cm-sem-type",
  razorTagHelperAttribute: "cm-sem-property",
  razorComponentAttribute: "cm-sem-property",
  razorDirective: "cm-sem-keyword",
  razorDirectiveAttribute: "cm-sem-keyword",
};

const razorSemantics: LanguageSemantics = {
  tokenClasses({ type, classes }) {
    const cls = Object.hasOwn(RAZOR_CLASSES, type) ? RAZOR_CLASSES[type] : undefined;
    if (cls && !classes.includes(cls)) classes.push(cls);
  },
};

registerLanguageSemantics("razor", razorSemantics);
