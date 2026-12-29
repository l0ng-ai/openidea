/**
 * PyCharm's "Sphinx task" configuration: `python -m sphinx -b <builder> <input> <output>`, the
 * module form of `sphinx-build`, with the project interpreter's installed Sphinx.
 */
import type { RunConfigTypeContribution } from "@/workbench/contributions";
import { formatArgs, parseArgs } from "./configs";
import { isWindows } from "./jvmTypes";
import { systemPython } from "./pythonTypes";
import { interpreterFields, moduleArgs } from "./pythonWebTypes";

const args = (text: string | undefined) => parseArgs(text ?? "", isWindows());

/** Sphinx options that take a value (`-d doctrees`), so their value isn't read as the input directory. */
const VALUE_OPTIONS = new Set(["-d", "-D", "-t", "-A", "-w", "-j", "-c"]);

type SphinxArgs = { builder: string; input: string; output: string; options: string };

/** The builder, the two directories and the remaining options of a `sphinx` argument list; null without both. */
function sphinxArgs(rest: readonly string[]): SphinxArgs | null {
  let builder = "";
  let input = "";
  let output = "";
  const options: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "-b" || a === "--builder") {
      if (rest[i + 1] === undefined) return null;
      builder = rest[++i]!;
    } else if (a.startsWith("--builder=")) {
      builder = a.slice("--builder=".length);
    } else if (VALUE_OPTIONS.has(a) && rest[i + 1] !== undefined) {
      options.push(a, rest[++i]!);
    } else if (!a.startsWith("-") && !input) {
      input = a;
    } else if (!a.startsWith("-") && !output) {
      output = a;
    } else {
      options.push(a);
    }
  }
  if (!input || !output) return null;
  return { builder: builder || "html", input, output, options: formatArgs(options) };
}

export const sphinxType: RunConfigTypeContribution = {
  id: "sphinx",
  label: "Sphinx task",
  icon: "file-rst",
  description: "Build documentation with Sphinx",
  get defaults() {
    return { command: systemPython(), input: "docs", output: "docs/_build", builder: "html" };
  },
  debugAdapter: "debugpy",
  fields: [
    ...interpreterFields,
    {
      key: "input",
      label: "Input directory",
      mono: true,
      placeholder: "docs",
      hint: "Directory with conf.py (default: docs)",
    },
    {
      key: "output",
      label: "Output directory",
      mono: true,
      placeholder: "docs/_build",
      hint: "Where the HTML is written (default: docs/_build)",
    },
    {
      key: "builder",
      label: "Builder",
      mono: true,
      placeholder: "html",
      hint: "Sphinx builder, e.g. html, dirhtml, latexpdf, doctest (default: html)",
    },
    {
      key: "options",
      label: "Additional options",
      mono: true,
      placeholder: "e.g. -W --keep-going -n",
      hint: "Passed to sphinx-build after the directories",
    },
  ],
  commandLine(p) {
    return {
      command: p.command?.trim() || systemPython(),
      args: [
        ...args(p.runnerArgs),
        "-m",
        "sphinx",
        "-b",
        p.builder?.trim() || "html",
        p.input?.trim() || "docs",
        p.output?.trim() || "docs/_build",
        ...args(p.options),
      ],
    };
  },
  paramsFrom(c) {
    if (c.kind !== "sphinx") return null;
    const found = moduleArgs(c, "sphinx");
    const parsed = found && sphinxArgs(found.rest);
    if (!found || !parsed) return null;
    return {
      command: c.command,
      runnerArgs: found.runnerArgs,
      builder: parsed.builder,
      input: parsed.input,
      output: parsed.output,
      options: parsed.options,
    };
  },
};
