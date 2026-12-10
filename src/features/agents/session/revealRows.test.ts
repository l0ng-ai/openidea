import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import styles from "../Session.module.css";
import { revealRowsAt } from "./Stream";

/** A 100px-tall stream of 50px rows scrolled to `scrollTop`, with layout faked for jsdom. */
function stream(rowCount: number, scrollTop: number) {
  const el = document.createElement("div");
  Object.defineProperty(el, "clientHeight", { value: 100 });
  Object.defineProperty(el, "scrollHeight", { value: rowCount * 50 });
  el.scrollTop = scrollTop;
  Object.defineProperty(el, "scrollTop", { value: scrollTop, writable: true });
  el.getBoundingClientRect = () => ({ top: 0, bottom: 100 }) as DOMRect;
  const rows = Array.from({ length: rowCount }, (_, i) => {
    const row = document.createElement("div");
    row.className = styles.conversationRow!;
    row.getBoundingClientRect = () => ({ top: i * 50 - scrollTop, bottom: (i + 1) * 50 - scrollTop }) as DOMRect;
    el.append(row);
    return row;
  });
  return { el, rows };
}

describe("revealRowsAt", () => {
  it("marks the rows a viewport around a far target before the jump", () => {
    const { el, rows } = stream(40, 0);
    revealRowsAt(el, el.scrollHeight);
    const near = rows.flatMap((row, i) => (row.hasAttribute("data-near") ? [i] : []));
    // Target 1900 (the end): rows reaching 1800 or below.
    expect(near).toEqual([35, 36, 37, 38, 39]);
  });

  it("leaves a short move to the observer", () => {
    const { el, rows } = stream(40, 1850);
    revealRowsAt(el, el.scrollHeight);
    expect(rows.some((row) => row.hasAttribute("data-near"))).toBe(false);
  });
});

/** The declarations of the rule whose selector is exactly `selector` in the session stylesheet. */
function rule(css: string, selector: string): string {
  const declarations = css.match(
    new RegExp(`(?:^|\\n)${selector.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`),
  )?.[1];
  // A renamed selector fails by name; an `undefined` here would make every assertion on it throw.
  if (declarations === undefined) throw new Error(`No rule with the selector \`${selector}\` in Session.module.css`);
  return declarations;
}

describe("session row layers", () => {
  // WebKit never frees a layer's surfaces when its height keeps crossing 2048px (a reply
  // streams, turns fold), so a row near the view paints into its own layer (#4057). One layer
  // per row makes laying out a long conversation cost about twice as much (#9047): a row away
  // from the view paints into the stream's layer instead.
  const css = readFileSync(resolve(import.meta.dirname, "../Session.module.css"), "utf8");

  it("keeps a conversation row off its own layer unless it is near the view", () => {
    expect(rule(css, ".stream > *")).not.toMatch(/will-change/);
    expect(rule(css, ".conversationRow")).not.toMatch(/will-change/);
    expect(rule(css, ".conversationRow[data-near]")).toMatch(/will-change:\s*transform\s*;/);
  });

  it("keeps the stream's other children on their own layer", () => {
    // The working indicator, the empty states and the spinner are not conversation rows and
    // never become `data-near`: without a layer they paint into the stream's layer again.
    expect(rule(css, ".stream > :not(.conversationRow)")).toMatch(/will-change:\s*transform\s*;/);
  });
});
