import { create } from "zustand";
import type { Diagnostic, Range } from "@/bindings";
import { setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { dotnet, jsonOutput } from "@/platform/dotnet";
import { dirname } from "@/platform/project";
import { useCentral } from "./central";
import { selectedProject } from "./store";

/** The Problems view source of everything the audit reports. */
export const AUDIT_SOURCE = "NuGet";

export interface Advisory {
  /** `Low`, `Moderate`, `High` or `Critical`, as `dotnet list package --vulnerable` prints it. */
  severity: string;
  url: string;
}
export interface Audit {
  /** Lowercase package id → advisories of the resolved version. */
  vulnerable: Record<string, { version: string; transitive: boolean; advisories: Advisory[] }>;
  deprecated: Record<string, { version: string; reasons: string[]; alternative?: string }>;
}
interface State {
  /** Per project path: the last audit. Dropped when the workspace changes. */
  results: Record<string, Audit>;
  busy: boolean;
  error: string;
}
const initial: State = { results: {}, busy: false, error: "" };
export const useAudit = create<State>(() => initial);
let controller: AbortController | undefined;
let generation = 0;
/** Files each project's audit put diagnostics on, so the next run (or a reset) clears them. */
const published = new Map<string, Set<string>>();

function clearDiagnostics(project?: string) {
  for (const [key, files] of published) {
    if (project !== undefined && key !== project) continue;
    for (const file of files) setFileDiagnostics(file, AUDIT_SOURCE, []);
    published.delete(key);
  }
}
export function resetAudit() {
  generation++;
  controller?.abort();
  clearDiagnostics();
  useAudit.setState(initial);
}
export function cancelAudit() {
  controller?.abort();
}

interface PackageJson {
  id: string;
  resolvedVersion?: string;
  requestedVersion?: string;
  vulnerabilities?: Array<{ severity?: string; advisoryurl?: string }>;
  deprecationReasons?: string[];
  alternativePackage?: { id: string; versionRange?: string };
}
interface ListJson {
  projects?: Array<{ frameworks?: Array<{ topLevelPackages?: PackageJson[]; transitivePackages?: PackageJson[] }> }>;
}
function packages(data: ListJson): Array<PackageJson & { transitive: boolean }> {
  return (data.projects ?? []).flatMap((p) =>
    (p.frameworks ?? []).flatMap((f) => [
      ...(f.topLevelPackages ?? []).map((x) => ({ ...x, transitive: false })),
      ...(f.transitivePackages ?? []).map((x) => ({ ...x, transitive: true })),
    ]),
  );
}
export function parseVulnerable(data: ListJson): Audit["vulnerable"] {
  const result: Audit["vulnerable"] = {};
  for (const p of packages(data)) {
    if (!p.vulnerabilities?.length) continue;
    const key = p.id.toLowerCase();
    const entry = (result[key] ??= {
      version: p.resolvedVersion ?? p.requestedVersion ?? "",
      transitive: p.transitive,
      advisories: [],
    });
    // A package direct in one target framework is direct for the project.
    entry.transitive &&= p.transitive;
    for (const v of p.vulnerabilities) {
      const advisory = { severity: v.severity ?? "Unknown", url: v.advisoryurl ?? "" };
      if (!entry.advisories.some((a) => a.url === advisory.url && a.severity === advisory.severity))
        entry.advisories.push(advisory);
    }
  }
  return result;
}
export function parseDeprecated(data: ListJson): Audit["deprecated"] {
  const result: Audit["deprecated"] = {};
  for (const p of packages(data))
    if (p.deprecationReasons?.length)
      result[p.id.toLowerCase()] = {
        version: p.resolvedVersion ?? p.requestedVersion ?? "",
        reasons: p.deprecationReasons,
        alternative: p.alternativePackage?.id,
      };
  return result;
}

/** The range of the `<tag … Include|Update="id"` element start in `text`, or null. */
export function findReference(text: string, id: string | null, tags: string[]): Range | null {
  const escaped = id === null ? '[^"]+' : id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<(?:${tags.join("|")})\\b[^>]*?\\b(?:Include|Update)\\s*=\\s*"${escaped}"`, "i");
  const m = re.exec(text);
  if (!m) return null;
  const before = text.slice(0, m.index);
  const line = before.split("\n").length - 1;
  const col = m.index - (before.lastIndexOf("\n") + 1);
  return { start: { line, col }, end: { line, col: col + m[0].length } };
}

const SEVERITY: Record<string, Diagnostic["severity"]> = {
  critical: "error",
  high: "error",
  moderate: "warning",
  low: "info",
};
const RANK = ["low", "moderate", "high", "critical"];

/**
 * Problems for an audit: one per vulnerable or deprecated package, at its `PackageReference` in the
 * project, or at its `PackageVersion` in `Directory.Packages.props` when versions are central.
 * A transitive package goes to its pin when it has one, else to the project's first reference.
 */
export function auditDiagnostics(
  audit: Audit,
  files: { project: string; text: string; central: Record<string, { file: string }>; texts: Record<string, string> },
): Map<string, Diagnostic[]> {
  const out = new Map<string, Diagnostic[]>();
  const add = (file: string, range: Range, d: Omit<Diagnostic, "range" | "source" | "code">, code: string) => {
    const list = out.get(file) ?? [];
    list.push({ ...d, range, source: AUDIT_SOURCE, code });
    out.set(file, list);
  };
  const firstReference = findReference(files.text, null, ["PackageReference"]) ?? {
    start: { line: 0, col: 0 },
    end: { line: 0, col: 0 },
  };
  const place = (key: string, id: string, transitive: boolean): [string, Range] => {
    const central = files.central[key];
    const props =
      central && files.texts[central.file] ? findReference(files.texts[central.file]!, id, ["PackageVersion"]) : null;
    if (central && props) return [central.file, props];
    if (!transitive) {
      const own = findReference(files.text, id, ["PackageReference"]);
      if (own) return [files.project, own];
    }
    return [files.project, firstReference];
  };
  for (const [key, v] of Object.entries(audit.vulnerable)) {
    const id = originalId(key, files);
    const top = [...v.advisories].sort(
      (a, b) => RANK.indexOf(b.severity.toLowerCase()) - RANK.indexOf(a.severity.toLowerCase()),
    )[0]!;
    const [file, range] = place(key, id, v.transitive);
    const version = v.version;
    const severity = top.severity;
    const url = top.url;
    const message = v.transitive
      ? tx`Transitive package ${id} ${version} has a known ${severity} severity vulnerability: ${url}`
      : tx`Package ${id} ${version} has a known ${severity} severity vulnerability: ${url}`;
    add(file, range, { severity: SEVERITY[severity.toLowerCase()] ?? "warning", message }, "NuGetAudit");
  }
  for (const [key, d] of Object.entries(audit.deprecated)) {
    const id = originalId(key, files);
    const [file, range] = place(key, id, false);
    const version = d.version;
    const reasons = d.reasons.join(", ");
    const alternative = d.alternative;
    const message = alternative
      ? tx`Package ${id} ${version} is deprecated (${reasons}); use ${alternative} instead`
      : tx`Package ${id} ${version} is deprecated (${reasons})`;
    add(file, range, { severity: "warning", message }, "NuGetDeprecated");
  }
  return out;
}
/** The id as written in the project: the audit keys are lowercase. */
function originalId(key: string, files: { text: string; texts: Record<string, string> }): string {
  for (const text of [files.text, ...Object.values(files.texts)]) {
    const m = new RegExp(`(?:Include|Update)\\s*=\\s*"(${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})"`, "i").exec(
      text,
    );
    if (m) return m[1]!;
  }
  return key;
}

async function readText(path: string): Promise<string> {
  return call(commands.fsReadText(path)).catch(() => "");
}

/** Vulnerable (direct and transitive) and deprecated packages of a project, then its Problems entries. Returns false when cancelled or failed. */
export async function runAudit(path?: string): Promise<boolean> {
  const project = path ?? selectedProject()?.path;
  if (!project) return false;
  controller?.abort();
  const current = ++generation;
  const abort = new AbortController();
  controller = abort;
  const { signal } = abort;
  useAudit.setState({ busy: true, error: "" });
  try {
    const cwd = dirname(project);
    const list = (flag: string, extra: string[] = []) =>
      dotnet(["list", project, "package", flag, ...extra, "--format", "json"], cwd, signal).then((o) =>
        jsonOutput<ListJson>(o),
      );
    const vulnerable = parseVulnerable(await list("--vulnerable", ["--include-transitive"]));
    const deprecated = parseDeprecated(await list("--deprecated"));
    const central = useCentral.getState();
    const versions = central.project === project ? (central.info?.versions ?? {}) : {};
    const centralFiles = [
      ...new Set(
        Object.values(versions)
          .map((v) => v.file)
          .filter(Boolean),
      ),
    ];
    const texts = Object.fromEntries(
      await Promise.all(centralFiles.map(async (file) => [file, await readText(file)] as const)),
    );
    const text = await readText(project);
    signal.throwIfAborted();
    if (current !== generation) return false;
    const audit = { vulnerable, deprecated };
    const diagnostics = auditDiagnostics(audit, { project, text, central: versions, texts });
    clearDiagnostics(project);
    for (const [file, items] of diagnostics) setFileDiagnostics(file, AUDIT_SOURCE, items);
    published.set(project, new Set(diagnostics.keys()));
    useAudit.setState({ results: { ...useAudit.getState().results, [project]: audit } });
    return true;
  } catch (e) {
    if (current === generation && !signal.aborted) useAudit.setState({ error: String(e) });
    return false;
  } finally {
    if (current === generation) {
      controller = undefined;
      useAudit.setState({ busy: false });
    }
  }
}
