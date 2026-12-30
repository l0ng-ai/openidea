/**
 * An `else` belongs to the nearest `if` without one, so taking the braces away around such an `if` can
 * hand it the `else` of a statement further out.
 */
import type { SyntaxNode } from "@lezer/common";

/** Whether `statement` ends in an `if` that would take an `else` behind it. */
export function endsInOpenIf(statement: SyntaxNode): boolean {
  for (let node: SyntaxNode | null = statement; node && node.name !== "Block"; node = node.lastChild)
    if (node.name === "IfStatement" && !node.getChild("else") && !node.getChild("endif")) return true;
  return false;
}

/**
 * Whether an `else` or `elseif`, of any statement around `node`, is the next code after `node`. Not behind
 * a `?>…<?php`: after a `}` or `;` that tag is an empty statement, so an `if` in front of it is closed.
 */
export function elseFollows(node: SyntaxNode): boolean {
  for (let at: SyntaxNode | null = node; at; at = at.parent) {
    let after = at.nextSibling;
    while (after && after.name.endsWith("Comment")) after = after.nextSibling;
    if (after) return after.name === "else" || after.name === "elseif";
  }
  return false;
}
