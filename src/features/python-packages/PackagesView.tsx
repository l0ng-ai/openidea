/**
 * Python Packages tool window: the packages of the project's interpreter, a PyPI project
 * looked up by exact name, and install / upgrade / uninstall through pip or uv.
 */
import { Channel } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState, type MouseEvent } from "react";
import { useMarkupHtml } from "@/editor/lsp/markdown";
import { executeAction, getAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { call, commands, isCancelled, nextRequestId, type PypiPackage, type PythonPackage } from "@/platform/ipc";
import { choosePath } from "@/platform/choosePath";
import { openExternalUrl } from "@/platform/openUrl";
import { dirname, useProject } from "@/platform/project";
import { usePythonPackages } from "@/platform/pythonPackages";
import {
  Button,
  Checkbox,
  Dialog,
  EmptyState,
  Icon,
  IconButton,
  Input,
  List,
  Select,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  showContextMenu,
  T,
} from "@/ui";
import { editorService } from "@/workbench/contributions";
import {
  diskRequirement,
  isArchive,
  isPackageName,
  isVcsUrl,
  listRows,
  normalize,
  requirementOf,
  rowKey,
  vcsRequirement,
  withoutMedia,
  isPypiPage,
  type Row,
} from "./model";
import styles from "./PythonPackages.module.css";

type Op = "install" | "upgrade" | "uninstall";

interface Job {
  op: Op;
  target: string;
  cancel: () => void;
}

const message = (e: unknown) => String((e as Error)?.message ?? e);

/** The folder of the active editor's file, which picks the interpreter as runs do. */
function useActiveFolder() {
  const folder = () => {
    const path = editorService().activePath();
    return path ? dirname(path) : null;
  };
  const [current, setCurrent] = useState(folder);
  useEffect(() => editorService().onActiveInputChange?.(() => setCurrent(folder())), []);
  return current;
}

/**
 * The interpreter whose packages are listed: the one runs and the Python Console use for the
 * active file (in a workspace, its member's virtualenv). A run target's (`container`) is read-only.
 */
function useInterpreter() {
  const root = useProject((s) => s.project?.root ?? null);
  const setting = useProject((s) => s.settings?.languages?.python?.interpreter ?? "");
  const near = useActiveFolder();
  const container = setting.trim().startsWith("target:");
  const base = `${root}\n${setting}`;
  const key = `${base}\n${near}`;
  const [local, setLocal] = useState<{ base: string; key: string; python: string | null } | null>(null);
  const [snapshot, setSnapshot] = useState<{
    key: string;
    packages: PythonPackage[];
    updating: boolean;
    error: string | null;
  } | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!root || !container) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      call(commands.sdkContainerPython()).then(
        (info) => {
          if (!live) return;
          setSnapshot({ key: base, packages: info?.packages ?? [], updating: !!info?.updating, error: null });
          if (info?.updating) timer = setTimeout(load, 2000);
        },
        (e: unknown) => live && setSnapshot({ key: base, packages: [], updating: false, error: message(e) }),
      );
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [root, container, base, tick]);
  useEffect(() => {
    if (!root || container) return;
    let live = true;
    call(commands.sdkPythonEffective(near)).then(
      (python) => live && setLocal({ base, key, python }),
      () => live && setLocal({ base, key, python: null }),
    );
    return () => {
      live = false;
    };
  }, [root, container, base, key, near, tick]);
  const current = !container && local?.base === base ? local : null;
  return {
    root,
    container,
    // While another folder's interpreter is being resolved, the one already shown stays.
    python: current ? current.python : null,
    snapshot: container && snapshot?.key === base ? snapshot : null,
    resolved: container ? snapshot?.key === base : !!current && (current.key === key || current.python !== null),
    retry: () => setTick((t) => t + 1),
  };
}

/** A package index other than PyPI configured for `python`'s pip or uv; `undefined` until known. */
function useCustomIndex(python: string | null) {
  const [state, setState] = useState<{ python: string; index: string | null } | null>(null);
  useEffect(() => {
    if (!python) return;
    let live = true;
    const request = nextRequestId();
    call(commands.sdkPythonPackageIndex(python, request)).then(
      (index) => live && setState({ python, index }),
      // Unknown counts as custom: names stay on this machine.
      () => live && setState({ python, index: "" }),
    );
    return () => {
      live = false;
      void commands.cancelRequest(request);
    };
  }, [python]);
  return python && state?.python === python ? state.index : undefined;
}

