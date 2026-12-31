/** What the "Overwritten property" inspection knows about properties: what shorthands set, and long-known values. */

const SIDE = "(?:top|right|bottom|left)";

/** The properties a shorthand sets. Newer shorthands, such as `inset`, may follow their longhands for older browsers. */
const SHORTHANDS = new Map<string, RegExp>([
  ["margin", RegExp(`^margin-${SIDE}$`)],
  ["padding", RegExp(`^padding-${SIDE}$`)],
  ["border", RegExp(`^border-(?:${SIDE}(?:-(?:width|style|color))?|width|style|color|image(?:-.+)?)$`)],
  ...["top", "right", "bottom", "left"].map((side): [string, RegExp] => [
    `border-${side}`,
    RegExp(`^border-${side}-(?:width|style|color)$`),
  ]),
  ...["width", "style", "color"].map((kind): [string, RegExp] => [
    `border-${kind}`,
    RegExp(`^border-${SIDE}-${kind}$`),
  ]),
  ["border-radius", /^border-(?:top|bottom)-(?:left|right)-radius$/],
  ["outline", /^outline-(?:width|style|color)$/],
  ["background", /^background-(?:color|image|repeat|attachment|position(?:-[xy])?|size|origin|clip)$/],
  ["font", /^(?:font-(?:style|variant|weight|stretch|size|family)|line-height)$/],
  ["list-style", /^list-style-(?:type|position|image)$/],
  ["overflow", /^overflow-[xy]$/],
  ["flex", /^flex-(?:grow|shrink|basis)$/],
]);

/** The shorthands that set all that `property` does. */
export const shorthandsOf = (property: string): string[] =>
  [...SHORTHANDS].flatMap(([shorthand, longhands]) => (longhands.test(property) ? [shorthand] : []));

const oneOf = (...words: string[]) => `(?:${words.join("|")})`;
const upTo = (count: number, value: string) => `${value}(?: ${value}){0,${count - 1}}`;

const NUMBER = "(?:\\d*\\.)?\\d+";
const WITH_UNIT = `${NUMBER}(?:px|r?em|ex|ch|v[wh]|vmin|cm|mm|in|p[tc])`;
const LENGTH = `(?:0*\\.?0+|${WITH_UNIT})`;
const SIZE = `(?:${LENGTH}|${NUMBER}%)`;
const OFFSET = `[-+]?${SIZE}`;
const COLOR = oneOf(
  "#[\\da-f]{3}",
  "#[\\da-f]{6}",
  ..."transparent aqua black blue fuchsia gray grey green lime maroon navy olive orange purple red silver teal".split(
    " ",
  ),
  ..."white yellow brown cyan gold pink tomato crimson coral salmon tan violet indigo magenta".split(" "),
);
const LINE_WIDTH = oneOf(LENGTH, "thin", "medium", "thick");
const LINE_STYLE = oneOf(..."none dotted dashed solid double groove ridge inset outset".split(" "));
const BORDER_STYLE = `(?:${LINE_STYLE}|hidden)`;
const URL = "url\\((?:\"[^\"]*\"|'[^']*'|[^\"'()\\s]*)\\)";
const FAMILY = "(?:\"[^\"]*\"|'[^']*'|(?!(?:inherit|initial|unset|default)\\b)-?[a-z_][\\w-]*(?: -?[a-z_][\\w-]*)*)";
const FAMILIES = `${FAMILY}(?:, ?${FAMILY})*`;
const FONT_SIZE = oneOf(
  SIZE,
  "xx-small",
  "x-small",
  "small",
  "medium",
  "large",
  "x-large",
  "xx-large",
  "smaller",
  "larger",
);
const FONT_WEIGHT = oneOf("normal", "bold", "bolder", "lighter", "[1-9]00");
/** What may precede the size in `font`. */
const FONT_STYLE = `(?:(?:(?:italic|oblique) )?(?:small-caps )?(?:${FONT_WEIGHT} )?|${FONT_WEIGHT} (?:italic|oblique) )`;
const LINE_HEIGHT = oneOf("normal", NUMBER, SIZE);
const OVERFLOW = oneOf("visible", "hidden", "scroll", "auto");

/** At least one of `kinds`, each at most once, in any order. */
const anyOrder = (...kinds: string[]) => {
  const parts = kinds.map((kind) => RegExp(`^(?:${kind})(?= |$)`));
  return (value: string) => {
    const left = new Set(parts);
    let rest = value;
    while (rest) {
      const part = [...left].find((p) => p.test(rest));
      if (!part) return false;
      left.delete(part);
      rest = rest.replace(part, "").trimStart();
    }
    return left.size < parts.length;
  };
};

const matches = (pattern: string) => {
  const whole = RegExp(`^(?:${pattern})$`);
  return (value: string) => whole.test(value);
};

