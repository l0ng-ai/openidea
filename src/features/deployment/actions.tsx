/** Deployment actions: upload, download, compare, delete, sync, and open the deployed URL. */
import { executeAction, registerActions } from "@/platform/actions";
import { attachDocument, editorsFor } from "@/editor/api";
import { getContext } from "@/platform/context";
import {
  call,
  commands,
  isCancelled,
  isTauri,
  nextRequestId,
  type DeploymentConflict,
  type TransferReport,
  type SyncEntry,
  type SyncStep,
} from "@/platform/ipc";
import { tx, txTemplate, useTxTemplate } from "@/platform/i18n";
import { openExternalUrl } from "@/platform/openUrl";
import type { ChangedFile } from "@/bindings";
import { repositoryPath } from "@/platform/paths";
import { relativePath, useProject } from "@/platform/project";
import { deploymentSecretKey, type AutoUploadValid, type DeploymentServerValid } from "@/platform/remoteSettings";
import { workflowSettings } from "@/platform/workflowSettings";
import {
  changesViewSelection,
  notifications,
  projectViewSelection,
  toolWindowService,
  type RevisionFile,
} from "@/workbench/contributions";
import { chooseItem } from "@/workbench/inputDialogs";
import { confirm } from "@/workbench/messages";
import {
  defaultGroup,
  initialSyncChoices,
  resolveRemoteHostTarget,
  resolveServer,
  serverLabel,
  summarizeReport,
  targetConnection,
  targetLabel,
  targetPaths,
  targetSecretKey,
  toRemoteHostTarget,
  type RemoteHostLike,
  revisionsFromArg,
} from "./model";
import { withSsh } from "./ssh";
import { REMOTE_HOST_WINDOW, patchSync, useDeployment } from "./store";
import styles from "./Deployment.module.css";
import { showDeploymentComparison } from "./windowBridge";
import { createDeploymentComparison } from "./comparison";

const GROUP = "tools";
const CATEGORY = "Deployment";
const errorText = (e: unknown) => txTemplate(e instanceof Error ? e.message : String(e));
const projectRoot = () => useProject.getState().project?.root ?? null;
const deployment = () => workflowSettings().deployment;

/** The files an action works on (menu, Commit selection, Project view or the editor). */
export function actionTargets(arg: unknown): string[] {
  const editorPath = getContext().editorPath;
  return targetPaths(arg, {
    part: useDeployment.getState().part,
    selection: projectViewSelection(),
    changesSelection: changesViewSelection(),
    editorPath: typeof editorPath === "string" ? editorPath : null,
    projectRoot: projectRoot(),
  });
}

function notifyNoServers() {
  notifications().notify({
    level: "warning",
    title: "No deployment server configured",
    group: GROUP,
    key: "deployment.noServer",
    actions: [{ label: "Configure…", run: () => void executeAction("deployment.configure") }],
  });
}

function notifyNoDefault() {
  notifications().notify({
    level: "warning",
    title: "Automatic upload needs a default server",
    group: GROUP,
    key: "deployment.noDefault",
    actions: [{ label: "Configure…", run: () => void executeAction("deployment.configure") }],
  });
}

function notifyNoTargets() {
  notifications().notify({
    level: "info",
    title: "Select files in the Project view, Commit tool window, or open a file in the editor",
    group: GROUP,
    key: "deployment.noTarget",
  });
}

async function serverCoverage(paths: string[]) {
  try {
    return await call(commands.deployCoverage(paths));
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot check deployment mappings",
      body: errorText(e),
      group: GROUP,
    });
    return null;
  }
}

function notifyNoCoverage(server?: DeploymentServerValid, skipped?: TransferReport["errors"]) {
  notifications().notify({
    level: "warning",
    title: server
      ? txTemplate(`No selected paths can be deployed to ${serverLabel(server)}`)
      : "No deployment server covers the selected paths",
    body: skipped?.length ? <ReportBody report={{ files: 0, skipped: skipped.length, errors: skipped }} /> : undefined,
    group: GROUP,
    key: server ? `deployment.noCoverage.${server.id}` : "deployment.noCoverage",
    actions: [{ label: "Configure…", run: () => void executeAction("deployment.configure") }],
  });
}