/** PyPI projects looked up this session, by normalised name; `null` when PyPI has none. */
const pypiCache = new Map<string, PypiPackage | null>();

/** The PyPI project named exactly `name`, asked `delay` ms after the name last changed. */
function usePypi(name: string | null, delay: number) {
  const [state, setState] = useState<{ name: string; error: string } | null>(null);
  const [, setDone] = useState(0);
  const [tick, setTick] = useState(0);
  const cached = name ? pypiCache.get(normalize(name)) : undefined;
  useEffect(() => {
    if (!name || pypiCache.has(normalize(name))) return;
    let live = true;
    let running = false;
    const request = nextRequestId();
    const timer = setTimeout(() => {
      running = true;
      call(commands.pypiPackage(name, request))
        .then(
          (found) => {
            pypiCache.set(normalize(name), found);
            if (live) setDone((n) => n + 1);
          },
          (e: unknown) => live && !isCancelled(e) && setState({ name, error: message(e) }),
        )
        .finally(() => (running = false));
    }, delay);
    return () => {
      live = false;
      clearTimeout(timer);
      if (running) void commands.cancelRequest(request);
    };
  }, [name, delay, tick]);
  const error = name && cached === undefined && state?.name === name ? state.error : null;
  return {
    found: cached ?? null,
    error,
    loading: !!name && cached === undefined && !error,
    retry: () => {
      setState(null);
      setTick((t) => t + 1);
    },
  };
}

/**
 * PyPI project names containing `query`. The first search downloads PyPI's name list, which
 * takes a while: `slow` tells the two apart.
 */
function useNames(query: string | null) {
  const [state, setState] = useState<{ query: string; names: string[]; failed: boolean } | null>(null);
  const [slow, setSlow] = useState<string | null>(null);
  useEffect(() => {
    if (!query) return;
    let live = true;
    let running = false;
    const request = nextRequestId();
    const timer = setTimeout(() => {
      running = true;
      call(commands.pypiSearch(query, request))
        .then(
          (names) => live && setState({ query, names, failed: false }),
          (e: unknown) => live && !isCancelled(e) && setState({ query, names: [], failed: true }),
        )
        .finally(() => (running = false));
    }, 300);
    const slowTimer = setTimeout(() => live && setSlow(query), 1800);
    return () => {
      live = false;
      clearTimeout(timer);
      clearTimeout(slowTimer);
      if (running) void commands.cancelRequest(request);
    };
  }, [query]);
  const current = query && state?.query === query ? state : null;
  return {
    names: current?.names ?? NO_NAMES,
    failed: !!current?.failed,
    loading: !!query && !current,
    downloading: !!query && !current && slow === query,
  };
}

const NO_NAMES: string[] = [];

/** PyPI matches listed; the backend sends one more, to tell when there are others. */
const SHOWN_NAMES = 50;

