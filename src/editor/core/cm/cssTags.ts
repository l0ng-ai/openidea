import { tags as t, type styleTags } from "@lezer/highlight";

/**
 * PyCharm CSS colours: selectors fall back to HTML tag name, property names to
 * HTML attribute name, values and units to HTML attribute value.
 */
export const CSS_TAGS: Parameters<typeof styleTags>[0] = {
  "FeatureName PropertyName": t.attributeName,
  "ValueName FontName Unit": t.attributeValue,
  "ClassName IdName PseudoClassName ColorLiteral CallTag": t.tagName,
};