/** The servers covering `paths`, or null (after saying why) when none does. */
async function coveringServers(paths: string[]): Promise<DeploymentServerValid[] | null> {
  const configured = deployment().servers;
  if (!configured.length) {
    notifyNoServers();
    return null;
  }
  const coverage = await serverCoverage(paths);
  if (!coverage) return null;
  const servers = configured.filter((server) => coverage.some((c) => c.server === server.id && c.paths.length));
  if (!servers.length) {
    // One server: say why, as an explicit upload to it would.
    if (configured.length === 1)
      notifyNoCoverage(configured[0], coverage.find((c) => c.server === configured[0]!.id)?.skipped);
    else {
      const skipped = configured.flatMap((server) =>
        (coverage.find((c) => c.server === server.id)?.skipped ?? []).map((error) => ({
          ...error,
          message: `${serverLabel(server)}: ${error.message}`,
        })),
      );
      notifyNoCoverage(undefined, skipped);
    }
    return null;
  }
  return servers;
}

/** Keep the chooser visible even when only one server covers the selection. */
async function pickServer(title: string, paths: string[]): Promise<DeploymentServerValid | null> {
  const servers = await coveringServers(paths);
  if (!servers) return null;
  const labels = servers.map(serverLabel);
  const picked = await chooseItem({ title, items: labels });
  return picked === null ? null : (servers[labels.indexOf(picked)] ?? null);
}

/** Upload to…: a server covering the selection, or a group with such a server (all its servers). */
async function pickUploadTargets(paths: string[], title = "Upload to"): Promise<DeploymentServerValid[] | null> {
  const servers = await coveringServers(paths);
  if (!servers) return null;
  const { servers: configured, groups } = deployment();
  const choices = new Map<string, DeploymentServerValid[]>();
  for (const server of servers) if (!choices.has(serverLabel(server))) choices.set(serverLabel(server), [server]);
  for (const group of groups) {
    const members = group.servers.flatMap((id) => configured.find((s) => s.id === id) ?? []);
    if (!members.some((m) => servers.includes(m))) continue;
    const name = group.name.trim() || group.id;
    const label = tx`${name} (group)`;
    if (!choices.has(label)) choices.set(label, members);
  }
  const picked = await chooseItem({ title, items: [...choices.keys()] });
  return picked === null ? null : (choices.get(picked) ?? null);
}

async function defaultServer(title: string, paths: string[]): Promise<DeploymentServerValid | null> {
  return resolveServer(deployment(), null) ?? pickServer(title, paths);
}

/** The commit in a Git Log action's argument. */
function commitTarget(arg: unknown): { id: string; repo: string } | null {
  const { id, repo } = (arg ?? {}) as { id?: unknown; repo?: unknown };
  return typeof id === "string" && id && typeof repo === "string" && repo ? { id, repo } : null;
}

/** Deploys every file changed in a commit, with the content it has in that commit. */
async function deployCommit(arg: unknown) {
  const target = commitTarget(arg);
  if (!target) return;
  if (!deployment().servers.length) return notifyNoServers();
  const { id, repo } = target;
  let changes: ChangedFile[];
  try {
    changes = await call(commands.vcsCommitFiles(repo, id));
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot read the files of the commit",
      body: errorText(e),
      group: GROUP,
    });
    return;
  }
  const revisions: RevisionFile[] = changes.map((change) => ({
    path: repositoryPath(repo, change.path),
    revision: change.kind === "deleted" ? null : id,
  }));
  if (!revisions.length) {
    notifications().notify({ level: "info", title: "No files in the commit to deploy", group: GROUP });
    return;
  }
  const paths = revisions.map((file) => file.path);
  // A group deploys to each server in turn; each reports on its own, and a failure doesn't stop the rest.
  for (const server of (await pickUploadTargets(paths, "Deploy Commit to")) ?? []) {
    // oxlint-disable-next-line no-await-in-loop -- group servers deploy in turn so each reports independently.
    await transfer("upload", server, paths, revisions);
  }
}

/** Files listed in a report; more would slow the window down. */
const LISTED = 1000;

function FileList({ title, files }: { title: string; files: string[] }) {
  const txt = useTxTemplate();
  return (
    <details className={styles.uploads} open={files.length <= 5}>
      <summary>{title}</summary>
      <ul className={styles.uploadNames} tabIndex={0} aria-label={title}>
        {[...files]
          .sort((a, b) => a.localeCompare(b))
          .slice(0, LISTED)
          .map((file) => (
            <li key={file} className={styles.mono}>
              {file}
            </li>
          ))}
        {files.length > LISTED && <li>{txt(`and ${files.length - LISTED} more`)}</li>}
      </ul>
    </details>
  );
}