export function PackagesView() {
  const tx = useTx();
  const { root, container, python, snapshot, resolved, retry } = useInterpreter();
  const local = usePythonPackages(python);
  const customIndex = useCustomIndex(python);
  // Names go to pypi.org on their own only when installing uses PyPI too.
  const auto = customIndex === null;
  const [asked, setAsked] = useState<string | null>(null);
  const [detailsOf, setDetailsOf] = useState<string | null>(null);
  const packages = container ? snapshot?.packages : local.packages;
  const error = container ? snapshot?.error : local.error;
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [jobError, setJobError] = useState<string | null>(null);
  const [installFrom, setInstallFrom] = useState<Source | null>(null);

  const name = query.trim();
  const searchable = !container && isPackageName(name);
  const search = usePypi(searchable && (auto || asked === name) ? name : null, 300);
  // Searching the local copy of PyPI's name list sends nothing, but with another index its
  // results wait for the same click: a public namesake of a private package is one of them.
  const names = useNames(!container && name.length >= 2 && (auto || asked === name) ? name : null);
  const rows = useMemo(
    () => listRows(packages ?? [], local.newer, search.found, names.names.slice(0, SHOWN_NAMES), query),
    [packages, local.newer, search.found, names.names, query],
  );
  // By name, so a package stays selected when installing it moves it out of the PyPI section.
  const active = rows.findIndex((r) => r.kind !== "section" && normalize(r.name) === selected);
  const row = rows[active];
  const picked = row && row.kind !== "section" ? row : null;
  // The search already asked PyPI about the package it found.
  const fromSearch = !!picked && !!search.found && normalize(search.found.name) === normalize(picked.name);
  // An installed package's name is sent to PyPI only when asked for: it may be a private one.
  const wanted = !!picked && (picked.kind === "pypi" || detailsOf === normalize(picked.name));
  const details = usePypi(picked && !container && !fromSearch && wanted ? picked.name : null, 200);
  const info = fromSearch ? search : details;

  const run = (op: Op, requirement: string, editable = false) => {
    if (!python || job) return;
    const request = nextRequestId();
    const channel = new Channel<string>();
    channel.onmessage = (line) => setLog((l) => [...l.slice(-400), line]);
    setLog([]);
    setJobError(null);
    setJob({ op, target: requirement, cancel: () => void commands.cancelRequest(request) });
    call(commands.sdkPythonPip(python, requirement, op === "uninstall", op === "upgrade", editable, request, channel))
      .then(() => {
        // Installed packages also change the interpreter's external libraries.
        if (getAction("libraries.reload")) void executeAction("libraries.reload");
      })
      .catch((e: unknown) => setJobError(isCancelled(e) ? null : message(e)))
      .finally(() => {
        setJob(null);
        // A failed or cancelled run can still have installed some of the packages.
        local.reload();
      });
  };

  if (resolved && !container && !python) {
    return (
      <EmptyState
        title="No Python interpreter"
        actions={
          <>
            <Button onClick={() => void executeAction("python.interpreterSettings")}>
              <T>Interpreter Settings…</T>
            </Button>
            <Button onClick={retry}>
              <T>Retry</T>
            </Button>
          </>
        }
      >
        <T>Select an interpreter for this project to manage its packages.</T>
      </EmptyState>
    );
  }

  const loading = !resolved || local.loading || !!snapshot?.updating;
  const searching = search.loading || names.loading;
  return (
    <SplitGroup orientation="horizontal" id="python-packages-split" storageKey="openidea.pythonPackages.split">
      <SplitPanel id="list" minSize={220} defaultSize="35%" className={styles.listPane}>
        <div className={styles.toolbar}>
          <Input
            className={styles.search}
            value={query}
            placeholder="Search installed packages or type a PyPI package name"
            aria-label="Search packages"
            onChange={(e) => setQuery(e.target.value)}
          />
          <IconButton
            icon="refresh"
            size="small"
            title="Reload List of Packages"
            disabled={loading || !!job}
            onClick={container ? retry : local.reload}
          />
          {!container && (
            <IconButton
              icon="plus"
              size="small"
              title="Install from Version Control or Disk"
              disabled={!python || !!job}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                showContextMenu({ x: r.left, y: r.bottom + 2 }, [
                  { label: "Install from Version Control…", run: () => setInstallFrom("vcs") },
                  { label: "Install from Disk…", run: () => setInstallFrom("disk") },
                ]);
              }}
            />
          )}
          {python && (
            <span className={styles.interpreter} title={python}>
              {relativeTo(root, python)}
            </span>
          )}
          {(loading || local.checking || searching) && (
            <Spinner
              size={14}
              label={tx(loading ? "Loading packages" : searching ? "Searching PyPI" : "Checking for newer versions")}
            />
          )}
        </div>
        {error ? (
          <div className={styles.error} role="alert">
            {error}
          </div>
        ) : (
          <List<Row>
            items={rows}
            getKey={rowKey}
            isSection={(r) => r.kind === "section"}
            activeIndex={active}
            onActiveChange={(i) => {
              const r = rows[i];
              setSelected(r && r.kind !== "section" ? normalize(r.name) : null);
            }}
            onContextMenu={(r, _i, e) => {
              // PyCharm's package context menu: the row's install, upgrade and uninstall actions.
              if (r.kind === "section" || container) return;
              e.preventDefault();
              setSelected(normalize(r.name));
              const busy = !python || !!job || loading;
              showContextMenu(
                e,
                r.kind === "installed"
                  ? [
                      ...(r.latest
                        ? [{ label: tx`Upgrade to ${r.latest}`, disabled: busy, run: () => run("upgrade", r.name) }]
                        : []),
                      { label: tx("Uninstall"), disabled: busy, run: () => run("uninstall", r.name) },
                    ]
                  : [{ label: tx("Install"), disabled: busy, run: () => run("install", r.name) }],
              );
            }}
            aria-label={tx("Python packages")}
            className={styles.list}
            empty={
              !search.error && (
                <span>
                  {loading ? (
                    <T>Loading packages…</T>
                  ) : searching ? (
                    <T>Searching PyPI…</T>
                  ) : name ? (
                    <T>No packages match</T>
                  ) : (
                    <T>No packages installed</T>
                  )}
                </span>
              )
            }
            renderSection={(r) => (r.kind === "section" && r.id === "installed" ? <T>Installed</T> : "PyPI")}
            renderItem={(r) =>
              r.kind === "section" ? null : (
                <span className={styles.row}>
                  <span className={styles.name}>{r.name}</span>
                  {r.kind === "installed" && <span className={styles.version}>{r.version}</span>}
                  {r.latest && (
                    <span
                      className={r.kind === "installed" ? styles.upgradable : styles.version}
                      title={r.kind === "installed" ? tx`Upgrade available: ${r.latest}` : undefined}
                    >
                      {r.kind === "installed" && <Icon name="arrow-up" size={12} />}
                      {r.latest}
                    </span>
                  )}
                </span>
              )
            }
          />
        )}
        {local.checkFailed && (
          <div className={styles.note}>
            <T>Could not check for newer versions of the packages.</T>
          </div>
        )}
        {searchable && !auto && customIndex !== undefined && asked !== name && (
          <div className={styles.note}>
            <span>
              <T>Installing uses another package index, so names are not sent to PyPI on their own.</T>
            </span>{" "}
            <Button size="small" variant="ghost" onClick={() => setAsked(name)}>
              {tx`Search PyPI for ${name}`}
            </Button>
          </div>
        )}
        {search.error && (
          <div className={styles.note} role="alert">
            <span>
              <T>Could not load package information from PyPI.</T>
            </span>{" "}
            <Button size="small" variant="ghost" onClick={search.retry}>
              <T>Retry</T>
            </Button>
          </div>
        )}
        {names.names.length > SHOWN_NAMES && (
          <div className={styles.note}>
            <T>Only the first 50 PyPI matches are listed. Type more of the name to narrow them.</T>
          </div>
        )}
        {names.downloading && (
          <div className={styles.note}>
            <T>Downloading the list of PyPI package names…</T>
          </div>
        )}
        {names.failed && (
          <div className={styles.note}>
            <T>Could not load the list of PyPI package names. Type a package's exact name to look it up.</T>
          </div>
        )}
      </SplitPanel>
      <SplitHandle />
      <SplitPanel id="details" minSize={260} className={styles.detailsPane}>
        {picked ? (
          <Details
            key={rowKey(picked)}
            row={picked}
            info={info}
            asked={wanted || fromSearch}
            onAsk={() => setDetailsOf(normalize(picked.name))}
            readOnly={container}
            busy={!!job || loading}
            run={run}
          />
        ) : (
          <EmptyState>
            <T>Select a package to see its versions.</T>
          </EmptyState>
        )}
        {container && (
          <div className={styles.note}>
            <T>Packages come from the container image and are read-only here.</T>
          </div>
        )}
        {job && (
          <div className={styles.status}>
            <Spinner size={14} label={tx("Working")} />
            <span>
              {job.op === "install" ? tx("Installing") : job.op === "upgrade" ? tx("Upgrading") : tx("Uninstalling")}{" "}
              {job.target}…
            </span>
            <Button size="small" variant="ghost" onClick={job.cancel}>
              <T>Cancel</T>
            </Button>
          </div>
        )}
        {jobError && (
          <div className={styles.error} role="alert">
            {jobError}
          </div>
        )}
        {log.length > 0 && (
          <pre className={styles.log} aria-label={tx("pip output")} tabIndex={0}>
            {log.join("\n")}
          </pre>
        )}
      </SplitPanel>
      {installFrom && (
        <InstallFromDialog
          source={installFrom}
          onClose={() => setInstallFrom(null)}
          onInstall={(requirement, editable) => {
            setInstallFrom(null);
            run("install", requirement, editable);
          }}
        />
      )}
    </SplitGroup>
  );
}

