/**
 * Scoped fixes: the right-arrow submenu on eligible Intentions rows, the
 * language-server scope runner and the opt-in local inspection runner.
 */
import { Channel } from "@tauri-apps/api/core";
import type { EditorView } from "@codemirror/view";
import { docOf } from "./lsp";
import { openPopup } from "./popupStore";
import type {
  CodeAction,
  Diagnostic,
  FileEntry,
  ScopedFixOutcome,
  ScopedFixProgress as BackendProgress,
  ScopedFixScope,
} from "@/platform/ipc";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { dirname, useProject } from "@/platform/project";
import {
  activeSolutionScope,
  type FixScopeKind,
  type ScopedFixContribution,
  type ScopedFixPlan,
  type ScopedFixProgress,
  type ScopedRenameCandidate,
} from "@/platform/scopedFix";
import { tx } from "@/platform/i18n";
import { notifications } from "@/workbench/contributions";
import { removeTask, upsertTask } from "@/workbench/tasks";

const SCOPE_LABELS: Record<FixScopeKind, string> = {
  file: "Apply in File",
  folder: "Apply in Folder",
  project: "Apply in Project",
  solution: "Apply in Solution",
};

function scopeOrder(): FixScopeKind[] {
  const kinds: FixScopeKind[] = ["file", "folder", "project"];
  if (activeSolutionScope()) kinds.push("solution");
  return kinds;
}

export function lspActionScopedEligible(action: CodeAction, problem: Diagnostic | undefined): problem is Diagnostic {
  if (!problem?.code || action.disabledReason || action.command) return false;
  // Plugin code actions and source-wide actions are not selected occurrence fixes.
  if (action.server === 0) return false;
  if (action.kind?.startsWith("source.")) return false;
  return true;
}

export function scopedFixMenuForAction(
  view: EditorView,
  action: CodeAction,
  problem: Diagnostic,
): ReturnType<typeof menuItems> {
  if (!docOf(view)) return null;
  return menuItems((kind) => {
    void runLspScopedFix(view, problem, action, kind);
  });
}

export function scopedFixMenuForLocal(
  view: EditorView,
  contribution: ScopedFixContribution,
): ReturnType<typeof menuItems> {
  if (!docOf(view)) return null;
  return menuItems((kind) => {
    void runLocalScopedFix(view, contribution, kind);
  });
}

function menuItems(run: (kind: FixScopeKind) => void) {
  const items = scopeOrder().map((kind) => ({
    label: SCOPE_LABELS[kind],
    run: () => run(kind),
  }));
  return items.length ? items : null;
}

function backendScope(kind: FixScopeKind, file: string): ScopedFixScope | null {
  switch (kind) {
    case "file":
      return { type: "file", path: file };
    case "folder":
      return { type: "folder", path: dirname(file) };
    case "project":
      return { type: "project" };
    case "solution": {
      const solution = activeSolutionScope();
      return solution ? { type: "directories", paths: solution.roots } : null;
    }
  }
}

function scopeTitle() {
  return tx("Fix in Scope");
}

function progressTask(id: string, request: number, controller: { cancelled: boolean }, progress?: BackendProgress) {
  upsertTask({
    id,
    title: scopeTitle(),
    message: progress?.path ? progress.path.slice(progress.path.lastIndexOf("/") + 1) : null,
    fraction: progress ? (progress.total ? progress.done / progress.total : null) : null,
    done: false,
    cancel: () => {
      controller.cancelled = true;
      void call(commands.cancelRequest(request)).catch(() => {});
    },
  });
}

function finishTask(id: string) {
  removeTask(id);
}