function ReportBody({ report }: { report: TransferReport }) {
  const txt = useTxTemplate();
  const root = projectRoot();
  const shown = report.errors.slice(0, 10);
  const { uploaded = [], unchanged = [] } = report;
  return (
    <div className={styles.report}>
      {uploaded.length > 0 && <FileList title={txt(`Uploaded: ${uploaded.length}`)} files={uploaded} />}
      {unchanged.length > 0 && (
        <>
          <FileList title={txt(`Skipped (unchanged): ${unchanged.length}`)} files={unchanged} />
          <div>
            {txt("To send unchanged files too, turn on “Overwrite up-to-date files” in the Deployment options.")}
          </div>
        </>
      )}
      {report.skipped > 0 && (
        <div>
          {txt(unchanged.length ? `Skipped for other reasons: ${report.skipped}` : `Skipped: ${report.skipped}`)}
        </div>
      )}
      {shown.length > 0 && (
        <ul className={styles.reportErrors}>
          {shown.map((e, i) => (
            // oxlint-disable-next-line react/no-array-index-key -- identical errors can repeat; position is the identity
            <li key={i}>
              <span className={styles.mono}>{root ? relativePath(root, e.path) : e.path}</span>: {txt(e.message)}
            </li>
          ))}
        </ul>
      )}
      {report.errors.length > shown.length && <div>{txt(`and ${report.errors.length - shown.length} more`)}</div>}
    </div>
  );
}

export function showReport(
  report: TransferReport,
  verb: "upload" | "download" | "delete" | "sync",
  target: RemoteHostLike,
  revisions?: readonly RevisionFile[],
) {
  if (report.conflicts?.length) {
    if (verb === "upload") showConflicts(report.conflicts, revisions, true);
    const rest = report.files || report.unchanged?.length || report.errors.length;
    if (!rest && report.skipped === report.conflicts.length) return;
  }
  const resolved = toRemoteHostTarget(target);
  const s = summarizeReport(report, verb, targetLabel(resolved));
  notifications().notify({
    level: s.level,
    title: s.title.replace("{n}", String(s.params.n)).replace("{server}", s.params.server),
    body:
      report.errors.length || report.skipped || report.uploaded?.length || report.unchanged?.length ? (
        <ReportBody report={report} />
      ) : undefined,
    group: GROUP,
    // One per server, so each server of a group reports on its own.
    key: `deployment.${verb}.${resolved.id}`,
  });
}

export function showConflicts(
  conflicts: DeploymentConflict[],
  revisions?: readonly RevisionFile[],
  userInitiated = false,
) {
  const root = projectRoot();
  if (!root) return;
  for (const conflict of conflicts) {
    const server = resolveServer(deployment(), conflict.server);
    if (!server) continue;
    const revision = revisions?.find((file) => file.path === conflict.path)?.revision ?? null;
    if (revisions && !revision) continue;
    const key = `deployment.conflict.${conflict.server}.${conflict.path}`;
    let answered = false;
    const skip = () => {
      answered = true;
      notifications().expire?.(key);
    };
    notifications().notify({
      group: GROUP,
      key,
      sticky: true,
      userInitiated,
      suppressGroupAction: false,
      system: false,
      level: "warning",
      title: "Upload paused because the remote file changed",
      body: `${serverLabel(server)}: ${conflict.remotePath}${revision ? ` (${revision})` : ""}`,
      actions: [
        {
          label: "Compare",
          run: async () => {
            if (answered || projectRoot() !== root) return;
            await compareWithServer(server, root, conflict.path, revision);
            // Invoking a balloon action dismisses it. Leave the decision available beside the diff.
            if (!answered && projectRoot() === root) showConflicts([conflict], revisions, true);
          },
        },
        { label: "Skip", run: skip },
        {
          label: "Overwrite Remote",
          run: async () => {
            if (answered || projectRoot() !== root) return;
            skip();
            try {
              const report = await withSsh(deploymentSecretKey(server), () =>
                call(commands.deployOverwrite(conflict, revision, nextRequestId())),
              );
              if (projectRoot() === root) showReport(report, "upload", server, revisions);
            } catch (error) {
              showFailure("Cannot upload to {server}", server, error);
            }
          },
        },
      ],
    });
  }
}

function showFailure(title: string, target: RemoteHostLike, e: unknown) {
  if (isCancelled(e)) return;
  const resolved = toRemoteHostTarget(target);
  notifications().notify({
    level: "error",
    title: title.replace("{server}", targetLabel(resolved)),
    body: errorText(e),
    group: GROUP,
    key: `deployment.failure.${resolved.id}`,
  });
}