type Source = "vcs" | "disk";

/**
 * A repository URL or a local directory or archive to install, as PyCharm's Advanced Package
 * Install. Only a local directory can be editable: an editable clone of a repository would go
 * where pip runs, a temporary folder, unless the interpreter is a virtualenv, and uv can't do it.
 */
function InstallFromDialog({
  source,
  onClose,
  onInstall,
}: {
  source: Source;
  onClose: () => void;
  onInstall: (requirement: string, editable: boolean) => void;
}) {
  const tx = useTx();
  const [value, setValue] = useState("");
  const [editable, setEditable] = useState(false);
  const text = value.trim();
  const requirement = source === "vcs" ? vcsRequirement(text) : diskRequirement(text);
  // pip would read a leading `-` as one of its options.
  const valid = !!text && !text.startsWith("-") && (source === "disk" || isVcsUrl(requirement));
  const canEdit = source === "disk" && !isArchive(text);
  const install = () => valid && onInstall(requirement, canEdit && editable);
  return (
    <Dialog
      open
      title={source === "vcs" ? "Install from Version Control" : "Install from Disk"}
      onClose={onClose}
      width={520}
      buttons={[
        { label: tx("Cancel"), role: "cancel" },
        { label: tx("Install"), role: "default", onClick: install, disabled: !valid },
      ]}
    >
      <div className={styles.installFrom}>
        <div className={styles.field}>
          <Input
            autoFocus
            value={value}
            placeholder={
              source === "vcs" ? "git+https://github.com/owner/project.git" : tx("Project directory or archive")
            }
            aria-label={source === "vcs" ? "Repository URL" : "Path"}
            onChange={(e) => {
              setValue(e.target.value);
              // An archive can't be editable; a directory typed after it starts unticked.
              if (isArchive(e.target.value)) setEditable(false);
            }}
            onKeyDown={(e) => e.key === "Enter" && install()}
          />
          {source === "disk" && (
            <Button
              onClick={() =>
                void choosePath({ directory: true, title: tx("Project Directory") }).then(
                  (path) => path && setValue(path),
                )
              }
            >
              <T>Browse</T>
            </Button>
          )}
        </div>
        {source === "disk" && (
          <Checkbox checked={editable} onChange={setEditable} disabled={!canEdit} label="Install as editable (-e)" />
        )}
      </div>
    </Dialog>
  );
}

