/**
 * Run › Test History: the results of the project's last test runs, kept as exported XML in the
 * IDE's data folder (of the server in a remote window). A run opens like an imported report.
 */
import { fromBase64 } from "@/platform/base64";
import { formatDateTime, formatTimestamp } from "@/platform/dateFormat";
import { tx } from "@/platform/i18n";
import { call, commands, isErrorKind } from "@/platform/ipc";
import { basename, dirname, useProject } from "@/platform/project";
import { scratchesDir } from "@/platform/scratchesDir";
import { showContextMenu, type MenuItem } from "@/ui";
import { shortHash } from "./gradleRun";
import { importTests } from "./importedTests";

/** Runs kept per project, as in IDEA: each has a file of its own, and a new run replaces the oldest. */
const LIMIT = 10;
const FILE = /^\d\.xml$/;
/** Longer results (in characters) are kept without what the tests printed. */
const MAX_LENGTH = 20_000_000;
/** The start of a file that holds the run's name and counts. */
const HEAD_BYTES = 4096;

export interface PastRun {
  path: string;
  name: string;
  /** When the run ended, in ms. */
  endedAt: number;
  status: "passed" | "failed" | "ignored";
  passed: number;
  failed: number;
  skipped: number;
}

async function historyDir(root: string): Promise<string> {
  const data = dirname(await scratchesDir());
  return `${data}/test-history/${basename(root).replace(/[^\w.-]/g, "_")}-${shortHash(root)}`;
}

async function savedFiles(dir: string) {
  try {
    const files = (await call(commands.fsReadDir(dir))).filter((e) => FILE.test(e.name));
    return files.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
  } catch (e) {
    if (isErrorKind(e, "notFound")) return [];
    throw e;
  }
}

let saving: Promise<void> = Promise.resolve();

/** Keeps a run that has just ended, as exported XML, for the project at `root`. */
export function recordTestRun(root: string, xml: string): Promise<void> {
  const kept = xml.length > MAX_LENGTH ? xml.replace(/\n *<output [^<]*<\/output>/g, "") : xml;
  // One at a time: two runs that end together must not take the same file.
  saving = saving
    .then(async () => {
      const dir = await historyDir(root);
      const files = await savedFiles(dir);
      const names = Array.from({ length: LIMIT }, (_, i) => `${i}.xml`);
      const file = names.find((n) => !files.some((f) => f.name === n)) ?? files.at(-1)!.name;
      // Create Patch's writer: it replaces a file in one step and leaves Local History alone.
      await call(commands.vcsWritePatch(`${dir}/${file}`, kept, null));
    })
    .catch((e: unknown) => console.warn("saving the test history failed", e));
  return saving;
}

/** The run a file's start describes; null when it isn't one. */
function readHead(head: string): Omit<PastRun, "path" | "endedAt"> | null {
  const [start] = /^[^]*?(?=\n {2}<(?:suite|test)\b)/.exec(head) ?? [];
  if (!start) return null;
  const doc = new DOMParser().parseFromString(`${start}</testrun>`, "application/xml");
  const name = doc.documentElement.getAttribute("name");
  if (name === null || doc.querySelector("parsererror")) return null;
  const count = (of: string) => Number(doc.querySelector(`count[name="${of}"]`)?.getAttribute("value") ?? 0);
  const [passed, failed, skipped] = [count("passed"), count("failed"), count("ignored")];
  const broken = failed > 0 || doc.documentElement.getAttribute("status") === "failed";
  return { name, status: broken ? "failed" : passed ? "passed" : "ignored", passed, failed, skipped };
}

/** The kept runs of the project at `root`, latest first. */
export async function pastRuns(root: string): Promise<PastRun[]> {
  await saving;
  const files = await savedFiles(await historyDir(root));
  const runs = await Promise.all(
    files.map(async ({ path, mtimeMs }) => {
      const range = await call(commands.fsReadRange(path, 0, HEAD_BYTES)).catch(() => null);
      const head = range && readHead(new TextDecoder().decode(fromBase64(range.data)));
      return head && { path, endedAt: mtimeMs ?? 0, ...head };
    }),
  );
  return runs.filter((r) => r !== null);
}

async function openPastRun(root: string, run: PastRun) {
  // A run that ended while the list was open may have replaced this one.
  const [file] = (await savedFiles(await historyDir(root))).filter((f) => f.path === run.path);
  if (file?.mtimeMs !== run.endedAt) return showTestHistory();
  await importTests(run.path, `${run.name} (${formatDateTime(new Date(run.endedAt))})`);
}

function runItem(root: string, run: PastRun): MenuItem {
  // One count, so that the time isn't cut off.
  const count = run.failed
    ? tx`${run.failed} failing`
    : run.passed
      ? tx`${run.passed} passed`
      : tx`${run.skipped} ignored`;
  return {
    id: run.path,
    label: run.name,
    verbatim: true,
    icon: `test-${run.status}`,
    shortcut: `${count} · ${formatTimestamp(run.endedAt)}`,
    run: () => void openPastRun(root, run),
  };
}

/** Lists the kept runs; the chosen one opens in a tab of the Run tool window. */
export async function showTestHistory(): Promise<void> {
  const root = useProject.getState().project?.root;
  if (!root) return;
  const runs = await pastRuns(root);
  // The project was closed or switched meanwhile.
  if (useProject.getState().project?.root !== root) return;
  const items: MenuItem[] = runs.length
    ? runs.map((run) => runItem(root, run))
    : [{ label: "No finished test runs", disabled: true }];
  showContextMenu("center", items, { title: "Test History" });
}
