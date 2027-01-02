/**
 * Settings › Python › Dependencies (PyCharm's "Python Interpreter" page): the
 * project interpreter and its packages (pip / uv pip). The interpreter feeds
 * run configurations, basedpyright / pyright (`python.pythonPath`) and the
 * terminal's virtualenv activation. A Docker, Compose or WSL run target can be the
 * interpreter (`target:<id>`): its libraries are a read-only snapshot of the image, or
 * read in place in the WSL distribution.
 */
import { isCancelled } from "@/platform/ipc";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import clsx from "clsx";
import { Button, HighlightedText, Icon, IconButton, Input, Spinner, showContextMenu, T } from "@/ui";
import { TableSpeedSearch, useRowSpeedSearch } from "@/ui/TableSpeedSearch";
import { useProject } from "@/platform/project";
import { usePythonPackages } from "@/platform/pythonPackages";
import { Section, SettingToggle, Toggle } from "../components/Form";
import {
  containerPython,
  effectivePython,
  interpreterTarget,
  pip,
  refreshContainerPython,
  targetChoices,
  useSdks,
  type ContainerPython,
  type PythonPackage,
} from "./api";
import { newRemoteId, validateRunTargets, type RunTargetValid } from "@/platform/remoteSettings";
import { AddInterpreterDialog } from "./AddInterpreterDialog";
import { useAppliedSetting, usePageContext, useSetting } from "../components/context";
import { SdkField, tildify } from "./components";
import { interpreterIcon, sameInterpreterPath, usePythonInterpreters } from "./interpreters";
import styles from "./Sdk.module.css";
import { tx } from "@/platform/i18n";
import { useSettingsPageFocus } from "@/workbench/contributions";

type Op = "install" | "upgrade" | "uninstall";

interface Job {
  op: Op;
  target: string;
  cancel: () => void;
}

export function filterPackages(packages: readonly PythonPackage[], query: string): PythonPackage[] {
  const q = query.trim().toLowerCase();
  return q ? packages.filter((p) => p.name.toLowerCase().includes(q)) : [...packages];
}

/** The snapshot of a run target interpreter; polled while one is being taken. */
function useContainerPython(target: string | null) {
  const [state, setState] = useState<{ target: string; info: ContainerPython | null; error: string | null } | null>(
    null,
  );
  const [tick, setTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    if (!target) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      containerPython()
        .then((info) => {
          if (!live) return;
          setState({ target, info, error: null });
          if (info?.updating) timer = setTimeout(load, 2000);
        })
        .catch((e: unknown) => live && setState({ target, info: null, error: String((e as Error)?.message ?? e) }));
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [target, tick]);
  const refresh = useCallback(() => {
    if (!target) return;
    setRefreshing(true);
    refreshContainerPython()
      .then((info) => setState({ target, info, error: null }))
      .catch((e: unknown) =>
        setState((s) => ({ target, info: s?.info ?? null, error: String((e as Error)?.message ?? e) })),
      )
      .finally(() => {
        setRefreshing(false);
        setTick((t) => t + 1);
      });
  }, [target]);
  const same = !!target && state?.target === target;
  return {
    info: same ? state.info : null,
    error: same ? state.error : null,
    busy: refreshing || (same && !!state.info?.updating),
    loading: !!target && !same,
    refresh,
  };
}