/** `path` relative to `root` when it is inside it. */
function relativeTo(root: string | null, path: string) {
  const base = root?.replace(/[\\/]+$/, "");
  return base && path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path;
}

function Details({
  row,
  info,
  asked,
  onAsk,
  readOnly,
  busy,
  run,
}: {
  row: Exclude<Row, { kind: "section" }>;
  info: { found: PypiPackage | null; error: string | null; loading: boolean; retry: () => void };
  /** Whether PyPI was asked about this package. */
  asked: boolean;
  onAsk: () => void;
  readOnly: boolean;
  busy: boolean;
  run: (op: Op, requirement: string) => void;
}) {
  const tx = useTx();
  const installed = row.kind === "installed" ? row.version : null;
  const versions = info.found?.versions;
  const [choice, setChoice] = useState<string | null>(null);
  // The installed version, else the newest release; a pre-release only when nothing else exists.
  const preset = installed ?? (info.found?.latest || versions?.[0]) ?? null;
  const version = choice ?? preset;
  const options = useMemo(() => {
    const all = versions ?? [];
    return (version && !all.includes(version) ? [version, ...all] : all).map((v) => ({
      value: v,
      label: v,
      verbatim: true,
    }));
  }, [versions, version]);

  return (
    <div className={styles.details}>
      <div className={styles.title}>
        <span className={styles.packageName}>{row.name}</span>
        <span className={styles.version}>{installed ?? <T>Not installed</T>}</span>
      </div>
      {info.found?.summary && <div className={styles.summary}>{info.found.summary}</div>}
      {!readOnly && !asked && (
        <div>
          <Button size="small" onClick={onAsk}>
            <T>Show PyPI Details</T>
          </Button>
        </div>
      )}
      {asked && info.loading && (
        <div className={styles.note}>
          <T>Loading package information from PyPI…</T>
        </div>
      )}
      {asked && info.error && (
        <div className={styles.note} role="alert">
          <span>
            <T>Could not load package information from PyPI.</T>
          </span>{" "}
          <Button size="small" variant="ghost" onClick={info.retry}>
            <T>Retry</T>
          </Button>
        </div>
      )}
      {!readOnly && asked && !info.loading && !info.error && !info.found && (
        <div className={styles.note}>
          <T>This package is not on PyPI.</T>
        </div>
      )}
      {!readOnly && (
        <div className={styles.actions}>
          {options.length > 0 && version && (
            <Select
              className={styles.versions}
              value={version}
              options={options}
              onChange={setChoice}
              disabled={busy}
              searchable
              aria-label="Version"
            />
          )}
          {installed === null ? (
            <Button
              size="small"
              variant="primary"
              disabled={busy || info.loading}
              // Left at the preset, pip picks the newest release this interpreter can install.
              onClick={() => run("install", requirementOf(row.name, choice))}
            >
              <T>Install</T>
            </Button>
          ) : (
            <>
              <Button
                size="small"
                disabled={busy || !choice || choice === installed}
                onClick={() => run("install", requirementOf(row.name, choice))}
              >
                <T>Install Version</T>
              </Button>
              {row.latest && (
                <Button size="small" variant="primary" disabled={busy} onClick={() => run("upgrade", row.name)}>
                  {tx`Upgrade to ${row.latest}`}
                </Button>
              )}
              <Button size="small" disabled={busy} onClick={() => run("uninstall", row.name)}>
                <T>Uninstall</T>
              </Button>
            </>
          )}
        </div>
      )}
      {asked && info.found && <Docs found={info.found} />}
    </div>
  );
}

