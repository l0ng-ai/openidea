import { tx } from "@/platform/i18n";

// Recognise a prefix only at shell command boundaries. Arguments containing expansions,
// redirects or unknown options stay visible as shell rather than acquiring a guessed purpose.
const path = /(?:[\w./~][\w./~+-]*|'[^'\r\n]+'|"[^"\\$`\r\n]+")/.source;
const boundary = String.raw`(?=[ \t]*(?:&&|;|\||\r?\n|$))`;
const list = new RegExp(String.raw`^ls(?:[ \t]+-[alh]+)*(?:[ \t]+(${path}))?${boundary}`);
const read = new RegExp(String.raw`^cat[ \t]+(?:--[ \t]+)?(${path})${boundary}`);
const address = String.raw`(?:\d+|\$|/[^/'\r\n;]+/)`;
const excerpt = new RegExp(String.raw`^sed[ \t]+-n[ \t]+'${address}(?:,${address})?p'[ \t]+(${path})${boundary}`);
const status = new RegExp(String.raw`^git[ \t]+status(?:[ \t]+(?:--short|-s))?${boundary}`);
const loopStart = /^for\s+(\w+)\s+in\s+([\w./*-]+)\{([\w.,-]+)\}([\w.-]*);\s*do\s+/;
const headings = /^echo\s+(?:"[= $\w]+"|[= $\w]+);\s*/;

type Action = { label: string; target?: string; length: number };

function loopAction(script: string): Action | undefined {
  const loop = loopStart.exec(script);
  if (!loop) return;
  const body = script.slice(loop[0].length).replace(headings, "");
  const first = /^(wc\s+-l|grep(?:\s+-E)?\s+'[^'\n]*')\s+"\$(\w+)"(?=[ \t]*(?:[;|]|\n))/.exec(body);
  if (!first || first[2] !== loop[1]) return;
  const names = loop[3]!.split(",");
  const target = loop[2]! + names[0] + loop[4] + (names.length > 1 ? ` +${names.length - 1}` : "");
  return {
    label: first[1]!.startsWith("wc") ? tx("Count lines in {paths}") : tx("Search {paths}"),
    target,
    length: script.length - body.length + first[0].length,
  };
}

function firstAction(script: string): Action | undefined {
  for (const [pattern, label] of [
    [list, "List {paths}"],
    [read, "Read {paths}"],
    [excerpt, "Read {paths}"],
  ] as const) {
    const match = pattern.exec(script);
    if (match)
      return { label: tx(label), target: match[1]?.replace(/^(['"])(.*)\1$/, "$2") ?? ".", length: match[0].length };
  }
  const git = status.exec(script);
  return git ? { label: tx("Check Git status"), length: git[0].length } : loopAction(script);
}

/** Show two concrete actions. A trailing ellipsis always means the script does additional work. */
export function shellSummary(script: string): string | undefined {
  if (!/[;&|\n]/.test(script)) return;
  const groups: { label: string; targets: string[] }[] = [];
  let rest = script;
  while (rest) {
    const action = firstAction(rest);
    if (!action) {
      // Keep an unrecognised next command visible, including any writes after a read.
      if (!groups.length || !/^done(?:[;\s]|$)/.test(rest)) return;
      break;
    }
    let group = groups.at(-1);
    if (group?.label !== action.label) {
      if (groups.length === 2) break;
      group = { label: action.label, targets: [] };
      groups.push(group);
    }
    if (action.target) {
      if (group.targets.length === 2) break;
      group.targets.push(action.target === "." ? tx("current folder") : action.target);
    }
    rest = rest.slice(action.length).replace(/^[ \t]+/, "");
    if (!rest) break;
    const next = /^(?:;|&&|\r?\n)\s*/.exec(rest);
    if (!next) {
      if (!/^\|\s*(?:head|tail|grep)\b/.test(rest)) return;
      break;
    }
    rest = rest.slice(next[0].length);
  }
  if (!groups.length) return;
  const labels = groups.map(({ label, targets }) => label.replace("{paths}", () => targets.join(", ")));
  if (rest) labels.push("…");
  return labels.join(" · ");
}