async function transfer(
  direction: "upload" | "download",
  server: DeploymentServerValid | null,
  paths: string[],
  revisions?: readonly RevisionFile[],
) {
  if (!server) return;
  const coverage = (await serverCoverage(paths))?.find((c) => c.server === server.id);
  if (!coverage) return;
  if (!coverage.paths.length) return notifyNoCoverage(server, coverage.skipped);
  const request = nextRequestId();
  try {
    const report = await withSsh(deploymentSecretKey(server), () =>
      call(
        direction === "upload"
          ? revisions
            ? commands.deployUploadRevisions([...revisions], server.id, request)
            : commands.deployUpload(paths, server.id, request)
          : commands.deployDownload(paths, server.id, request),
      ),
    );
    showReport(report, direction, server, revisions);
  } catch (e) {
    showFailure(direction === "upload" ? "Cannot upload to {server}" : "Cannot download from {server}", server, e);
  }
}

/** Downloads remote files and folders into local folder `target`, each under its own name
 *  (Remote Host › Download to…, or a drag onto the Project view). */
export async function downloadRemoteInto(server: RemoteHostLike, paths: string[], target: string) {
  if (!paths.length) return;
  const resolved = toRemoteHostTarget(server);
  const request = nextRequestId();
  try {
    const report = await withSsh(targetSecretKey(resolved), () =>
      call(commands.remoteDownloadInto(targetConnection(resolved), paths, target, request)),
    );
    showReport(report, "download", resolved);
  } catch (e) {
    showFailure("Cannot download from {server}", resolved, e);
  }
}

/** Downloads the remote counterparts of `paths` (Remote Host › Download to Project). */
export function downloadPaths(server: DeploymentServerValid, paths: string[]) {
  return transfer("download", server, paths);
}

async function deleteRemote(paths: string[]) {
  const server = await defaultServer("Delete from Server", paths);
  if (!server) return;
  const coverage = (await serverCoverage(paths))?.find((c) => c.server === server.id);
  if (!coverage) return;
  if (!coverage.paths.length) return notifyNoCoverage(server, coverage.skipped);
  const root = projectRoot();
  const names = paths.map((p) => (root ? relativePath(root, p) || "/" : p));
  const ok = await confirm({
    title: "Delete from Server",
    message: txTemplate(
      names.length === 1
        ? `Delete the remote copy of ${names[0]} from ${serverLabel(server)}?`
        : `Delete the remote copies of ${names.length} items from ${serverLabel(server)}?`,
    ),
    ok: "Delete",
    icon: "warning",
  });
  if (!ok) return;
  try {
    const report = await withSsh(deploymentSecretKey(server), () =>
      call(commands.deployDeleteRemote(paths, server.id)),
    );
    showReport(report, "delete", server);
  } catch (e) {
    showFailure("Cannot delete from {server}", server, e);
  }
}

/** Opens the standard diff viewer for a single local file and its deployed version. */
async function compareFile(arg: unknown, chooseServer: boolean) {
  const root = projectRoot();
  const paths = actionTargets(arg);
  const [path] = paths;
  if (!root || paths.length !== 1 || !path || path === root) {
    notifications().notify({ group: GROUP, level: "info", title: "Select a file to compare its contents" });
    return;
  }
  try {
    await call(commands.fsProbe(path));
  } catch (error) {
    notifications().notify({ group: GROUP, level: "error", title: "Cannot compare", body: errorText(error) });
    return;
  }
  if (projectRoot() !== root) return;

  const title = "Compare with Deployed Version on…";
  const server = chooseServer ? await pickServer(title, paths) : await defaultServer(title, paths);
  if (!server || projectRoot() !== root) return;
  await compareWithServer(server, root, path, null);
}

async function compareWithServer(server: DeploymentServerValid, root: string, path: string, revision: string | null) {
  try {
    const entries = await withSsh(deploymentSecretKey(server), () =>
      call(commands.deployCompare(path, server.id, nextRequestId())),
    );
    const entry = entries.find((item) => item.path === relativePath(root, path) && (item.local || revision));
    if (!entry) return notifyNoCoverage(server);
    await openPreview(server, root, entry, revision);
  } catch (error) {
    showFailure("Cannot open comparison for {server}", server, error);
  }
}

/**
 * Remote Host › Compare with Local Version: the server's file `remote` next to `local`, the project
 * file its mapping gives (shown as missing when it doesn't exist).
 */
