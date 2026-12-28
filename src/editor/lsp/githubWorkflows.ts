/**
 * `uses:` in GitHub workflows and action files as references for Go to Declaration and ⌘-click,
 * where the YAML language server has no definition: `./path` opens the action's `action.yml` or the
 * reusable workflow in the repository, `owner/repo/path@ref` the page of that version on GitHub.
 */
import type { Text } from "@codemirror/state";
import { join } from "@/platform/gradleCatalogs";
import { call, commands, isTauri } from "@/platform/ipc";
import { onOtherShare } from "@/platform/paths";
import type { Reference } from "./links";

const WORKFLOW = /^(.*)\/\.github\/workflows\/[^/]+\.ya?ml$/;
const ACTION = /\/action\.ya?ml$/;
const USES = /^(\s*(?:-\s+)*(["']?)uses\2\s*:\s+(["']?))([^\s"'#][^\s"']*)\3(?=\s+#|\s*$)/;
const REMOTE = /^([\w.-]+\/[\w.-]+)((?:\/[^/@]+)*)@([^@]+)$/;

export interface WorkflowUses {
  value: string;
  from: number;
  to: number;
}

/** The value of the `uses:` at `offset` that can be followed; null elsewhere and in other files. */
export function workflowUsesAt(text: Text, offset: number, path: string): WorkflowUses | null {
  if (!WORKFLOW.test(path) && !ACTION.test(path)) return null;
  const line = text.lineAt(offset);
  const [, before, , , value] = USES.exec(line.text) ?? [];
  if (!value || !(value.startsWith("./") || REMOTE.test(value))) return null;
  const from = line.from + before!.length;
  const to = from + value.length;
  return from <= offset && offset <= to ? { value, from, to } : null;
}

const entryKind = (path: string): Promise<"file" | "dir" | "symlink" | null> =>
  call(commands.fsEntryKind(path)).catch(() => null);

/** The repository `path` is in, which local `uses:` are relative to. */
async function repositoryRoot(path: string): Promise<string | null> {
  const workflow = WORKFLOW.exec(path);
  if (workflow) return workflow[1]!;
  for (let end = path.lastIndexOf("/"); end >= 0; end = path.lastIndexOf("/", end - 1)) {
    const dir = path.slice(0, end);
    if (onOtherShare(`${dir}/.git`, path)) break;
    // oxlint-disable-next-line no-await-in-loop -- the nearest repository wins
    if (await entryKind(`${dir}/.git`)) return dir;
    if (!end) break;
  }
  return null;
}

function githubUrl(value: string): string {
  const [, repo, path, ref] = REMOTE.exec(value)!;
  const encode = (part: string) => part.split("/").map(encodeURIComponent).join("/");
  const view = /\.ya?ml$/.test(path!) ? "blob" : "tree";
  return `https://github.com/${repo}/${view}/${encode(ref!)}${encode(path!)}`;
}

/** The file a local `uses:` (`./path`) in `path` stands for: null when there is none, undefined outside a repository. */
export async function localUsesFile(value: string, path: string): Promise<string | null | undefined> {
  if (!isTauri()) return undefined;
  const root = await repositoryRoot(path);
  if (root === null) return undefined;
  const target = join(root, value);
  const files = ["action.yml", "action.yaml", "Dockerfile"].map((name) => `${target}/${name}`);
  if (/\.ya?ml$/.test(target)) files.unshift(target);
  for (const file of onOtherShare(target, path) ? [] : files) {
    // oxlint-disable-next-line no-await-in-loop -- in the runner's order: the first one is the action
    if ((await entryKind(file)) === "file") return file;
  }
  return null;
}

export async function workflowUsesReference(text: Text, offset: number, path: string): Promise<Reference | null> {
  const uses = workflowUsesAt(text, offset, path);
  if (!uses) return null;
  const { value, from, to } = uses;
  if (!value.startsWith("./")) return { kind: "url", from, to, url: githubUrl(value) };
  const file = await localUsesFile(value, path);
  if (file === undefined) return null;
  return file === null ? { kind: "missing", from, to, value } : { kind: "file", from, to, path: file };
}
