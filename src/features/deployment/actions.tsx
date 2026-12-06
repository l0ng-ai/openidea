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
  type TransferReport,
  type SyncEntry,
  type SyncStep,
} from "@/platform/ipc";
import { tx, txTemplate, useTxTemplate } from "@/platform/i18n";
import { openExternalUrl } from "@/platform/openUrl";
import { relativePath, useProject } from "@/platform/project";
import {
  deploymentConnection,
  deploymentSecretKey,
  type AutoUploadValid,
  type DeploymentServerValid,
} from "@/platform/remoteSettings";
import { workflowSettings } from "@/platform/workflowSettings";
import { choosePath } from "@/platform/choosePath";
import {
  changesViewSelection,
  notifications,
  projectViewSelection,
  toolWindowService,
} from "@/workbench/contributions";
import { chooseItem } from "@/workbench/inputDialogs";
import { confirm } from "@/workbench/messages";
import {
  defaultGroup,
  hasSyncWork,
  initialSyncChoices,
  checkTrackingFolder,
  resolveServer,
  serverLabel,
  summarizeReport,
  targetPaths,
  trackingFolderPath,
  type SyncDirection,
} from "./model";
import { withSsh } from "./ssh";
import { REMOTE_HOST_WINDOW, patchSync, useDeployment } from "./store";
import styles from "./Deployment.module.css";
import { notifyInSync, showDeploymentComparison } from "./windowBridge";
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
async function pickUploadTargets(paths: string[]): Promise<DeploymentServerValid[] | null> {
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
  const picked = await chooseItem({ title: "Upload to", items: [...choices.keys()] });
  return picked === null ? null : (choices.get(picked) ?? null);
}

async function defaultServer(title: string, paths: string[]): Promise<DeploymentServerValid | null> {
  return resolveServer(deployment(), null) ?? pickServer(title, paths);
}

