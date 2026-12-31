const RECIPE_PREFIX = /^\s*(?:(?:override|export|private)\s+)*\.RECIPEPREFIX\s*((?::{1,3}|[+?!])?=)\s*(.*)$/s;

/**
 * The character recipe lines start with below `line`: the first one of the value it gives `.RECIPEPREFIX`, a tab for
 * an empty value, else `current`.
 */
export function recipePrefix(line: string, current: string): string {
  const match = RECIPE_PREFIX.exec(line);
  if (!match) return current;
  const [, operator, text] = match;
  // `?=` changes nothing, the variable is always defined.
  if (operator === "?=" || operator === "!=") return current;
  // `:= $(empty) $(empty)` is the way to write a space.
  const expanded = operator === "=" ? text! : text!.replace(/\$(?:\((?:empty|EMPTY)?\)|\{(?:empty|EMPTY)?\})/g, "");
  const value = expanded.startsWith("#") ? "" : expanded;
  // What other expansions start with isn't known here.
  if (operator !== "=" && value.startsWith("$")) return current;
  if (operator === "+=") return current === "\t" ? (value[0] ?? current) : current;
  return value[0] ?? "\t";
}
