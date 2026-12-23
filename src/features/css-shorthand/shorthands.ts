/** Combines the values of the properties a shorthand sets. */

const SIDES = ["top", "right", "bottom", "left"];
const CORNERS = ["top-left", "top-right", "bottom-right", "bottom-left"];

const each = (names: string[], pattern: string) => names.map((name) => pattern.replace("*", name));

/** Shorthands that take one value for each of their properties, in this order. */
const LONGHANDS = new Map<string, string[]>([
  ["margin", each(SIDES, "margin-*")],
  ["padding", each(SIDES, "padding-*")],
  ["inset", SIDES],
  ["scroll-margin", each(SIDES, "scroll-margin-*")],
  ["scroll-padding", each(SIDES, "scroll-padding-*")],
  ["border-width", each(SIDES, "border-*-width")],
  ["border-style", each(SIDES, "border-*-style")],
  ["border-color", each(SIDES, "border-*-color")],
  ["border-radius", each(CORNERS, "border-*-radius")],
  ["gap", ["row-gap", "column-gap"]],
  ["overflow", ["overflow-x", "overflow-y"]],
  ...["margin", "padding", "inset"].flatMap((name) =>
    ["block", "inline"].map((axis): [string, string[]] => [
      `${name}-${axis}`,
      each(["start", "end"], `${name}-${axis}-*`),
    ]),
  ),
]);

/** Each property of a shorthand, with that shorthand's name. */
export const SHORTHAND_OF = new Map([...LONGHANDS].flatMap(([name, longhands]) => longhands.map((l) => [l, name])));

/**
 * One number, hex color, word or function call. Not a Sass or Less variable: next to other values a `null` one drops
 * out of the list, and the minus of `-$x` subtracts.
 */
const VALUE =
  /^(?:[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(?:%|[a-z]+)?|#[\da-f]{3,8}|[a-z][\w-]*|(?:[a-z][\w-]*\.)?[a-z][\w-]*\(.*\))$/is;
/** Calls that may give no value, or another one each time. */
const UNSURE = /\bnull\b|random\(/i;
/** The calls that give exactly one length. */
const LENGTH_CALL = /^(?:calc|min|max|clamp|env)\(/i;
/** Values that can't stand next to others; Sass leaves a `null` out of the list. */
const ALONE = /^(?:inherit|initial|unset|revert|revert-layer|revert-rule|null)$/i;

function isSingle(value: string): boolean {
  if (!VALUE.test(value)) return false;
  let depth = 0;
  for (const c of value) {
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (!depth && /\s/.test(c)) return false;
    if (depth < 0) return false;
  }
  return !depth;
}

/** The value of `shorthand` that sets its properties to `values` (by lower-case name); null when there is none. */
export function shorthandValue(shorthand: string, values: ReadonlyMap<string, string>): string | null {
  const longhands = LONGHANDS.get(shorthand)!;
  const parts = longhands.map((name) => values.get(name) ?? "");
  if (values.size !== parts.length || !parts.every(isSingle)) return null;
  if (parts.some((part) => part.includes("(") && UNSURE.test(part))) return null;
  // A corner takes two radii, so `var(--r)` there may stand for both.
  if (shorthand === "border-radius" && parts.some((part) => part.includes("(") && !LENGTH_CALL.test(part))) return null;
  // A side that repeats its opposite, or the first, is left out.
  if (parts.length === 4 && parts[3] === parts[1]) parts.pop();
  if (parts.length === 3 && parts[2] === parts[0]) parts.pop();
  if (parts.length === 2 && parts[1] === parts[0]) parts.pop();
  return parts.length > 1 && parts.some((part) => ALONE.test(part)) ? null : parts.join(" ");
}