function ReportBody({ report }: { report: TransferReport }) {
  const txt = useTxTemplate();
  const root = projectRoot();
  const shown = report.errors.slice(0, 10);
  return (
    <div className={styles.report}>
      {report.skipped > 0 && <div>{txt(`Skipped: ${report.skipped}`)}</div>}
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
  server: DeploymentServerValid,
) {
  const s = summarizeReport(report, verb, serverLabel(server));
  notifications().notify({
    level: s.level,
    title: s.title.replace("{n}", String(s.params.n)).replace("{server}", s.params.server),
    body: report.errors.length || report.skipped ? <ReportBody report={report} /> : undefined,
    group: GROUP,
    // One per server, so each server of a group reports on its own.
    key: `deployment.${verb}.${server.id}`,
  });
}

function showFailure(title: string, server: DeploymentServerValid, e: unknown) {
  if (isCancelled(e)) return;
  notifications().notify({
    level: "error",
    title: title.replace("{server}", serverLabel(server)),
    body: errorText(e),
    group: GROUP,
    key: `deployment.failure.${server.id}`,
  });
}

async function transfer(direction: "upload" | "download", server: DeploymentServerValid | null, paths: string[]) {
  if (!server) return;
  const coverage = (await serverCoverage(paths))?.find((c) => c.server === server.id);
  if (!coverage) return;
  if (!coverage.paths.length) return notifyNoCoverage(server, coverage.skipped);
  const request = nextRequestId();
  try {
    const report = await withSsh(deploymentSecretKey(server), () =>
      call(
        direction === "upload"
          ? commands.deployUpload(paths, server.id, request)
          : commands.deployDownload(paths, server.id, request),
      ),
    );
    showReport(report, direction, server);
  } catch (e) {
    showFailure(direction === "upload" ? "Cannot upload to {server}" : "Cannot download from {server}", server, e);
  }
}

/** Downloads remote files and folders into local folder `target`, each under its own name
 *  (Remote Host › Download to…, or a drag onto the Project view). */
export async function downloadRemoteInto(server: DeploymentServerValid, paths: string[], target: string) {
  if (!paths.length) return;
  const request = nextRequestId();
  try {
    const report = await withSsh(deploymentSecretKey(server), () =>
      call(commands.remoteDownloadInto(deploymentConnection(server), paths, target, request)),
    );
    showReport(report, "download", server);
  } catch (e) {
    showFailure("Cannot download from {server}", server, e);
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
  try {
    const entries = await withSsh(deploymentSecretKey(server), () =>
      call(commands.deployCompare(path, server.id, false, nextRequestId())),
    );
    const entry = entries.find((item) => item.path === relativePath(root, path) && item.local);
    if (!entry) return notifyNoCoverage(server);
    const preview = await createDeploymentComparison(server, root).preview(entry, new AbortController().signal);
    if (projectRoot() !== root) return;
    if (preview.kind === "text") {
      await executeAction("vcs.openDiff", preview.data);
    } else {
      notifications().notify({
        group: GROUP,
        level: "info",
        title:
          preview.kind === "binary" ? "Binary files cannot be shown as text" : "This file is too large to compare.",
      });
    }
  } catch (error) {
    showFailure("Cannot open comparison for {server}", server, error);
  }
}

/**
 * Sync with Deployed to: its own window on desktop (the browser build keeps the in-page dialog).
 * With a `direction` (Remote Host), the rows are preselected by it and nothing opens when there is
 * nothing to do.
 */
async function openComparison(server: DeploymentServerValid, paths: string[], direction?: SyncDirection) {
  // A direction comes from Remote Host, which compares the tracking folder with the server root.
  const tracked = !!direction;
  if (!isTauri()) {
    const result = await openSync(server, paths, { direction, tracked });
    if (result === "inSync" && direction) notifyInSync(serverLabel(server), direction);
    return;
  }
  try {
    await showDeploymentComparison(server.id, paths, direction, tracked);
  } catch (error) {
    showFailure("Cannot open comparison for {server}", server, error);
  }
}

interface OpenSyncOptions {
  direction?: SyncDirection;
  /**
   * Remote Host sync: compares the server's tracking folder with its whole root instead of its
   * mappings, and closes instead of showing a dialog where no row would change anything.
   */
  tracked?: boolean;
}

/** Compares `paths` with `server` in the Sync dialog; "inSync" when it closed with nothing to do. */
export async function openSync(
  server: DeploymentServerValid,
  paths: string[],
  { direction = "both", tracked = false }: OpenSyncOptions = {},
): Promise<"inSync" | undefined> {
  const coverage = tracked
    ? { paths, skipped: [] }
    : (await serverCoverage(paths))?.find((c) => c.server === server.id);
  if (!coverage) return;
  if (!coverage.paths.length) {
    notifyNoCoverage(server, coverage.skipped);
    return;
  }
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
      direction,
      tracked,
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
        entries.push(...(await call(commands.deployCompare(path, server.id, tracked, request))));
      }
      return entries;
    });
    const entries = [...new Map(groups.map((entry) => [entry.path, entry])).values()];
    if (useDeployment.getState().sync?.request !== request) return;
    const choices = initialSyncChoices(entries, direction);
    if (tracked && !hasSyncWork(choices)) {
      useDeployment.setState({ sync: null });
      return "inSync";
    }
    patchSync({ entries, choices, request: null });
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
      call(commands.deploySync(steps, server.id, sync.tracked, request)),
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
            call(commands.deployCompare(`${root.replace(/\/$/, "")}/${step.path}`, server.id, sync.tracked, request)),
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
  try {
    const info = await call(commands.deployInfo(path, null));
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

function notifyNoTrackingFolder(server: DeploymentServerValid) {
  notifications().notify({
    level: "warning",
    title: txTemplate(`Set a tracking folder for ${serverLabel(server)} to sync with it`),
    group: GROUP,
    key: `deployment.noTrackingFolder.${server.id}`,
    actions: [
      { label: "Set Tracking Folder…", run: () => void executeAction("deployment.setTrackingFolder", server.id) },
    ],
  });
}

/** Sync from the Remote Host tool window: `serverId`'s tracking folder against its whole root. */
async function syncFromRemoteHost(serverId: string, direction: SyncDirection) {
  const server = deployment().servers.find((s) => s.id === serverId);
  if (!server) return notifyNoServers();
  const root = projectRoot();
  const folder = deployment().trackingFolders[serverId];
  if (!root) return;
  if (folder === undefined) return notifyNoTrackingFolder(server);
  await openComparison(server, [trackingFolderPath(root, folder)], direction);
}

/** Asks for the project folder that mirrors `serverId`'s whole root, and saves it. */
async function setTrackingFolder(serverId: string) {
  const settings = deployment();
  const server = settings.servers.find((s) => s.id === serverId);
  const root = projectRoot();
  if (!server || !root) return;
  const current = settings.trackingFolders[serverId];
  const picked = await choosePath({
    directory: true,
    title: txTemplate(`Tracking Folder for ${serverLabel(server)}`),
    defaultPath: current === undefined ? root : trackingFolderPath(root, current),
  });
  if (typeof picked !== "string") return;
  const ids = settings.servers.map((s) => s.id);
  const check = checkTrackingFolder(picked, root, serverId, settings.trackingFolders, ids);
  if ("problem" in check) {
    const other = check.problem === "overlap" ? settings.servers.find((s) => s.id === check.server) : null;
    notifications().notify({
      level: "error",
      title: other
        ? txTemplate(`The folder overlaps the tracking folder of ${serverLabel(other)}`)
        : "Choose the project folder or a folder inside it",
      body: other ? "A tracking folder cannot contain, or be inside, another server's tracking folder." : undefined,
      group: GROUP,
      key: "deployment.trackingFolder",
    });
    return;
  }
  // Drop folders of servers that no longer exist while saving.
  const folders = Object.fromEntries(Object.entries(settings.trackingFolders).filter(([id]) => ids.includes(id)));
  try {
    const next = await call(
      commands.settingsSet(
        "project",
        "deployment.trackingFolders",
        JSON.stringify({ ...folders, [serverId]: check.folder }),
      ),
    );
    useProject.setState({ settings: next });
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot set the tracking folder",
      body: errorText(e),
      group: GROUP,
    });
  }
}

