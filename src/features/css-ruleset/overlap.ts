/** The properties a declaration of `property` sets, as the browser expands it. */
const longhands = new Map<string, string[]>();

function longhandsOf(property: string): string[] {
  let found = longhands.get(property);
  if (!found) {
    const { style } = document.createElement("div");
    style.setProperty(property, "inherit");
    found = style.length ? Array.from(style) : [property];
    longhands.set(property, found);
  }
  return found;
}

/** `margin-left` and `margin-inline-start` may be the same side: what is left without the side. */
function sideless(longhand: string): { family: string; logical: boolean } {
  const logical = /(?:^|-)(?:block|inline)(?:-|$)/.test(longhand);
  const family = longhand
    .replace(/^(?:top|right|bottom|left)$/, "inset")
    .replace(/^((?:min-|max-|contain-intrinsic-)?)(?:width|height|(?:block|inline)-size)$/, "$1size")
    .replace(/^border-(?:(?:top|bottom)-(?:left|right)|(?:start|end)-(?:start|end))-radius$/, "radius")
    .replace(/-(?:top|right|bottom|left|x|y|(?:block|inline)(?:-(?:start|end))?)(?=-|$)/, "");
  return { family, logical: logical || /^border-(?:start|end)-/.test(longhand) };
}

/** Whether both properties may set the same thing, so that the later one of the two declarations wins. */
export function overlap(a: string, b: string): boolean {
  if (a.startsWith("--") || b.startsWith("--")) return a === b;
  const [first, second] = [a, b].map((name) =>
    name
      .toLowerCase()
      .replace(/^-(?:webkit|moz|ms|o)-/, "")
      .replace(/^(margin|padding|border)-(start|end)(?!-(?:start|end))/, "$1-inline-$2")
      .replace(/^(margin|padding|border)-before/, "$1-block-start")
      .replace(/^(margin|padding|border)-after/, "$1-block-end")
      .replace(/^((?:min-|max-)?)logical-(?:width|height)$/, "$1inline-size")
      // Older browsers don't have it, so they can't tell that `white-space` sets it.
      .replace(/^text-wrap/, "white-space"),
  );
  if (first === "all" || second === "all") return true;
  if (first === second || first!.startsWith(`${second}-`) || second!.startsWith(`${first}-`)) return true;
  const others = longhandsOf(second!);
  return longhandsOf(first!).some((x) =>
    others.some((y) => {
      if (x === y) return true;
      const [p, q] = [sideless(x), sideless(y)];
      return p.family === q.family && p.logical !== q.logical;
    }),
  );
}
