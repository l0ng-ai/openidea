import { parse, type Command, type For, type Statement } from "unbash";
import { tx } from "@/platform/i18n";

type Node = Statement["command"];
type Action = { label: string; target?: string };

const path = /(?:[\w./~][\w./~+-]*|'[^'\r\n]+'|"[^"\\$`\r\n]+")/.source;
const list = new RegExp(String.raw`^ls(?:[ \t]+-[alh]+)*(?:[ \t]+(${path}))?$`);
const read = new RegExp(String.raw`^cat[ \t]+(?:--[ \t]+)?(${path})$`);
const address = String.raw`(?:\d+|\$|/[^/'\r\n;]+/)`;
const excerpt = new RegExp(String.raw`^sed[ \t]+-n[ \t]+'${address}(?:,${address})?p'[ \t]+(${path})$`);
const status = /^git\s+status(?:\s+(?:--short|-s))?$/;

function fileCommand(command: Command, script: string): Action | undefined {
  const text = script.slice(command.pos, command.end);
  if (status.test(text)) return { label: tx("Check Git status") };
  for (const [pattern, label] of [
    [list, "List {paths}"],
    [read, "Read {paths}"],
    [excerpt, "Read {paths}"],
  ] as const) {
    const match = pattern.exec(text);
    if (match) return { label: tx(label), target: match[1]?.replace(/^(['"])(.*)\1$/, "$2") ?? tx("current folder") };
  }
}

function loopTargets(loop: For): string | undefined {
  const paths: string[] = [];
  for (const word of loop.wordlist ?? []) {
    const brace = /^([\w./-]*)\{([\w.-]+(?:,[\w.-]+)+)\}([\w./-]*)$/.exec(word.text);
    if (brace) paths.push(...brace[2]!.split(",").map((name) => brace[1]! + name + brace[3]!));
    else if (
      word.parts?.some((part) => !["Literal", "SingleQuoted", "Glob"].includes(part.type)) &&
      !/^"[^"$`\\]*"$/.test(word.text)
    )
      return;
    else paths.push(word.value);
  }
  if (paths.length) return paths[0] + (paths.length > 1 ? ` +${paths.length - 1}` : "");
}

// Only discard display-only headers. A printf assignment, redirection, or substitution
// changes what the loop does and belongs in the ordinary shell preview.
function printsHeading(node: Node): boolean {
  return (
    node.type === "Command" &&
    ["echo", "printf"].includes(node.name?.text ?? "") &&
    !node.prefix.length &&
    !node.redirects.length &&
    node.args.every(
      (arg) =>
        arg.type === "Word" && !arg.value.startsWith("-") && !/[()`<>]/.test(arg.text) && !arg.text.includes("${"),
    )
  );
}

function pipelineInput(node: Node, script: string): Command | undefined {
  if (node.type === "Command") return node;
  if (
    node.type !== "Pipeline" ||
    node.prefixes.length ||
    node.commands.some(
      (part, i) => i > 0 && !/^(?:head|tail)(?:\s+(?:-\d+|-n\s+\d+))?$/.test(script.slice(part.pos, part.end)),
    )
  )
    return;
  const first = node.commands[0];
  return first?.type === "Command" ? first : undefined;
}

function loopAction(loop: For, script: string): Action | undefined {
  const target = loopTargets(loop);
  if (!target || loop.body.commands.some((step) => step.background)) return;
  const work = loop.body.commands.map((step) => step.command).filter((node) => !printsHeading(node));
  const command = work.length === 1 && pipelineInput(work[0]!, script);
  if (!command || command.prefix.length || command.redirects.length) return;
  const file = command.args.at(-1);
  const variable = "$" + loop.name.value;
  const braced = "${" + loop.name.value + "}";
  if (!file || ![variable, braced, `"${variable}"`, `"${braced}"`].includes(file.text)) return;
  const operation = script.slice(command.pos, file.pos).trim();
  if (operation === "cat") return { label: tx("Read {paths}"), target };
  if (operation === "wc -l") return { label: tx("Count lines in {paths}"), target };
  if (/^grep(?:\s+-E)?\s+'[^']*'$/.test(operation)) return { label: tx("Search {paths}"), target };
  const head = /^head(?:\s+-(?:n\s*)?(\d+))?$/.exec(operation);
  if (head) return { label: tx("Read first {count} lines of {paths}").replace("{count}", head[1] ?? "10"), target };
}

function actionFor(node: Node, script: string): Action | undefined {
  if (node.type === "For") return loopAction(node, script);
  const command = pipelineInput(node, script);
  return command ? fileCommand(command, script) : undefined;
}

// Unknown long steps still identify the programs involved, without inferring their purpose.
function programNames(node: Node): string[] {
  switch (node.type) {
    case "Command":
      return node.name && /^[\w./+-]+$/.test(node.name.text) ? [node.name.text] : [];
    case "Pipeline":
    case "AndOr":
      return node.commands.flatMap(programNames);
    case "For":
      return node.body.commands
        .filter((step) => !printsHeading(step.command))
        .flatMap((step) => programNames(step.command));
    default:
      return [];
  }
}

export function shellSummary(script: string): string | undefined {
  if (!/[;&|\n]/.test(script)) return;
  if (script.length > 16_384) return tx("Shell script");
  const ast = parse(script);
  const long = script.length > 80;
  if (ast.errors?.length) return long ? tx("Shell script") : undefined;
  const groups: { label: string; targets: string[] }[] = [];
  for (const step of ast.commands) {
    let action = !step.background && actionFor(step.command, script);
    if (!action) {
      if (!long) return;
      const names = [...new Set(programNames(step.command))];
      const preview = names.slice(0, 3).join(", ") + (names.length > 3 ? " …" : "");
      action = { label: preview ? tx("Run {name}").replace("{name}", () => preview) : tx("Shell script") };
    }
    let group = groups.at(-1);
    if (group?.label !== action.label) {
      group = { label: action.label, targets: [] };
      groups.push(group);
    }
    if (action.target) group.targets.push(action.target);
  }
  const labels = groups.slice(0, 3).map(({ label, targets }) => {
    const preview = targets.slice(0, 2).join(", ") + (targets.length > 2 ? ` +${targets.length - 2}` : "");
    return label.replace("{paths}", () => preview);
  });
  if (groups.length > 3) labels.push("…");
  return labels.join(" · ") || undefined;
}