export function PythonInterpreterPage() {
  const [interpreter, setInterpreter] = useSetting<string>("languages.python.interpreter");
  const [activate, setActivate] = useSetting<boolean>("languages.python.activateVirtualenv");
  const { scope } = usePageContext();
  const root = useProject((s) => s.project?.root ?? null);
  const [auto, setAuto] = useState<string | null>(null);
  // Bumped when an environment is created: it may reuse the configured path, whose state changed.
  const [created, setCreated] = useState(0);
  const sdkRevision = useSdks((s) => s.revisions?.python ?? 0);
  // Detected interpreters plus the ones added to (or hidden from) the IDE-wide list.
  const { detected, rows, hidden } = usePythonInterpreters({ withProjects: false });
  const [registered, setRegistered] = useSetting<string[]>("languages.python.interpreters", "global");
  const [hiddenPaths, setHiddenPaths] = useSetting<string[]>("languages.python.hiddenInterpreters", "global");
  const extras = useMemo(
    () =>
      rows
        .filter((row) => !row.invalid && !detected.some((sdk) => sameInterpreterPath(sdk.path, row.path, null)))
        .map((row) => ({
          value: row.path,
          verbatim: true,
          label: row.name,
          detail: tildify(row.path),
          icon: interpreterIcon(row.source),
        })),
    [rows, detected],
  );
  const [rawTargets, setRawTargets] = useSetting<RunTargetValid[] | undefined>("runTargets");
  // A new run target joins the IDE-wide list, where Settings › Run Targets opens; the project
  // keeps inheriting it rather than a copy of the whole list.
  const [globalTargets, setGlobalTargets] = useSetting<RunTargetValid[] | undefined>("runTargets", "global");
  const targets = useMemo(() => targetChoices(validateRunTargets(rawTargets)), [rawTargets]);
  const target = interpreterTarget(interpreter);
  const onWsl = !!target && validateRunTargets(rawTargets).find((t) => t.id === target)?.kind === "wsl";
  const container = useContainerPython(target);

  useEffect(() => {
    let live = true;
    effectivePython()
      .then((p) => live && setAuto(p))
      .catch(() => live && setAuto(null));
    return () => {
      live = false;
    };
  }, [root, created, sdkRevision]);

  // The interpreter runs resolve to: the configured one while it exists, else the fallback.
  // The backend resolves the applied setting, so only that one can be judged here: a choice
  // not applied yet (an environment just created) is not reported missing.
  const applied = useAppliedSetting<string>("languages.python.interpreter");
  const [resolved, setResolved] = useState<{ interpreter: string; path: string | null } | null>(null);
  useEffect(() => {
    if (!applied) return;
    let live = true;
    effectivePython()
      .then((path) => live && setResolved({ interpreter: applied, path }))
      .catch(() => live && setResolved(null));
    return () => {
      live = false;
    };
  }, [root, applied, created, sdkRevision]);
  // A configured interpreter whose executable is gone (PyCharm's "Invalid"): runs fall back.
  const invalid =
    !target &&
    !!interpreter &&
    interpreter === applied &&
    resolved?.interpreter === interpreter &&
    !sameInterpreter(resolved.path, interpreter, root);

  // Without a configured interpreter the project's virtualenv is used (like run configurations).
  const python = target ? null : interpreter || auto;
  const local = usePythonPackages(python);
  const { newer, checking, checkFailed, reload: reloadLocal } = local;
  const { packages, error, loading, reload } = target
    ? {
        packages: container.info?.version ? container.info.packages : null,
        error: container.error,
        loading: container.loading || container.busy,
        reload: container.refresh,
      }
    : local;
  const lastReload = useRef({ sdkRevision, python });
  useEffect(() => {
    const prev = lastReload.current;
    lastReload.current = { sdkRevision, python };
    if (prev.sdkRevision === sdkRevision) return;
    // Only reload local packages when a recreated environment reused the same path;
    // changing to a new path already triggers `usePythonPackages(python)`.
    if (!target && python && prev.python === python) reloadLocal();
  }, [sdkRevision, python, target, reloadLocal]);
  const [selected, setSelected] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [installing, setInstalling] = useState(false);
  const [requirement, setRequirement] = useState("");
  const [job, setJob] = useState<Job | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [jobError, setJobError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // Opened as `python.interpreter#add` (Add New Interpreter… in the status bar popup).
  const { focus, consume } = useSettingsPageFocus();
  useEffect(() => {
    if (focus !== "add") return;
    const frame = requestAnimationFrame(() => {
      consume();
      if (root) setAdding(true);
    });
    return () => cancelAnimationFrame(frame);
  }, [focus, consume, root]);

  const shown = useMemo(() => filterPackages(packages ?? [], query), [packages, query]);

  const run = (op: Op, target: string) => {
    if (!python || job) return;
    setLog([]);
    setJobError(null);
    const s = pip(python, target, op, (line) => setLog((l) => [...l.slice(-400), line]));
    setJob({ op, target, cancel: s.cancel });
    s.promise
      .then(() => {
        if (op === "install") {
          setRequirement("");
          setInstalling(false);
        }
        if (op === "uninstall") setSelected(null);
      })
      .catch((e: unknown) => setJobError(isCancelled(e) ? null : String((e as Error)?.message ?? e)))
      .finally(() => {
        setJob(null);
        // A failed or cancelled run can still have installed some of the packages.
        reload();
      });
  };

  const menu = (e: MouseEvent, pkg: PythonPackage) => {
    e.preventDefault();
    setSelected(pkg.name);
    showContextMenu(e, [
      { label: "Upgrade", icon: "arrow-up", disabled: !!job, run: () => run("upgrade", pkg.name) },
      { label: "Uninstall", icon: "minus", disabled: !!job, run: () => run("uninstall", pkg.name) },
    ]);
  };

  const speed = useRowSpeedSearch(
    shown.map((pkg) => pkg.name),
    {
      index: shown.findIndex((pkg) => pkg.name === selected),
      select: (index) => setSelected(shown[index]!.name),
    },
  );

  const autoDetail = auto ? tildify(auto) : "No virtualenv in the project";
  const current = detected?.find((s) => s.path === python);
  const containerDetail = !target
    ? null
    : container.info?.version
      ? `${container.info.name || target} — Python ${container.info.version}${container.info.image ? ` · ${container.info.image.replace(/^sha256:/, "").slice(0, 12)}` : onWsl && container.info.executable ? ` · ${container.info.executable}` : ""}`
      : container.busy
        ? onWsl
          ? tx("Reading the libraries in WSL…")
          : tx("Copying the libraries from the container…")
        : container.info && !container.info.name
          ? tx("No run target has this id: choose another interpreter.")
          : onWsl
            ? tx("The WSL Python's libraries have not been read yet.")
            : tx("The container's libraries have not been copied yet.");

  return (
    <div className={styles.page}>
      <div className={styles.interpreterRow}>
        <span className={styles.interpreterLabel}>
          <T>Python Interpreter</T>
        </span>
        <SdkField
          kind="python"
          value={interpreter}
          onChange={setInterpreter}
          emptyLabel={auto ? "Project virtualenv (auto-detect)" : "<No interpreter>"}
          emptyDetail={autoDetail}
          browseTitle="Select Python Interpreter"
          aria-label="Python interpreter"
          invalid={invalid}
          extra={[...extras, ...targets]}
          exclude={hidden}
          optionIcon={(sdk) => interpreterIcon(sdk.source)}
        />
        <Button
          size="small"
          onClick={() => setAdding(true)}
          disabled={!root}
          title={root ? undefined : "Open a project first"}
        >
          <T>Add Interpreter…</T>
        </Button>
      </div>
      {containerDetail && (
        <div className={styles.path} title={container.info?.folders.join("\n")}>
          {containerDetail}
        </div>
      )}
      {python && (
        <div className={styles.path} title={python}>
          {current && !invalid ? `${current.name} — ` : ""}
          {tildify(python)}
        </div>
      )}
      {invalid && (
        <div className={clsx(styles.empty, styles.error)} role="alert">
          <T>The configured Python interpreter no longer exists. Choose another interpreter or add a new one.</T>
        </div>
      )}

      <div className={styles.tablePanel}>
        <div className={styles.tableToolbar} role="toolbar" aria-label={tx("Packages")}>
          <IconButton
            icon="plus"
            size="small"
            title="Install"
            disabled={!python || !!job}
            pressed={installing}
            onClick={() => setInstalling((v) => !v)}
          />
          <IconButton
            icon="minus"
            size="small"
            title="Uninstall"
            disabled={!python || !selected || !!job}
            onClick={() => selected && run("uninstall", selected)}
          />
          <IconButton
            icon="arrow-up"
            size="small"
            title="Upgrade"
            disabled={!python || !selected || !!job}
            onClick={() => selected && run("upgrade", selected)}
          />
          <IconButton
            icon="refresh"
            size="small"
            title={target ? "Copy Libraries from the Container Again" : "Reload List of Packages"}
            disabled={(!python && !target) || loading}
            onClick={reload}
          />
          <TableSpeedSearch search={speed} />
          <span className={styles.spacer} />
          {(loading || job || checking) && (
            <Spinner
              size={14}
              label={job ? `${job.op} ${job.target}` : loading ? "Loading packages" : "Checking for newer versions"}
            />
          )}
          <Input
            className={styles.search}
            value={query}
            placeholder="Search packages"
            aria-label="Search packages"
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {installing && (
          <form
            className={styles.installBar}
            onSubmit={(e) => {
              e.preventDefault();
              if (requirement.trim()) run("install", requirement.trim());
            }}
          >
            <Input
              autoFocus
              className={styles.installInput}
              value={requirement}
              placeholder="Package name or requirement, e.g. requests or django==5.1"
              aria-label="Package to install"
              onChange={(e) => setRequirement(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setInstalling(false);
                }
              }}
            />
            <Button type="submit" size="small" variant="primary" disabled={!requirement.trim() || !!job}>
              <T>Install Package</T>
            </Button>
          </form>
        )}
        <div className={styles.tableScroll}>
          <table className={styles.table} aria-label={tx("Installed packages")}>
            <thead>
              <tr>
                <th scope="col">
                  <T>Package</T>
                </th>
                <th scope="col">
                  <T>Version</T>
                </th>
                {!target && (
                  <th scope="col">
                    <T>Latest</T>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {shown.map((p, i) => (
                <tr
                  key={p.name}
                  {...speed.rowProps(i, (e) => {
                    if (!speed.query && (e.key === "Delete" || e.key === "Backspace") && selected) {
                      e.preventDefault();
                      run("uninstall", selected);
                    }
                  })}
                  className={clsx(selected === p.name && styles.selected)}
                  onMouseDown={() => {
                    speed.clear();
                    setSelected(p.name);
                  }}
                  onContextMenu={(e) => (target ? undefined : menu(e, p))}
                >
                  <td>
                    <HighlightedText text={p.name} indices={speed.matches[i] ?? undefined} />
                  </td>
                  <td className={styles.versionCell}>{p.version}</td>
                  {!target && <td className={styles.versionCell}>{latestCell(p, newer)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
          {!python && !target && (
            <div className={styles.empty}>
              <T>No interpreter selected. Choose one above or add a new one.</T>
            </div>
          )}
          {(python || target) && error && !invalid && (
            <div className={clsx(styles.empty, styles.error)} role="alert">
              {error}
            </div>
          )}
          {(python || target) && !error && packages && shown.length === 0 && (
            <div className={styles.empty}>{query ? tx("No packages match") : tx("No packages installed")}</div>
          )}
          {(python || target) && !error && !packages && loading && (
            <div className={styles.empty}>
              <T>Loading packages…</T>
            </div>
          )}
        </div>
      </div>

      {checkFailed && (
        <div className={styles.note}>
          <T>Could not check for newer versions of the packages.</T>
        </div>
      )}
      {target && onWsl && (
        <div className={styles.note}>
          <T>
            Packages come from the Python in WSL and are read-only here. To change them, install them there (for example
            with pip in the distribution), then reload the list.
          </T>
        </div>
      )}
      {target && !onWsl && (
        <div className={styles.note}>
          <T>
            Packages come from the container image and are read-only here. To change them, edit the image or its
            requirements and rebuild it, then copy the libraries again.
          </T>
        </div>
      )}
      {job && (
        <div className={styles.status}>
          <Spinner size={14} label="Working" />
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
        <pre className={styles.log} aria-label={tx("pip output")}>
          {log.join("\n")}
        </pre>
      )}

      <Section title="Terminal">
        <Toggle
          label="Activate virtualenv"
          checked={activate}
          onChange={setActivate}
          hint="New terminal sessions run the interpreter's virtualenv activate script."
        />
      </Section>

      <Section title="Plots">
        <SettingToggle
          k="languages.python.showPlotsInToolWindow"
          label="Show plots in tool window"
          hint="Runs, debug sessions and the Python Console send matplotlib figures to the Plots tool window, unless the run sets MPLBACKEND; a backend in matplotlibrc is overridden. Off: figures open in matplotlib's own window."
        />
      </Section>

      <Section title="Python Console">
        <SettingToggle
          k="languages.python.useIpython"
          label="Use IPython if available"
          hint="Runs the console in IPython when the interpreter has it installed, so magics such as %timeit and IPython's completer work; off: a plain Python interpreter."
        />
      </Section>

      {adding && root && (
        <AddInterpreterDialog
          root={root}
          assignScope={scope}
          onClose={() => setAdding(false)}
          onAdded={(path) => {
            const same = (candidate: string) => sameInterpreterPath(candidate, path, null);
            setHiddenPaths((hiddenPaths ?? []).filter((candidate) => !same(candidate)));
            setRegistered([...(registered ?? []).filter((candidate) => !same(candidate)), path]);
            setInterpreter(path);
            setCreated((n) => n + 1);
            if (!target && path === python) reloadLocal();
            setAdding(false);
          }}
          onAddedTarget={(added) => {
            const id = newRemoteId("target");
            const project = validateRunTargets(rawTargets);
            // The same Python chosen again: its run target already exists.
            const same = project.find(
              (t) => t.kind === "wsl" && t.distro === added.distro && t.python === added.python,
            );
            if (same) {
              setInterpreter(`target:${same.id}`);
              setAdding(false);
              return;
            }
            const target = { ...added, id };
            const global = validateRunTargets(globalTargets);
            // A project with a list of its own (it doesn't inherit the global one) gets it too.
            if (!sameTargets(project, global)) setRawTargets([...project, target]);
            setGlobalTargets([...global, target]);
            setInterpreter(`target:${id}`);
            setAdding(false);
          }}
        />
      )}
    </div>
  );
}

/** The newer release of `pkg`, marked as an upgrade; nothing for a package that is up to date. */
function latestCell(pkg: PythonPackage, newer: Map<string, string> | null) {
  const latest = newer?.get(pkg.name);
  if (!latest || latest === pkg.version) return null;
  return (
    <span className={styles.upgradable} title={tx`Upgrade available: ${latest}`}>
      <Icon name="arrow-up" size={12} />
      {latest}
    </span>
  );
}

/** The same run targets in the same order, whatever order their fields were written in. */
export function sameTargets(a: readonly RunTargetValid[], b: readonly RunTargetValid[]): boolean {
  const canonical = (t: RunTargetValid) => JSON.stringify(t, Object.keys(t).sort());
  return a.length === b.length && a.every((t, i) => canonical(t) === canonical(b[i]!));
}

/** Whether `resolved` (an absolute path from the backend) is the configured `interpreter` setting. */
function sameInterpreter(resolved: string | null, interpreter: string, root: string | null): boolean {
  if (!resolved) return false;
  if (tildify(resolved) === tildify(interpreter)) return true;
  return !!root && resolved === `${root.replace(/[\\/]+$/, "")}/${interpreter}`;
}