const colorValue = matches(COLOR);

/** Values that every browser takes, Internet Explorer 11 included. */
const KNOWN: [names: RegExp, test: (value: string) => boolean][] = [
  [/^(?:min-)?(?:width|height)$/, matches(`${SIZE}|auto`)],
  [/^max-(?:width|height)$/, matches(`${SIZE}|none`)],
  [/^(?:top|right|bottom|left|margin-.+)$/, matches(`${OFFSET}|auto`)],
  [/^margin$/, matches(upTo(4, oneOf(OFFSET, "auto")))],
  [/^padding$/, matches(upTo(4, SIZE))],
  [/^padding-.+$/, matches(SIZE)],
  [/^(?:color|background-color|outline-color|border-(?:top|right|bottom|left)-color)$/, colorValue],
  [/^border-color$/, matches(upTo(4, COLOR))],
  [/^border-style$/, matches(upTo(4, BORDER_STYLE))],
  [/^border-width$/, matches(upTo(4, LINE_WIDTH))],
  [/^border-(?:top|right|bottom|left)-style$/, matches(BORDER_STYLE)],
  [/^border-(?:top|right|bottom|left)-width$/, matches(LINE_WIDTH)],
  [/^border(?:-(?:top|right|bottom|left))?$/, anyOrder(LINE_WIDTH, BORDER_STYLE, COLOR)],
  [/^outline$/, anyOrder(LINE_WIDTH, LINE_STYLE, COLOR)],
  [/^border-radius$/, matches(upTo(4, SIZE))],
  [/^border-(?:top|bottom)-(?:left|right)-radius$/, matches(SIZE)],
  [
    /^background$/,
    anyOrder(
      COLOR,
      `${URL}|none`,
      "repeat-x|repeat-y|repeat|no-repeat",
      "scroll|fixed",
      `(?:left|center|right|${OFFSET})(?: (?:top|center|bottom|${OFFSET}))?`,
    ),
  ],
  [/^background-image$/, matches(`${URL}|none`)],
  [/^background-repeat$/, matches("repeat-x|repeat-y|repeat|no-repeat")],
  [/^font$/, matches(`${FONT_STYLE}${FONT_SIZE}(?: ?/ ?${LINE_HEIGHT})? ${FAMILIES}`)],
  [/^font-family$/, matches(FAMILIES)],
  [/^font-size$/, matches(FONT_SIZE)],
  [/^font-weight$/, matches(FONT_WEIGHT)],
  [/^font-style$/, matches("normal|italic|oblique")],
  [/^line-height$/, matches(LINE_HEIGHT)],
  [/^letter-spacing$/, matches(`normal|[-+]?${LENGTH}`)],
  [/^text-align$/, matches("left|right|center|justify")],
  [/^text-decoration$/, matches("none|underline|overline|line-through")],
  [/^text-transform$/, matches("none|capitalize|uppercase|lowercase")],
  [/^vertical-align$/, matches(`baseline|sub|super|top|text-top|middle|bottom|text-bottom|${OFFSET}`)],
  [/^white-space$/, matches("normal|nowrap|pre|pre-wrap|pre-line")],
  [
    /^display$/,
    matches("none|block|inline|inline-block|flex|inline-flex|list-item|table|inline-table|table-cell|table-row"),
  ],
  [/^position$/, matches("static|relative|absolute|fixed")],
  [/^float$/, matches("none|left|right")],
  [/^clear$/, matches("none|left|right|both")],
  [/^visibility$/, matches("visible|hidden|collapse")],
  [/^overflow(?:-[xy])?$/, matches(OVERFLOW)],
  [/^cursor$/, matches("auto|default|none|pointer|move|text|wait|help|crosshair|progress|not-allowed")],
  [/^opacity$/, matches(NUMBER)],
  [/^z-index$/, matches("auto|-?\\d+")],
  [/^box-sizing$/, matches("content-box|border-box")],
  [/^list-style$/, matches("none|disc|circle|square|decimal")],
  [/^list-style-type$/, matches("none|disc|circle|square|decimal")],
  // Internet Explorer drops a basis of `0` without a unit.
  [/^flex$/, matches(`none|auto|${NUMBER}(?: ${NUMBER}(?: (?:auto|${WITH_UNIT}|${NUMBER}%))?)?`)],
  [/^content$/, matches("none|normal|\"[^\"]*\"|'[^']*'")],
  [/^flex-(?:grow|shrink)$/, matches(NUMBER)],
];

/** Whether every browser takes `value` for `property`, so that it can't be there only for the newer ones. */
export function isKnownValue(property: string, value: string): boolean {
  return value === "inherit" || KNOWN.some(([names, test]) => names.test(property) && test(value));
}
