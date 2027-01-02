import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { forceParsing } from "@codemirror/language";
import { java } from "@codemirror/lang-java";
import { languages } from "@codemirror/language-data";
import { fillParagraph } from "./fillParagraph";
import { loadSupport } from "./languages";
import { documentLanguage } from "./renderedDocs";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** `|` marks the caret. */
function make(text: string, extensions: Extension = []) {
  const at = text.indexOf("|");
  const view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: EditorSelection.cursor(at),
      extensions,
    }),
    parent: document.body,
  });
  forceParsing(view, view.state.doc.length, 5000);
  views.push(view);
  return view;
}

function show(v: EditorView) {
  const doc = v.state.doc.toString();
  const head = v.state.selection.main.head;
  return doc.slice(0, head) + "|" + doc.slice(head);
}

describe("fill paragraph", () => {
  it("re-wraps a run of line comments to the hard wrap column", () => {
    const text = "class A {\n  // one two three\n  // four| five six\n  // seven\n  int a;\n}";
    const v = make(text, java());
    expect(fillParagraph(v, 20)).toBe(true);
    expect(show(v)).toBe(text);
    expect(fillParagraph(v, 40)).toBe(true);
    expect(show(v)).toBe("class A {\n  // one two three four| five six seven\n  int a;\n}");
  });

  it("breaks before the word that would cross the column and keeps a long word on its own line", () => {
    const v = make("// aaa bbb ccc ddd| eee\n// supercalifragilistic x", java());
    fillParagraph(v, 10);
    expect(show(v)).toBe("// aaa bbb\n// ccc ddd|\n// eee\n// supercalifragilistic\n// x");
  });

  it("stops at a blank comment line and at code", () => {
    const v = make("int a; // trailing\n// a\n// b|\n//\n// c\nint b;", java());
    fillParagraph(v, 80);
    expect(show(v)).toBe("int a; // trailing\n// a b|\n//\n// c\nint b;");
  });

  it("re-wraps the ` * ` lines of a documentation comment, up to a tag", () => {
    const v = make("/**\n * Returns the\n * sum| of a\n * and b.\n *\n * @param a first\n */\nint f;", java());
    fillParagraph(v, 80);
    expect(show(v)).toBe("/**\n * Returns the sum| of a and b.\n *\n * @param a first\n */\nint f;");
  });

  it("keeps a tag's lines together and the next tag apart", () => {
    const v = make("/**\n * @param a the| first\n *   operand\n * @param b second\n */", java());
    fillParagraph(v, 80);
    expect(show(v)).toBe("/**\n * @param a the| first operand\n * @param b second\n */");
  });

  it("uses the language's line comment token", async () => {
    const python = (await loadSupport(languages.find((l) => l.name === "Python")!))!;
    const v = make("def f():\n    # one\n    # two|\n    return 1\n", python);
    fillParagraph(v, 80);
    expect(show(v)).toBe("def f():\n    # one two|\n    return 1\n");
  });

  it("does not mix comments with a different marker", () => {
    const v = make("/// doc a\n// b|\n// c", java());
    fillParagraph(v, 80);
    expect(show(v)).toBe("/// doc a\n// b| c");
  });

  it("keeps a marker with punctuation (`//!`) apart and the space after the marker as it is", async () => {
    const rust = (await loadSupport(languages.find((l) => l.name === "Rust")!))!;
    const v = make("//! crate\n//! doc|\n// plain\n//tight\n", rust);
    fillParagraph(v, 80);
    expect(show(v)).toBe("//! crate doc|\n// plain\n//tight\n");
    const tight = make("//a\n//b|", java());
    fillParagraph(tight, 80);
    expect(show(tight)).toBe("//a b|");
  });

  it.each([
    ["//привет| мир и труд", 13, "//привет| мир\n//и труд"],
    ["//参数 说明|\n//返回 值", 80, "//参数 说明| 返回 值"],
    ["//⚠️ slow| path here", 12, "//⚠️ slow|\n//path here"],
    ["//✅ done| and more", 11, "//✅ done|\n//and more"],
    ['//"quoted"| text here', 14, '//"quoted"|\n//text here'],
    ["//「参数」 说明|\n//返回 值", 80, "//「参数」 说明| 返回 值"],
    ["//(see| above)\n//and below", 80, "//(see| above) and below"],
    ["///привет| мир и труд", 14, "///привет| мир\n///и труд"],
    ['///"a" is| quoted', 10, '///"a" is|\n///quoted'],
  ])("does not take the start of the text for the marker: %s", (text, width, expected) => {
    const v = make(text, java());
    expect(fillParagraph(v, width)).toBe(true);
    expect(show(v)).toBe(expected);
  });

  it("keeps a documentation marker with other symbols (`#'`)", async () => {
    const r = (await loadSupport(languages.find((l) => l.name === "R")!))!;
    const v = make("#' Adds| two\n#' numbers\n# plain", r);
    fillParagraph(v, 80);
    expect(show(v)).toBe("#' Adds| two numbers\n# plain");
  });

  it.each(["//════", "//★★★ Section", "//----", "//{{{ Section", "//{", "//[=["])(
    "does not join the text with a line of symbols: %s",
    (line) => {
      const v = make(`${line}\n//a\n//b|\n${line}`, java());
      fillParagraph(v, 80);
      expect(show(v)).toBe(`${line}\n//a b|\n${line}`);
    },
  );

  it.each([
    ["Lua", "-- note|\n--[==[\nfree text\n]==]"],
    ["CMake", "# note|\n#[=[\nfree text\n]=]"],
    ["R", "#'@param| x the x\n#'@param y the y"],
  ])("leaves a block comment opener or a tag after the comment alone: %s", async (name, text) => {
    const v = make(text, (await loadSupport(languages.find((l) => l.name === name)!))!);
    fillParagraph(v, 80);
    expect(show(v)).toBe(text);
  });

  it.each(["//#region a b c", "//[START a b]", "//@ts-ignore a b", '//<editor-fold desc="a b">'])(
    "leaves a directive alone and does not join it with the text next to it: %s",
    (directive) => {
      const v = make(`|${directive}\n// a\n// b`, java());
      expect(fillParagraph(v, 10)).toBe(false);
      v.dispatch({ selection: EditorSelection.cursor(v.state.doc.length) });
      fillParagraph(v, 80);
      expect(show(v)).toBe(`${directive}\n// a b|`);
    },
  );

  it("leaves a shebang alone", async () => {
    const python = (await loadSupport(languages.find((l) => l.name === "Python")!))!;
    const v = make("#!/usr/bin/env| python\n# hello\n", python);
    expect(fillParagraph(v, 10)).toBe(false);
    const next = make("#!/usr/bin/env python\n# a\n# b|\n", python);
    fillParagraph(next, 80);
    expect(show(next)).toBe("#!/usr/bin/env python\n# a b|\n");
  });

  it("starts a paragraph at <p> and keeps <pre> apart in a documentation comment", () => {
    const v = make("/**\n * one\n * two|\n * <p>three\n * <pre>\n *   x();\n * </pre>\n */", java());
    fillParagraph(v, 80);
    expect(show(v)).toBe("/**\n * one two|\n * <p>three\n * <pre>\n *   x();\n * </pre>\n */");
  });

  const load = async (name: string) => (await loadSupport(languages.find((l) => l.name === name)!))!;

  it.each([
    ["/// Adds.\n///\n/// ```\n/// let a = 1;|\n/// let b = 2;\n/// ```\nfn f() {}"],
    ["/// ```\n/// let a = 1;\n///\n/// let b = 2;|\n/// let c = 3;\n/// ```\nfn f() {}"],
    ["///```|\n///let a = 1;\n///```\nfn f() {}"],
    ["/// ~~~~text\n/// ```\n/// a|\n/// b\n/// ~~~~\nfn f() {}"],
    ["/// ```\n/// struct A {/* b */}\n/// let a = 1;|\n/// let b = 2;\n/// ```\nfn f() {}"],
    ["/// Adds.\n///\n///     let a = 1;|\n///     let b = 2;\nfn f() {}"],
  ])("leaves code in Rust documentation alone: %j", async (text) => {
    const v = make(text, [await load("Rust"), documentLanguage.of("rust")]);
    expect(fillParagraph(v, 80)).toBe(false);
    expect(show(v)).toBe(text);
  });

  it.each([
    ["/**\n * <pre>\n * a();|\n *\n * b();\n * c();\n * </pre>\n */"],
    ["/**\n * Use <pre>{@code\n * a();\n * b();|\n * }</pre>\n */"],
    ["/**\n * @example\n * a();\n * b();|\n * @returns c\n */"],
    ["/**\n * <pre>\n * a();|\n * b();\n * </pre> */"],
    ["/** <pre>\n * a();|\n * b();\n * </pre>\n */"],
    ["/** @example\n * a();|\n * b();\n */"],
    ["/**\n * @example\n * ```ts\n * @Component()\n * class A {}\n * ```\n * a();\n * b();|\n */"],
  ])("leaves code in a documentation comment alone: %j", (text) => {
    const v = make(text, java());
    expect(fillParagraph(v, 80)).toBe(false);
    expect(show(v)).toBe(text);
  });

  it.each(["\t", "   ", " \t"])("leaves a block of a Go comment indented by %j alone", async (indent) => {
    const go = [await load("Go"), documentLanguage.of("go")];
    const text = `// Use it:\n//\n//${indent}a := 1|\n//${indent}b := 2\npackage a`;
    const v = make(text, go);
    expect(fillParagraph(v, 80)).toBe(false);
    expect(show(v)).toBe(text);
  });

  it("leaves a table alone", () => {
    const text = "// a\n// b\n// | x | y |\n// |---|---|\n// | 1 | 2 |";
    const v = make(`|${text}`, java());
    fillParagraph(v, 80);
    expect(v.state.doc.toString()).toBe(text.replace("a\n// b", "a b"));
    v.dispatch({ selection: EditorSelection.cursor(v.state.doc.length) });
    expect(fillParagraph(v, 80)).toBe(false);
  });

  it("fills the text next to code without joining them", () => {
    const v = make("/**\n * a\n * b|\n * ```\n * c\n * ```\n * d\n * e\n */", java());
    fillParagraph(v, 80);
    expect(show(v)).toBe("/**\n * a b|\n * ```\n * c\n * ```\n * d\n * e\n */");
    v.dispatch({ selection: EditorSelection.cursor(v.state.doc.toString().indexOf("d")) });
    fillParagraph(v, 80);
    expect(v.state.doc.toString()).toBe("/**\n * a b\n * ```\n * c\n * ```\n * d e\n */");
  });

  it.each(["// ```", "// ~~~~", "// see <pre>", "// ```x``` y"])("does not take %s without an end for code", (line) => {
    const v = make(`${line}\n//\n// a\n// b|`, java());
    fillParagraph(v, 80);
    expect(show(v)).toBe(`${line}\n//\n// a b|`);
  });

  it("does not take a <pre> named in the text for code", () => {
    for (const mention of ["{@code <pre>}", "`<pre>`", "<pre>"]) {
      const v = make(`/**\n * Formats ${mention} blocks|\n * in text.\n *\n * <pre>\n * x\n * </pre>\n */`, java());
      fillParagraph(v, 80);
      expect(show(v)).toContain(` * Formats ${mention} blocks| in text.\n *\n * <pre>\n * x\n`);
    }
  });

  it("does not look for a fence outside the comment", () => {
    const v = make("// ```\nint a;\n// b\n// c|\nint d;\n// ```", java());
    fillParagraph(v, 80);
    expect(show(v)).toBe("// ```\nint a;\n// b c|\nint d;\n// ```");
  });

  it("keeps list items apart and lines up the text of an item", () => {
    const v = make("// Steps:\n// - one two\n//   three| four\n// - five\n// 1. six", java());
    fillParagraph(v, 13);
    expect(show(v)).toBe("// Steps:\n// - one two\n//   three|\n//   four\n// - five\n// 1. six");
    fillParagraph(v, 80);
    expect(show(v)).toBe("// Steps:\n// - one two three| four\n// - five\n// 1. six");
  });

  it("keeps a list marker next to its text and the space after it", () => {
    const v = make("// - https://example.com/long|", java());
    expect(fillParagraph(v, 12)).toBe(true);
    expect(show(v)).toBe("// - https://example.com/long|");
    const wide = make("// -   one two three four|", java());
    fillParagraph(wide, 15);
    expect(show(wide)).toBe("// -   one two\n//     three\n//     four|");
    fillParagraph(wide, 80);
    expect(show(wide)).toBe("// -   one two three four|");
    const caret = make("// 1|. one\n//    two", java());
    fillParagraph(caret, 80);
    expect(show(caret)).toBe("// 1|. one two");
  });

  it("takes a number after text for a list item only if it continues a list", () => {
    const v = make("// It came in|\n// 2024. It replaced\n// the old one.", java());
    fillParagraph(v, 80);
    expect(show(v)).toBe("// It came in| 2024. It replaced the old one.");
    const list = make("// 1. one\n// 2. two|\n//    three\n// 3. four", java());
    fillParagraph(list, 80);
    expect(show(list)).toBe("// 1. one\n// 2. two| three\n// 3. four");
    const aligned = "//  8. eight\n//  9. nine|\n// 10. ten";
    const right = make(aligned, java());
    fillParagraph(right, 80);
    expect(show(right)).toBe(aligned);
  });

  it("fills a line that starts with a pipe but is not a table row", () => {
    const v = make("|// a string\n// | number\n// || null", java());
    fillParagraph(v, 80);
    expect(v.state.doc.toString()).toBe("// a string | number || null");
  });

  it.each([
    ["// - ```js\n//   a();\n//   b();\n//   ```\n// c|\n// d\n// ```ts\n// e();\n// ```", "// c\n// d", "// c d"],
    ["/**\n * @returns ```json\n * {}\n * ```\n * c|\n * d\n * ```\n * e\n * ```\n */", " * c\n * d", " * c d"],
  ])("sees a fence that opens after a list marker or a tag: %j", (text, from, to) => {
    const v = make(text, java());
    fillParagraph(v, 80);
    expect(v.state.doc.toString()).toBe(text.replace("|", "").replace(from, to));
    v.dispatch({ selection: EditorSelection.cursor(v.state.doc.line(3).to) });
    expect(fillParagraph(v, 80)).toBe(false);
  });

  it("tells the text of a list from code by its indentation in Rust", async () => {
    const rust = [await load("Rust"), documentLanguage.of("rust")];
    const nested = make("/// - Foo\n///\n///     - one|\n///       two\nfn f() {}", rust);
    fillParagraph(nested, 80);
    expect(show(nested)).toBe("/// - Foo\n///\n///     - one| two\nfn f() {}");
    for (const text of [
      "/// - Foo\n///\n///       a();|\n///       b();\nfn f() {}",
      "/// It came in\n/// 2024. It replaced\n///\n///     a();|\n///     b();\nfn f() {}",
      "/// - Foo\n///\n/// Text.\n///\n///     a();|\n///     b();\nfn f() {}",
    ]) {
      const v = make(text, rust);
      expect(fillParagraph(v, 80)).toBe(false);
      expect(show(v)).toBe(text);
    }
  });

  it("tells a list from code by its first line in Go", async () => {
    const go = [await load("Go"), documentLanguage.of("go")];
    const list = make("// Text:\n//\t- one|\n//\t  two\npackage a", go);
    fillParagraph(list, 80);
    expect(show(list)).toBe("// Text:\n//\t- one| two\npackage a");
    const item = make("// - one|\n//   two\npackage a", go);
    fillParagraph(item, 80);
    expect(show(item)).toBe("// - one| two\npackage a");
    const yaml = "// Text:\n//\ta:\n//\t- one|\n//\t- two\npackage a";
    const code = make(yaml, go);
    expect(fillParagraph(code, 80)).toBe(false);
    expect(show(code)).toBe(yaml);
  });

  it("does not make a list item of a dash or a number in the text", () => {
    const v = make("// aaa bbb - ccc| 10. ddd", java());
    fillParagraph(v, 11);
    expect(show(v)).toBe("// aaa\n// bbb -\n// ccc| 10.\n// ddd");
    fillParagraph(v, 80);
    expect(show(v)).toBe("// aaa bbb - ccc| 10. ddd");
  });

  it("keeps the other carets", () => {
    const v = make("// a\n// b|\nint x;", [java(), EditorState.allowMultipleSelections.of(true)]);
    v.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(16), EditorSelection.cursor(9)], 1),
    });
    fillParagraph(v, 80);
    expect(v.state.doc.toString()).toBe("// a b\nint x;");
    expect(v.state.selection.ranges.map((r) => r.head)).toEqual([6, 13]);
    expect(v.state.selection.main.head).toBe(6);
  });

  it("treats `@` as text in a plain text file", () => {
    const v = make("hello\n@world|\nfoo");
    fillParagraph(v, 80);
    expect(show(v)).toBe("hello @world| foo");
  });

  it("re-wraps a plain text paragraph between blank lines", () => {
    const v = make("Title\n\nalpha beta\ngamma| delta\nepsilon\n\nnext");
    fillParagraph(v, 12);
    expect(show(v)).toBe("Title\n\nalpha beta\ngamma| delta\nepsilon\n\nnext");
    fillParagraph(v, 80);
    expect(show(v)).toBe("Title\n\nalpha beta gamma| delta epsilon\n\nnext");
  });

  it.each([
    ["// size| is 10\u00a0km now", 13, "// size| is\n// 10\u00a0km now"],
    ["// size| is\n// 10\u00a0km now", 80, "// size| is 10\u00a0km now"],
    ["// oui\u202f!| non\u00a0: a", 9, "// oui\u202f!|\n// non\u00a0:\n// a"],
    ["// 1\u2007000|  2\t3", 80, "// 1\u2007000| 2 3"],
    // Next to an ordinary space or at the end of a line it holds nothing together.
    ["// a| \u00a0 b\u00a0\n// c", 80, "// a| b c"],
  ])("keeps a no-break space and the words it joins: %j", (text, width, expected) => {
    const v = make(text, java());
    expect(fillParagraph(v, width)).toBe(true);
    expect(show(v)).toBe(expected);
  });

  it("keeps a no-break space in a plain text file", () => {
    const v = make("Prix\u00a0: 10\u00a0000\u00a0€|\nenviron");
    fillParagraph(v, 80);
    expect(show(v)).toBe("Prix\u00a0: 10\u00a0000\u00a0€| environ");
  });

  /** The mode `name`; Go code also has its id, as in the editor. */
  async function mode(name: string): Promise<Extension> {
    const support = (await loadSupport(languages.find((l) => l.name === name)!))!;
    return [support, documentLanguage.of(name.toLowerCase())];
  }

  it.each([
    ["Go", "//go:generate stringer -type=Pill"],
    ["Go", "//go:build linux && amd64"],
    ["Go", "// +build linux"],
    ["Go", "// +kubebuilder:validation:Minimum=1"],
    ["Go", "//export Sum"],
    ["Go", "//nolint:errcheck"],
    ["Go", "//lint:ignore SA1019 still needed"],
    ["Go", "// #include <stdio.h>"],
    ["Go", "// #cgo LDFLAGS: -lm"],
    ["Go", "// Code generated by stringer. DO NOT EDIT."],
    ["Python", "# type: ignore"],
    ["Python", "# type: (int, str) -> bool"],
    ["Python", "# fmt: off"],
    ["Python", "# noqa: E501"],
    ["Python", "# pylint: disable=invalid-name"],
    ["Python", "# ruff: noqa"],
    ["Python", "# pragma: no cover"],
    ["Python", "# -*- coding: utf-8 -*-"],
    ["Python", "# coding=utf-8"],
    ["Python", "# %% Load the data"],
    ["Python", "# vim: set ts=4 sw=4:"],
    ["Ruby", "# frozen_string_literal: true"],
    ["Ruby", "# rubocop:disable Metrics/MethodLength"],
    ["Ruby", "# typed: strict"],
    ["Shell", "# shellcheck disable=SC2086"],
    ["Shell", "#SBATCH --time=10:00"],
    ["YAML", "# yaml-language-server: $schema=https://example.com/s.json"],
    ["YAML", "# yamllint disable rule:line-length"],
    ["TypeScript", "// eslint-disable-next-line no-console -- the CLI prints here"],
    ["TypeScript", "// prettier-ignore"],
    ["TypeScript", "// biome-ignore lint/style/noVar: legacy"],
    ["TypeScript", "// @ts-expect-error no types"],
    ["TypeScript", "// istanbul ignore next"],
    ["TypeScript", "//region Helpers"],
    ["TypeScript", "// endregion"],
    ["Java", "// @formatter:off"],
    ["Java", "// CHECKSTYLE:OFF"],
    ["Java", "// noinspection unchecked"],
    ["Java", "// language=SQL"],
    ["Java", "// SPDX-License-Identifier: MIT"],
    ["C++", "// clang-format off"],
    ["C++", "// NOLINTNEXTLINE(google-explicit-constructor)"],
    ["Swift", "// swift-tools-version:5.9"],
    ["Swift", "// swiftlint:disable force_cast"],
    ["Dart", "// ignore: unused_import"],
    ["PHP", "// phpcs:ignore Generic.Files.LineLength"],
    ["SQL", "-- +goose Up"],
    ["SQL", "-- name: GetUser :one"],
    ["SQL", "--changeset ann:1"],
  ])("keeps a comment that a tool reads on its line in %s: %s", async (name, directive) => {
    const extensions = await mode(name);
    const token = /^(?:\/\/|--|#)/.exec(directive)![0];
    const open = name === "PHP" ? "<?php\n" : "";
    const filled = (caret: string) => {
      const v = make(`${open}${caret}\n`, extensions);
      const done = fillParagraph(v, 80);
      return done ? show(v).slice(open.length) : false;
    };
    expect(filled(`${token} a|\n${token} b\n${directive}\n${token} c\n${token} d`)).toBe(
      `${token} a| b\n${directive}\n${token} c\n${token} d\n`,
    );
    expect(filled(`${token} a\n${token} b\n${directive}\n${token} c|\n${token} d`)).toBe(
      `${token} a\n${token} b\n${directive}\n${token} c| d\n`,
    );
    // At the caret it isn't joined with the text around it either.
    expect(filled(`${token} a\n${directive}|\n${token} c`)).toBe(false);
  });

  it("keeps a license tag of a block comment on its line", () => {
    const v = make("/*\n * SPDX-License-Identifier: MIT\n * Copyright| the\n * authors\n */", java());
    fillParagraph(v, 80);
    expect(show(v)).toBe("/*\n * SPDX-License-Identifier: MIT\n * Copyright| the authors\n */");
  });

  it.each([
    ["Go", "// see:also this", "//"],
    ["Go", "// export the sum", "//"],
    ["Go", "// #1234 has the details", "//"],
    ["Go", "// Code generated by hand", "//"],
    ["Java", "//go:build linux", "//"],
    ["Java", "// region of memory", "//"],
    ["Java", "// language of the user", "//"],
    ["Java", "// ignore the rest", "//"],
    ["Java", "// nolinter", "//"],
    ["Java", "// typed: by hand", "//"],
    ["Python", "# type: the kind of node", "#"],
    ["Python", "# encoding: how text is stored", "#"],
    ["Python", "# pragma of the compiler", "#"],
    ["Python", "# name: the user", "#"],
    ["Python", "# mypy: complains here", "#"],
    ["Python", "# ex: width=80 gives", "#"],
    ["Python", "#changeset of the", "#"],
    ["Go", "// fmt: the format string", "//"],
    ["Go", "// #general for", "//"],
    ["Java", "// ignore: the caller retries", "//"],
    ["Java", "// standard: only one per user", "//"],
    ["Java", "//rollback the transaction", "//"],
  ])("re-wraps ordinary text that only looks like one in %s: %s", async (name, text, token) => {
    const v = make(`${token} a|\n${text}\n`, await mode(name));
    expect(fillParagraph(v, 80)).toBe(true);
    expect(show(v)).toBe(`${token} a| ${text.slice(token.length).trim()}\n`);
  });

  it.each([
    ["Go", "// We silence it with nolint:errcheck| here", 27, "// We silence it\n// with nolint:errcheck|\n// here"],
    [
      "Go",
      "// The header to look for in this file is Code generated by x. DO NOT EDIT.|",
      44,
      "// The header to look for in this file\n// is Code generated by x. DO NOT EDIT.|",
    ],
    [
      "Python",
      "# Older code of this module says type: (int, str, int) -> bool|",
      36,
      "# Older code of this module\n# says type: (int, str, int) -> bool|",
    ],
    ["Python", "# Silence it with a noqa: E501| here", 22, "# Silence it with\n# a noqa: E501| here"],
    ["C++", "// Do wrap it in clang-format off| here", 20, "// Do wrap it\n// in clang-format\n// off| here"],
  ])("doesn't start a line with a directive that text mentions in %s", async (name, text, width, expected) => {
    const v = make(text, await mode(name));
    fillParagraph(v, width);
    expect(show(v)).toBe(expected);
    fillParagraph(v, 80);
    expect(show(v)).toBe(text);
  });

  it("does nothing in code, in a string or on a blank line", () => {
    for (const text of ["int| a = 1;\nint b = 2;", 'String s = "// not| a comment";\nint b;', "// a\n|\n// b"]) {
      const v = make(text, java());
      expect(fillParagraph(v, 80)).toBe(false);
      expect(show(v)).toBe(text);
    }
  });

  it("does nothing in a read-only editor", () => {
    const v = make("// a\n// b|", [java(), EditorState.readOnly.of(true)]);
    expect(fillParagraph(v, 80)).toBe(false);
    expect(show(v)).toBe("// a\n// b|");
  });
});