export async function compareRemoteFile(
  server: DeploymentServerValid,
  local: string,
  remote: { path: string; size: number },
) {
  const root = projectRoot();
  if (!root) return;
  if (!local.startsWith(`${root}/`)) {
    notifications().notify({ group: GROUP, level: "warning", title: "Not mapped to a project path", body: local });
    return;
  }
  const kind = await call(commands.fsEntryKind(local)).catch(() => null);
  if (projectRoot() !== root) return;
  if (kind === "dir") {
    notifications().notify({ group: GROUP, level: "info", title: "Select a file to compare its contents" });
    return;
  }
  const entry: SyncEntry = {
    path: relativePath(root, local),
    remotePath: remote.path,
    // Sizes are only a first limit check; the preview probes both files.
    local: kind ? { size: 0, mtime: null } : null,
    remote: { size: remote.size, mtime: null },
    status: kind ? "different" : "remoteOnly",
  };
  try {
    await openPreview(server, root, entry);
  } catch (error) {
    showFailure("Cannot open comparison for {server}", server, error);
  }
}

async function openPreview(server: DeploymentServerValid, root: string, entry: SyncEntry, revision?: string | null) {
  const preview = await createDeploymentComparison(server, root).preview(
    revision ? { ...entry, local: null } : entry,
    new AbortController().signal,
  );
  if (projectRoot() !== root) return;
  if (preview.kind === "text") {
    if (revision) {
      const text = await call(commands.vcsFileAt(preview.data.path, revision));
      if (projectRoot() !== root) return;
      if (text == null) {
        notifications().notify({ group: GROUP, level: "warning", title: "Cannot compare", body: entry.path });
        return;
      }
      preview.data.left = { type: "text", text, label: revision };
    }
    await executeAction("vcs.openDiff", preview.data);
  } else {
    notifications().notify({
      group: GROUP,
      level: "info",
      title: preview.kind === "binary" ? "Binary files cannot be shown as text" : "This file is too large to compare.",
    });
  }
}

/** Compares every covered selection with `server`. */
/** Sync with Deployed to: its own window on desktop (the browser build keeps the in-page dialog). */
export async function openComparison(server: DeploymentServerValid, paths: string[]) {
  if (!isTauri()) return openSync(server, paths);
  try {
    await showDeploymentComparison(server.id, paths);
  } catch (error) {
    showFailure("Cannot open comparison for {server}", server, error);
  }
}

export async function openSync(server: DeploymentServerValid, paths: string[]) {
  const coverage = (await serverCoverage(paths))?.find((c) => c.server === server.id);
  if (!coverage) return;
  if (!coverage.paths.length) return notifyNoCoverage(server, coverage.skipped);
  const request = nextRequestId();
  useDeployment.setState({
    sync: {
      server: server.id,
      serverName: serverLabel(server),
      paths,
      skipped: coverage.skipped,
      request,
      entries: null,
      error: null,
      choices: {},
      hideSame: true,
      running: false,
    },
  });
  try {
    const groups = await withSsh(deploymentSecretKey(server), async () => {
      const entries = [];
      for (const path of coverage.paths) {
        if (useDeployment.getState().sync?.request !== request) break;
        // oxlint-disable-next-line no-await-in-loop -- cancellation is rechecked before each compare and results are appended in path order.
        entries.push(...(await call(commands.deployCompare(path, server.id, request))));
      }
      return entries;
    });
    const entries = [...new Map(groups.map((entry) => [entry.path, entry])).values()];
    if (useDeployment.getState().sync?.request !== request) return;
    patchSync({ entries, choices: initialSyncChoices(entries), request: null });
  } catch (e) {
    if (useDeployment.getState().sync?.request !== request) return;
    if (isCancelled(e)) useDeployment.setState({ sync: null });
    else patchSync({ error: errorText(e), request: null });
  }
}

/** Closes the Sync dialog, cancelling a running comparison. */
export function closeSync() {
  const request = useDeployment.getState().sync?.request;
  if (request != null) void commands.cancelRequest(request);
  useDeployment.setState({ sync: null });
}

export type SyncRunMode = "all" | "selected";