function notifyOutcome(outcome: ScopedFixOutcome) {
  if (outcome.type === "rename") {
    if (!outcome.candidates.length) {
      notifications().notify({
        group: "lsp",
        level: "info",
        title: scopeTitle(),
        body: tx("No fixes to apply in this scope"),
        key: "code.scopedFix",
      });
      return false;
    }
    return true;
  }
  notifications().notify({
    group: "lsp",
    level: outcome.fixed ? "info" : "warning",
    title: scopeTitle(),
    body: outcome.fixed
      ? outcome.skipped
        ? tx("Fixes applied; some occurrences were skipped")
        : tx("Fixes applied in the selected scope")
      : tx("No fixes to apply in this scope"),
    key: "code.scopedFix",
  });
  return false;
}

async function runLspScopedFix(view: EditorView, diagnostic: Diagnostic, action: CodeAction, kind: FixScopeKind) {
  const doc = docOf(view);
  if (!doc) return;
  const scope = backendScope(kind, doc.path);
  if (!scope) return;
  const request = nextRequestId();
  const taskId = `code.scopedFix.${request}`;
  const state = { cancelled: false };
  const channel = new Channel<BackendProgress>();
  let last: BackendProgress | undefined;
  channel.onmessage = (progress) => {
    last = progress;
    progressTask(taskId, request, state, progress);
  };
  progressTask(taskId, request, state, last);
  try {
    const outcome = await call(commands.lspScopedFix(request, doc.doc, diagnostic, action, scope, channel));
    if (state.cancelled) return;
    if (notifyOutcome(outcome) && outcome.type === "rename") {
      openPopup({
        kind: "scopedRename",
        title: scopeTitle(),
        candidates: outcome.candidates as ScopedRenameCandidate[],
        skipped: outcome.skipped,
        onConfirm: (selected) => {
          void applyLspRenames(selected);
        },
      });
    }
  } catch (e) {
    if (!state.cancelled && !isCancelled(e)) {
      notifications().notify({
        group: "lsp",
        level: "warning",
        title: scopeTitle(),
        body: e instanceof Error ? e.message : String(e),
        key: "code.scopedFix",
      });
    }
  } finally {
    finishTask(taskId);
  }
}

async function applyLspRenames(selected: ScopedRenameCandidate[]) {
  if (!selected.length) return;
  const request = nextRequestId();
  const taskId = `code.scopedFix.${request}`;
  const state = { cancelled: false };
  const channel = new Channel<BackendProgress>();
  channel.onmessage = (progress) => progressTask(taskId, request, state, progress);
  progressTask(taskId, request, state);
  try {
    const outcome = await call(commands.lspScopedFixRenames(request, selected, channel));
    if (state.cancelled) return;
    notifyOutcome(outcome);
  } catch (e) {
    if (!state.cancelled && !isCancelled(e)) {
      notifications().notify({
        group: "lsp",
        level: "warning",
        title: scopeTitle(),
        body: e instanceof Error ? e.message : String(e),
        key: "code.scopedFix",
      });
    }
  } finally {
    finishTask(taskId);
  }
}

function triggerForView(view: EditorView, path: string) {
  const state = view.state;
  const sel = state.selection.main;
  let from = sel.from;
  let to = sel.to;
  if (from === to) {
    const line = state.doc.lineAt(from);
    const text = line.text;
    const isWord = (c: string) => /[A-Za-z0-9_$]/.test(c);
    while (from > line.from && isWord(text[from - line.from - 1] ?? "")) from--;
    while (to < line.to && isWord(text[to - line.from] ?? "")) to++;
    if (from === to) {
      from = line.from;
      to = line.to;
    }
  }
  return { path, from, to, text: state.doc.sliceString(from, to) };
}

async function localScopeFiles(kind: FixScopeKind, file: string): Promise<string[]> {
  if (kind === "file") return [file];
  const roots =
    kind === "folder"
      ? [dirname(file)]
      : kind === "project"
        ? [useProject.getState().project?.root ?? dirname(file)]
        : (activeSolutionScope()?.roots ?? []);
  const out: string[] = [];
  const queue = [...roots];
  while (queue.length && out.length < 5000) {
    const dir = queue.shift()!;
    let entries: FileEntry[];
    try {
      // oxlint-disable-next-line no-await-in-loop -- BFS needs a directory listing before queueing its children
      entries = await call(commands.fsReadDir(dir));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.ignored || entry.excluded || entry.hidden || entry.kind === "symlink") continue;
      if (entry.kind === "dir") queue.push(entry.path);
      else out.push(entry.path);
    }
  }
  return out.sort();
}

