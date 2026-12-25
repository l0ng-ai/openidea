import { expect, it } from "vitest";
import { parseMakefile, referenceAt } from "./parse";

const names = (list: { name: string }[]) => list.map((n) => n.name);
const refs = (text: string, kind: string) => names(parseMakefile(text).references.filter((r) => r.kind === kind));

/** Every range covers the text it stands for. */
function check(text: string) {
  const file = parseMakefile(text);
  for (const n of [...file.targets, ...file.variables, ...file.references])
    expect(text.slice(n.from, n.to).replace(/^(?:\.\/)+/, "")).toBe(n.name);
  return file;
}

it("reads the targets of rules", () => {
  const text = [
    ".PHONY: all",
    ".SUFFIXES: .c .o",
    "all: build-all",
    "clean lint: ; echo a: b",
    "test:: x",
    "a.h b.c &: gen",
    "./out/app: main.o",
    "  indented : y",
    "%.o: %.c",
    "$(OBJ): z",
    "构建: all # not: this",
    "# commented: out",
    "\techo recipe: line",
    ".env: .env.example",
    "last:",
  ].join("\n");
  expect(names(check(text).targets)).toEqual([
    "all",
    "clean",
    "lint",
    "test",
    "a.h",
    "b.c",
    "out/app",
    "indented",
    "构建",
    ".env",
    "last",
  ]);
});

it("reads every form of assignment, also for one target", () => {
  const text = [
    "A = a:b",
    "B := 1",
    "C ::= 1",
    "D :::= 1",
    "E ?= 1",
    "F+=1",
    "G != date",
    "export H := 1",
    "override private I = 1",
    "debug: CFLAGS += -g",
    "debug: export J := x: y",
    "define K =",
    "hidden: L = 1",
    "define NESTED",
    "endef",
    "endef",
    "$(M) = 1",
    "ifeq ($(A),x=y)",
    "endif",
    "N = one \\",
    "  O = two",
  ].join("\n");
  const file = check(text);
  expect(names(file.variables)).toEqual(["A", "B", "C", "D", "E", "F", "G", "H", "I", "CFLAGS", "J", "K", "N"]);
  expect(names(file.targets)).toEqual(["debug", "debug"]);
});

it("takes a tab for a recipe only after a rule", () => {
  const text = [
    "ifdef DEBUG",
    "\tLD = a # $(NOT)",
    "\tinclude a.mk",
    "\tall: b",
    "\t\tX = 1",
    "endif",
    "\tY = 1",
    "Z = 1",
    "\tW = $(LD)",
    "c: CFLAGS = 1",
    "\tV = 1",
    "d:",
    "vpath %.c a:b",
    "\tU = 1",
    "e:",
    "export",
    "\tT = 1",
  ].join("\n");
  const file = check(text);
  expect(names(file.variables)).toEqual(["LD", "Z", "W", "CFLAGS", "V", "U", "T"]);
  expect(names(file.targets)).toEqual(["all", "c", "d", "e"]);
  expect(names(file.references)).toEqual(["DEBUG", "a.mk", "b", "LD"]);
});

it("takes the character .RECIPEPREFIX names for a recipe", () => {
  const text = [
    "a: dep",
    "\techo tab: x",
    ".RECIPEPREFIX = >",
    "b:",
    "> echo $(IN_B): y # $(NOT_A_COMMENT)",
    "> X = 1",
    "c: z",
    ".RECIPEPREFIX :=",
    "d:",
    "\techo tab: x",
    "> e: f",
  ].join("\n");
  const file = check(text);
  expect(names(file.targets)).toEqual(["a", "b", "c", "d", ">", "e"]);
  expect(names(file.variables)).toEqual([".RECIPEPREFIX", ".RECIPEPREFIX"]);
  expect(refs(text, "variable")).toEqual(["IN_B", "NOT_A_COMMENT"]);
  expect(refs(text, "target")).toEqual(["dep", "z", "f"]);
  // The other branch of the condition keeps its tabs.
  const branches = "ifdef GT\n.RECIPEPREFIX = >\nb:\n> echo gt: x\nelse\nb:\n\techo tab: x\nendif\nc:";
  expect(names(check(branches).targets)).toEqual(["b", "b", "c"]);
  // Only for the whole file, and not from the body of a macro.
  for (const line of ["a: .RECIPEPREFIX = >", "define M\n.RECIPEPREFIX = >\nendef"])
    expect(names(check(line + "\nb:\n\techo x: y").targets)).not.toContain("echo");
});

it("reads prerequisites up to the recipe or comment", () => {
  expect(refs("all: a ./b | dir/c ; echo d # e", "target")).toEqual(["a", "b", "dir/c"]);
  expect(refs("all: a \\\n\tb # c", "target")).toEqual(["a", "b"]);
  expect(refs("x.o y.o: %.o: %.c common.h", "target")).toEqual(["common.h"]);
  expect(refs("all: $(addprefix o/, a b) *.c $(X)/y c", "target")).toEqual(["c"]);
  expect(refs(".PHONY: a b", "target")).toEqual(["a", "b"]);
  expect(parseMakefile("all: a;X=1 cmd\nb:;Y=1 cmd")).toMatchObject({ variables: [], references: [{ name: "a" }] });
  expect(refs("all: X = a b\nc:\n\ta: b\nifneq (a:b,c)\nvpath %.c a:b", "target")).toEqual([]);
});

it("reads the variables an expansion names, not the functions", () => {
  const all = "X = $(A) ${B} $(C:.c=.o) $(call D,$(E)) $(origin F) $(value G) $H";
  expect(refs(all, "variable")).toEqual([..."ABCDEFGH"]);
  expect(refs("X = $(wildcard $(A)/*.c) $(B_$(C)) $(shell echo)", "variable")).toEqual(["A", "C"]);
  expect(refs("t:\n\techo $$(A) $$B $$$(C) # $(D)", "variable")).toEqual(["C", "D"]);
  expect(refs("X = 1 # $(A)\n# $(B)", "variable")).toEqual([]);
  expect(refs("define X\n\t$(A)\n$(B)\nendef", "variable")).toEqual(["A", "B"]);
});

it("reads the variables a directive names", () => {
  const text = "ifdef A\nelse ifndef B\nendif\nexport C D\nunexport E\nundefine F\nexport";
  expect(refs(text, "variable")).toEqual([..."ABCDEF"]);
});

it("reads includes", () => {
  const text = "include a.mk mk/b.mk\n-include $(D)/c.mk *.mk\nsinclude d.mk";
  expect(refs(text, "include")).toEqual(["a.mk", "mk/b.mk", "d.mk"]);
});

it.each(["", "$", "a: $", "a: $(", "a: $(B", "X = ${", ":", "a:", "\\", "a: \\\n", "define", "include "])(
  "reads %j, still being typed",
  (text) => {
    check(text);
    expect(refs(`${text}\n\nc: d`, "target")).toEqual(text === "define" ? [] : ["d"]);
  },
);

it("finds the reference at a position, its end included", () => {
  const file = parseMakefile("all: ab $(CC)");
  const found = [4, 5, 7, 8, 10, 12, 13].map((pos) => referenceAt(file, pos)?.name);
  expect(found).toEqual([undefined, "ab", "ab", undefined, "CC", "CC", undefined]);
});