export async function runSync(steps: SyncStep[], mode: SyncRunMode = "all") {
  const sync = useDeployment.getState().sync;
  const server = sync && deployment().servers.find((s) => s.id === sync.server);
  if (!sync || !server || !steps.length) return;
  const request = nextRequestId();
  patchSync({ running: true, request, error: null });
  try {
    // The embedded diff can edit the local side. Flush those live documents
    // before uploading, so the server receives the content the user reviewed.
    const root = projectRoot();
    for (const step of steps) {
      if (step.action !== "upload" || !root) continue;
      const path = `${root.replace(/\/$/, "")}/${step.path}`;
      if (!editorsFor(path).length) continue;
      // oxlint-disable-next-line no-await-in-loop -- attach/save/release must stay paired per path; attached documents are shared editor state.
      const document = await attachDocument(path);
      try {
        // oxlint-disable-next-line no-await-in-loop -- the document must be saved before release() in the finally block.
        await document.save();
      } finally {
        document.release();
      }
    }
    if (useDeployment.getState().sync?.request !== request) return;
    const report = await withSsh(deploymentSecretKey(server), () =>
      call(commands.deploySync(steps, server.id, request)),
    );
    if (useDeployment.getState().sync?.request !== request) return;
    if (mode === "selected" && root) {
      const refreshed = new Map<string, SyncEntry>();
      const checked = new Set<string>();
      const refreshErrors: string[] = [];
      for (const step of steps) {
        if (useDeployment.getState().sync?.request !== request) return;
        try {
          // oxlint-disable-next-line no-await-in-loop -- refresh rechecks cancellation per step and updates checked/refreshed/error state in step order.
          const entries = await withSsh(deploymentSecretKey(server), () =>
            call(commands.deployCompare(`${root.replace(/\/$/, "")}/${step.path}`, server.id, request)),
          );
          checked.add(step.path);
          const entry = entries.find((entry) => entry.path === step.path);
          if (entry) refreshed.set(step.path, entry);
        } catch (error) {
          if (isCancelled(error)) throw error;
          refreshErrors.push(`${step.path}: ${errorText(error)}`);
        }
      }
      const current = useDeployment.getState().sync;
      if (current?.request !== request) return;
      const failed = new Set(report.errors.map((error) => error.path));
      // A skipped or interrupted batch does not identify every completed file.
      const completed = report.skipped === 0 && report.files === steps.length - failed.size;
      const choices = { ...current.choices };
      if (completed) for (const step of steps) if (!failed.has(step.path)) choices[step.path] = "skip";
      const entries =
        current.entries?.flatMap((entry) => {
          if (!checked.has(entry.path)) return [entry];
          const updated = refreshed.get(entry.path);
          if (updated) return [updated];
          delete choices[entry.path];
          return [];
        }) ?? null;
      patchSync({
        entries,
        choices,
        running: false,
        request: null,
        error:
          [
            ...report.errors.map((error) => `${error.path}: ${error.message}`),
            ...refreshErrors.map((error) => tx`Could not refresh comparison: ${error}`),
          ].join("\n") || null,
      });
    } else {
      useDeployment.setState({ sync: null });
      report.skipped += sync.skipped.length;
    }
    showReport(report, "sync", server);
    return report;
  } catch (e) {
    if (useDeployment.getState().sync?.request !== request) return;
    if (isCancelled(e)) patchSync({ running: false, request: null });
    else patchSync({ running: false, request: null, error: errorText(e) });
  }
}

async function openInBrowser(paths: string[]) {
  const path = paths[0];
  if (!path) return notifyNoTargets();
  const server = await defaultServer("Open in Browser (Deployed)", [path]);
  if (!server) return;
  try {
    const info = await call(commands.deployInfo(path, server.id));
    if (!info?.webUrl) {
      notifications().notify({
        level: "info",
        title: info ? "No web server URL for this file" : "This file is not mapped to the default server",
        group: GROUP,
        key: "deployment.openInBrowser",
        actions: [{ label: "Configure…", run: () => void executeAction("deployment.configure") }],
      });
      return;
    }
    await openExternalUrl(info.webUrl);
  } catch (e) {
    notifications().notify({ level: "error", title: "Cannot open in browser", body: errorText(e), group: GROUP });
  }
}

export function autoUploadOn(): boolean {
  return deployment().autoUpload !== "never";
}

async function setAutoUpload(value: AutoUploadValid) {
  try {
    const settings = await call(commands.settingsSet("project", "deployment.autoUpload", JSON.stringify(value)));
    useProject.setState({ settings });
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot change automatic upload",
      body: errorText(e),
      group: GROUP,
    });
  }
}

/** Runs `fn` with the targets, or explains how to pick some. */
const withTargets =
  (fn: (paths: string[], revisions?: readonly RevisionFile[]) => unknown) => (c: { arg?: unknown }) => {
    const paths = actionTargets(c.arg);
    if (!paths.length) return notifyNoTargets();
    void fn(paths, revisionsFromArg(c.arg));
  };