function localTarget(kind: FixScopeKind, file: string, files: readonly string[]) {
  switch (kind) {
    case "file":
      return { kind: "files" as const, paths: [file] };
    case "folder":
      return { kind: "directory" as const, path: dirname(file) };
    case "project":
      return { kind: "project" as const };
    case "solution":
      return { kind: "files" as const, paths: [...files] };
  }
}

async function runLocalScopedFix(view: EditorView, contribution: ScopedFixContribution, kind: FixScopeKind) {
  const doc = docOf(view);
  if (!doc) return;
  const taskId = `code.scopedFix.local.${nextRequestId()}`;
  const controller = new AbortController();
  const state = { cancelled: false };
  upsertTask({
    id: taskId,
    title: scopeTitle(),
    message: null,
    fraction: null,
    done: false,
    cancel: () => {
      state.cancelled = true;
      controller.abort();
    },
  });
  try {
    const files = await localScopeFiles(kind, doc.path);
    const contextBase = {
      scope: kind,
      target: localTarget(kind, doc.path, files),
      files,
      trigger: triggerForView(view, doc.path),
      report: (progress: ScopedFixProgress) => {
        if (state.cancelled) return;
        upsertTask({
          id: taskId,
          title: scopeTitle(),
          message: progress.path ? progress.path.slice(progress.path.lastIndexOf("/") + 1) : null,
          fraction: progress.total ? progress.done / progress.total : null,
          done: false,
          cancel: () => {
            state.cancelled = true;
            controller.abort();
          },
        });
      },
      signal: controller.signal,
    };
    const plan = await contribution.run(contextBase);
    if (plan.renames?.length) {
      openPopup({
        kind: "scopedRename",
        title: scopeTitle(),
        candidates: plan.renames,
        skipped: plan.skipped,
        onConfirm: (selected) => {
          void applyLocalPlan(contribution, contextBase, selected);
        },
      });
      return;
    }
    await applyLocalPlan(contribution, contextBase, undefined, plan);
  } catch (e) {
    if (!state.cancelled) {
      notifications().notify({
        group: "lsp",
        level: "warning",
        title: scopeTitle(),
        body: e instanceof Error ? e.message : String(e),
        key: "code.scopedFix",
      });
    }
  } finally {
    finishTask(taskId);
  }
}

async function applyLocalPlan(
  contribution: ScopedFixContribution,
  base: Omit<Parameters<ScopedFixContribution["run"]>[0], "selected">,
  selected?: readonly ScopedRenameCandidate[],
  plan?: ScopedFixPlan,
) {
  const taskId = `code.scopedFix.local.${nextRequestId()}`;
  const controller = new AbortController();
  const state = { cancelled: false };
  upsertTask({
    id: taskId,
    title: scopeTitle(),
    message: null,
    fraction: null,
    done: false,
    cancel: () => {
      state.cancelled = true;
      controller.abort();
    },
  });
  try {
    const result =
      plan ??
      (await contribution.run({
        ...base,
        selected,
        signal: controller.signal,
      }));
    if (state.cancelled) return;
    if (result.edit) {
      await call(commands.applyWorkspaceEdit(result.edit));
    }
    notifications().notify({
      group: "lsp",
      level: result.edit ? "info" : "warning",
      title: scopeTitle(),
      body: result.edit ? tx("Fixes applied in the selected scope") : tx("No fixes to apply in this scope"),
      key: "code.scopedFix",
    });
  } catch (e) {
    if (!state.cancelled) {
      notifications().notify({
        group: "lsp",
        level: "warning",
        title: scopeTitle(),
        body: e instanceof Error ? e.message : String(e),
        key: "code.scopedFix",
      });
    }
  } finally {
    finishTask(taskId);
  }
}