/** Links open in the browser; a relative one has nothing to open and must not navigate the app. */
function openLink(e: MouseEvent) {
  const a = (e.target as HTMLElement).closest("a");
  if (!a) return;
  e.preventDefault();
  void openExternalUrl(a.getAttribute("href") ?? "");
}

/**
 * The project's links and its description from PyPI: rendered when Markdown, else as text. Its
 * images come from other sites (badges, GitHub), so they load only when asked for.
 */
function Docs({ found }: { found: PypiPackage }) {
  const tx = useTx();
  const [media, setMedia] = useState(false);
  // Not passive: `withoutMedia` holds the images back until Load Images.
  const html = useMarkupHtml({ kind: "markdown", value: found.markdown ? found.description : "" }, false);
  const shown = useMemo(() => (media ? { html, count: 0 } : withoutMedia(html)), [media, html]);
  const pypi = `https://pypi.org/project/${found.name}/`;
  const links = [{ label: "PyPI", url: pypi }, ...found.links.filter((l) => !isPypiPage(l.url, found.name))];
  return (
    <>
      <nav className={styles.links} aria-label={tx("Project links")} onClick={openLink}>
        {links.map((l) => (
          <a key={l.url} href={l.url} title={l.url}>
            {l.label}
          </a>
        ))}
      </nav>
      {shown.count > 0 && (
        <div className={styles.note}>
          <span>
            <T>Images in the description load from other sites.</T>
          </span>{" "}
          <Button size="small" variant="ghost" onClick={() => setMedia(true)}>
            <T>Load Images</T>
          </Button>
        </div>
      )}
      {found.description.trim() &&
        (found.markdown ? (
          <div
            className={styles.doc}
            role="document"
            aria-label={tx("Package description")}
            onClick={openLink}
            dangerouslySetInnerHTML={{ __html: shown.html }}
          />
        ) : (
          <pre className={styles.plainDoc} aria-label={tx("Package description")}>
            {found.description}
          </pre>
        ))}
    </>
  );
}