export function registerDeploymentActions(): () => void {
  const when = "projectOpen";
  return registerActions([
    {
      id: "deployment.uploadLocalInto",
      title: "Upload Local Files Into Remote Folder",
      category: CATEGORY,
      hidden: true,
      run: async ({ arg }) => {
        const value = arg as { server: string; paths: string[]; target: string } | undefined;
        const target =
          value &&
          resolveRemoteHostTarget(
            deployment(),
            workflowSettings().ssh.configs,
            value.server,
            useDeployment.getState().irohHosts,
          );
        if (target && value?.target && Array.isArray(value.paths))
          await (await import("./remoteHost")).uploadLocalInto(target, value.paths, value.target);
      },
    },
    {
      id: "deployment.uploadFiles",
      title: "Upload Files…",
      category: CATEGORY,
      hidden: true,
      run: async ({ arg }) => {
        const value = arg as { server: string; target: string } | undefined;
        const target =
          value &&
          resolveRemoteHostTarget(
            deployment(),
            workflowSettings().ssh.configs,
            value.server,
            useDeployment.getState().irohHosts,
          );
        if (target && value?.target) await (await import("./remoteHost")).chooseUploadFiles(target, value.target);
      },
    },
    {
      id: "deployment.syncWithLocal",
      title: "Sync with Local…",
      category: CATEGORY,
      hidden: true,
      run: async ({ arg }) => {
        const value = arg as { server: string; path: string } | undefined;
        const server = value && resolveServer(deployment(), value.server);
        if (server && value?.path) await (await import("./remoteHost")).syncWithLocal(server, value.path);
      },
    },
    {
      id: "deployment.compareWithLocal",
      title: "Compare with Local Version",
      category: CATEGORY,
      hidden: true,
      run: async ({ arg }) => {
        const value = arg as { server: string; path: string } | undefined;
        const server = value && resolveServer(deployment(), value.server);
        if (server && value?.path) await (await import("./remoteHost")).compareWithLocal(server, value.path);
      },
    },
    {
      id: "deployment.uploadFolder",
      title: "Upload Folder…",
      category: CATEGORY,
      hidden: true,
      run: async ({ arg }) => {
        const value = arg as { server: string; target: string } | undefined;
        const target =
          value &&
          resolveRemoteHostTarget(
            deployment(),
            workflowSettings().ssh.configs,
            value.server,
            useDeployment.getState().irohHosts,
          );
        if (target && value?.target) await (await import("./remoteHost")).chooseUploadFolder(target, value.target);
      },
    },
    {
      id: "deployment.uploadToDefault",
      title: "Upload to Default Server",
      description: "Upload the selected files and folders to the default deployment server",
      category: CATEGORY,
      icon: "export",
      when,
      keywords: ["deploy", "sftp", "upload", "remote"],
      run: withTargets(async (paths, revisions) => {
        // The default server group: each of its servers in turn, as Upload to… on the group does.
        const group = defaultGroup(deployment());
        if (group) {
          // oxlint-disable-next-line no-await-in-loop -- group servers upload in turn, as Upload to… does; each transfer reports its own result.
          for (const server of group.servers) await transfer("upload", server, paths, revisions);
          return;
        }
        await transfer("upload", await defaultServer("Upload to", paths), paths, revisions);
      }),
    },
    {
      id: "deployment.uploadTo",
      title: "Upload to…",
      description: "Upload the selected files and folders to a deployment server",
      category: CATEGORY,
      icon: "export",
      when,
      keywords: ["deploy", "sftp", "upload", "remote"],
      run: withTargets(async (paths, revisions) => {
        // A group uploads to each server in turn; each reports on its own, and a failure doesn't stop the rest.
        // oxlint-disable-next-line no-await-in-loop -- chosen servers upload in turn so each reports independently; a failure must not stop the rest.
        for (const server of (await pickUploadTargets(paths)) ?? []) await transfer("upload", server, paths, revisions);
      }),
    },
    {
      id: "deployment.deployCommit",
      title: "Deploy Commit to…",
      description: "Deploy the files changed in a commit to a deployment server",
      category: CATEGORY,
      hidden: true,
      when,
      keywords: ["deploy", "sftp", "upload", "remote", "commit"],
      run: ({ arg }) => deployCommit(arg),
    },
    {
      id: "deployment.downloadRemoteInto",
      title: "Download Remote Files Into Folder",
      category: CATEGORY,
      hidden: true,
      description: "Download Remote Host files into a local folder (arg: { server, paths, target })",
      run: async ({ arg }) => {
        const a = arg as { server: string; paths: string[]; target: string } | undefined;
        const target =
          a &&
          resolveRemoteHostTarget(
            deployment(),
            workflowSettings().ssh.configs,
            a.server,
            useDeployment.getState().irohHosts,
          );
        if (target) await downloadRemoteInto(target, a.paths, a.target);
      },
    },
    {
      id: "deployment.downloadFromDefault",
      title: "Download from Default Server",
      description: "Replace the selected files and folders with their copies on the default deployment server",
      category: CATEGORY,
      icon: "download",
      when,
      keywords: ["deploy", "sftp", "download", "remote"],
      run: withTargets(async (paths) => transfer("download", await defaultServer("Download from", paths), paths)),
    },
    {
      id: "deployment.downloadFrom",
      title: "Download from…",
      description: "Replace the selected files and folders with their copies on a deployment server",
      category: CATEGORY,
      icon: "download",
      when,
      keywords: ["deploy", "sftp", "download", "remote"],
      run: withTargets(async (paths) => transfer("download", await pickServer("Download from", paths), paths)),
    },
    {
      id: "deployment.compareWithDefault",
      title: "Compare with Deployed Version",
      category: CATEGORY,
      icon: "diff",
      when,
      keywords: ["deploy", "sftp", "remote", "diff"],
      run: ({ arg }) => compareFile(arg, false),
    },
    {
      id: "deployment.compareWith",
      title: "Compare with Deployed Version on…",
      category: CATEGORY,
      icon: "diff",
      when,
      keywords: ["deploy", "sftp", "remote", "diff"],
      run: ({ arg }) => compareFile(arg, true),
    },
    {
      id: "deployment.syncWith",
      title: "Sync with Deployed to…",
      description: "Compare local files with a deployment server and synchronize them",
      category: CATEGORY,
      icon: "refresh",
      when,
      keywords: ["deploy", "sftp", "compare", "synchronize", "remote", "diff"],
      run: ({ arg }) => {
        const paths = actionTargets(arg);
        const target = paths[0] ?? projectRoot();
        if (!target) return;
        const targets = paths.length ? paths : [target];
        void pickServer("Sync with Deployed to", targets).then((server) => server && openComparison(server, targets));
      },
    },
    {
      id: "deployment.syncWithDefault",
      title: "Sync with Deployed to Default Server",
      description: "Compare local files with the default deployment server and synchronize them",
      category: CATEGORY,
      icon: "refresh",
      when,
      keywords: ["deploy", "sftp", "compare", "synchronize", "remote", "diff"],
      run: withTargets(async (paths) => {
        const server = await defaultServer("Sync with Deployed to", paths);
        if (server) await openComparison(server, paths);
      }),
    },
    {
      id: "deployment.deleteFromServer",
      title: "Delete from Server",
      description: "Delete the remote copies of the selected files and folders on the default server",
      category: CATEGORY,
      icon: "trash",
      when,
      keywords: ["deploy", "sftp", "remove", "remote"],
      run: withTargets(deleteRemote),
    },
    {
      id: "deployment.toggleAutoUpload",
      title: "Automatic Upload",
      description: "Upload changed files to the default server automatically",
      category: CATEGORY,
      when,
      keywords: ["deploy", "sftp", "auto upload", "on save", "toggle"],
      toggled: autoUploadOn,
      run: () => {
        if (autoUploadOn()) return setAutoUpload("never");
        const settings = deployment();
        if (!resolveServer(settings, null) && !defaultGroup(settings)) return notifyNoDefault();
        return setAutoUpload("always");
      },
    },
    {
      id: "deployment.browseRemoteHost",
      title: "Browse Remote Host",
      description: "Show the files of a deployment server, SSH host, or P2P host in the Remote Host tool window",
      category: CATEGORY,
      icon: "web",
      keywords: ["deploy", "sftp", "ssh", "p2p", "iroh", "remote host", "server files", "browser"],
      run: ({ arg }) => {
        const id =
          typeof arg === "string"
            ? arg
            : arg && typeof arg === "object" && typeof (arg as { server?: unknown }).server === "string"
              ? (arg as { server: string }).server
              : null;
        if (id) useDeployment.setState({ remoteServer: id });
        toolWindowService().show(REMOTE_HOST_WINDOW, true);
      },
    },
    {
      id: "deployment.openInBrowser",
      title: "Open in Browser (Deployed)",
      description: "Open the deployed URL of the file on the default server's web server",
      category: CATEGORY,
      icon: "web",
      when,
      keywords: ["deploy", "web server", "url", "browser"],
      run: withTargets(openInBrowser),
    },
    {
      id: "deployment.configure",
      title: "Deployment Configuration…",
      description: "Edit the deployment servers and options",
      category: CATEGORY,
      icon: "settings",
      when,
      keywords: ["deploy", "sftp", "servers", "settings"],
      run: () => void executeAction("file.settings", "build.deployment"),
    },
  ]);
}