/** The Remote Host's server: the one passed, else the one it shows. */
const remoteHostServer = (arg: unknown) =>
  (typeof arg === "string" && arg) ||
  useDeployment.getState().remoteServer ||
  resolveServer(deployment(), null)?.id ||
  deployment().servers[0]?.id ||
  null;

const runRemoteHostSync = (direction: SyncDirection) => (c: { arg?: unknown }) => {
  const server = remoteHostServer(c.arg);
  if (!server) return notifyNoServers();
  void syncFromRemoteHost(server, direction);
};

/** Runs `fn` with the targets, or explains how to pick some. */
const withTargets = (fn: (paths: string[]) => unknown) => (c: { arg?: unknown }) => {
  const paths = actionTargets(c.arg);
  if (!paths.length) return notifyNoTargets();
  void fn(paths);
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
        const server = value && resolveServer(deployment(), value.server);
        if (server && value?.target && Array.isArray(value.paths))
          await (await import("./remoteHost")).uploadLocalInto(server, value.paths, value.target);
      },
    },
    {
      id: "deployment.uploadFiles",
      title: "Upload Files…",
      category: CATEGORY,
      hidden: true,
      run: async ({ arg }) => {
        const value = arg as { server: string; target: string } | undefined;
        const server = value && resolveServer(deployment(), value.server);
        if (server && value?.target) await (await import("./remoteHost")).chooseUploadFiles(server, value.target);
      },
    },
    {
      id: "deployment.uploadFolder",
      title: "Upload Folder…",
      category: CATEGORY,
      hidden: true,
      run: async ({ arg }) => {
        const value = arg as { server: string; target: string } | undefined;
        const server = value && resolveServer(deployment(), value.server);
        if (server && value?.target) await (await import("./remoteHost")).chooseUploadFolder(server, value.target);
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
      run: withTargets(async (paths) => {
        // The default server group: each of its servers in turn, as Upload to… on the group does.
        const group = defaultGroup(deployment());
        if (group) {
          // oxlint-disable-next-line no-await-in-loop -- group servers upload in turn, as Upload to… does; each transfer reports its own result.
          for (const server of group.servers) await transfer("upload", server, paths);
          return;
        }
        await transfer("upload", await defaultServer("Upload to", paths), paths);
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
      run: withTargets(async (paths) => {
        // A group uploads to each server in turn; each reports on its own, and a failure doesn't stop the rest.
        // oxlint-disable-next-line no-await-in-loop -- chosen servers upload in turn so each reports independently; a failure must not stop the rest.
        for (const server of (await pickUploadTargets(paths)) ?? []) await transfer("upload", server, paths);
      }),
    },
    {
      id: "deployment.downloadRemoteInto",
      title: "Download Remote Files Into Folder",
      category: CATEGORY,
      hidden: true,
      description: "Download Remote Host files into a local folder (arg: { server, paths, target })",
      run: async ({ arg }) => {
        const a = arg as { server: string; paths: string[]; target: string } | undefined;
        const server = a && resolveServer(deployment(), a.server);
        if (server) await downloadRemoteInto(server, a.paths, a.target);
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
      id: "deployment.setTrackingFolder",
      title: "Set Tracking Folder…",
      description: "Choose the project folder that mirrors the Remote Host server's whole root",
      category: CATEGORY,
      icon: "folder",
      when,
      keywords: ["deploy", "sftp", "remote host", "tracking folder", "synchronize"],
      run: (c) => {
        const server = remoteHostServer(c.arg);
        if (!server) return notifyNoServers();
        void setTrackingFolder(server);
      },
    },
    {
      id: "deployment.syncWithLocal",
      title: "Sync with Local…",
      description: "Compare the Remote Host server with its tracking folder and synchronize them",
      category: CATEGORY,
      icon: "diff",
      when,
      keywords: ["deploy", "sftp", "remote host", "compare", "synchronize"],
      run: runRemoteHostSync("both"),
    },
    {
      id: "deployment.syncLocalFromRemote",
      title: "Local from Remote",
      description:
        "Download every file that is missing or different in the tracking folder from the Remote Host server",
      category: CATEGORY,
      icon: "download",
      when,
      keywords: ["deploy", "sftp", "remote host", "synchronize", "download", "mirror"],
      run: runRemoteHostSync("download"),
    },
    {
      id: "deployment.syncRemoteFromLocal",
      title: "Remote from Local",
      description: "Upload every file of the tracking folder that is missing or different on the Remote Host server",
      category: CATEGORY,
      icon: "export",
      when,
      keywords: ["deploy", "sftp", "remote host", "synchronize", "upload", "mirror"],
      run: runRemoteHostSync("upload"),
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
      run: () => setAutoUpload(autoUploadOn() ? "never" : "always"),
    },
    {
      id: "deployment.browseRemoteHost",
      title: "Browse Remote Host",
      description: "Show the files of a deployment server in the Remote Host tool window",
      category: CATEGORY,
      icon: "web",
      when,
      keywords: ["deploy", "sftp", "remote host", "server files"],
      run: () => toolWindowService().show(REMOTE_HOST_WINDOW, true),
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
