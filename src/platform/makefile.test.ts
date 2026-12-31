import { expect, it } from "vitest";
import { recipePrefix } from "./makefile";

it.each([
  [".RECIPEPREFIX = >", ">"],
  [".RECIPEPREFIX=>>", ">"],
  ["export .RECIPEPREFIX := > # not a tab", ">"],
  [".RECIPEPREFIX ::= |", "|"],
  [".RECIPEPREFIX += >", ">"],
  [".RECIPEPREFIX +=", "\t"],
  [".RECIPEPREFIX := $(empty) $(empty)", " "],
  [".RECIPEPREFIX := $() $()", " "],
  // Make takes the value of `=` as written.
  [".RECIPEPREFIX = $(empty) $(empty)", "$"],
  // Not known, or without effect.
  [".RECIPEPREFIX := $(PREFIX)", "\t"],
  [".RECIPEPREFIX := $(TAB) # a tab", "\t"],
  [".RECIPEPREFIX += $(PREFIX)", "\t"],
  [".RECIPEPREFIX ?= >", "\t"],
  ["all: .RECIPEPREFIX = >", "\t"],
  ["# .RECIPEPREFIX = >", "\t"],
  ["MY.RECIPEPREFIX = >", "\t"],
])("reads the recipe prefix %s sets", (line, prefix) => {
  expect(recipePrefix(line, "\t")).toBe(prefix);
});

it.each([
  [".RECIPEPREFIX =", "\t"],
  [".RECIPEPREFIX = # none", "\t"],
  [".RECIPEPREFIX := $(empty)", "\t"],
  [".RECIPEPREFIX := $(PREFIX)", ">"],
  [".RECIPEPREFIX += x", ">"],
  [".RECIPEPREFIX ?= x", ">"],
  ["undefine .RECIPEPREFIX", ">"],
  ["all: dep", ">"],
])("changes a set recipe prefix with %s", (line, prefix) => {
  expect(recipePrefix(line, ">")).toBe(prefix);
});
