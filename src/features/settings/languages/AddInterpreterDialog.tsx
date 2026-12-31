/**
 * PyCharm's "Add Python Interpreter" (local): generate a new environment with a
 * tool (virtualenv / conda / uv / Poetry / Pipenv / Hatch) or select an existing interpreter.
 * On Windows with WSL, also a Python in a WSL distribution: it becomes a WSL run target.
 */
import { isCancelled } from "@/platform/ipc";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Checkbox, Dialog, IconButton, Input, Menu, type MenuItem, Select, Spinner, type SelectOption, T } from "@/ui";
import { Icon, type IconName } from "@/ui/icons";
import { hatchEnvs, pythonInterpreter, rememberSdk, wslDistros, wslPythons, type Sdk, type VenvTool } from "./api";
import { startCreateVenv } from "./createVenvTask";
import { DEFAULT_RUN_TARGET, type RunTargetValid } from "@/platform/remoteSettings";
import type { Scope } from "../model/staging";
import { choosePath } from "@/platform/choosePath";
import { tildify, useDetected } from "./components";
import styles from "./Sdk.module.css";
import { tx } from "@/platform/i18n";

type Mode = "new" | "existing";

/** Environment types of the left column, in PyCharm's order. */
const KINDS: { tool: VenvTool; label: string; missing: string; icon: IconName }[] = [
  { tool: "venv", label: "Virtualenv Environment", missing: "", icon: "python-venv" },
  { tool: "conda", label: "Conda Environment", missing: "conda is not installed", icon: "python-conda" },
  { tool: "uv", label: "uv Environment", missing: "uv is not installed", icon: "python-uv" },
  { tool: "poetry", label: "Poetry Environment", missing: "Poetry is not installed", icon: "python-poetry" },
  { tool: "pipenv", label: "Pipenv Environment", missing: "Pipenv is not installed", icon: "file-pipenv" },
  { tool: "hatch", label: "Hatch Environment", missing: "Hatch is not installed", icon: "python-hatch" },
];

/**
 * Python versions conda can install, offered even when no local interpreter has them. 3.10 is past
 * its end of life but still pinned by many projects; conda-forge keeps building it.
 */
const CONDA_VERSIONS = ["3.15", "3.14", "3.13", "3.12", "3.11", "3.10"];
/** The default without a local Python: one with wide package support, not the newest release. */
const CONDA_DEFAULT_VERSION = "3.13";

/** Tools that keep the environment in a directory of their own: the location is not asked for. */
const OWN_LOCATION: ReadonlySet<VenvTool> = new Set(["poetry", "pipenv"]);

export function AddInterpreterDialog({
  root,
  assignScope = "project",
  onClose,
  onAdded,
  onAddedTarget,
}: {
  root: string;
  assignScope?: Scope | null;
  onClose: () => void;
  onAdded: (python: string) => void;
  /** A WSL Python was chosen: the run target to add (without an id) and make the interpreter. */
  onAddedTarget?: (target: Omit<RunTargetValid, "id">) => void;
}) {
  const { list, loading } = useDetected("python");
  const [kind, setKind] = useState<VenvTool>("venv");
  // The WSL entry is chosen instead of an environment tool.
  const [wsl, setWsl] = useState(false);
  const [distros, setDistros] = useState<string[]>([]);
  const [distro, setDistro] = useState<string | null>(null);
  const [wslFound, setWslFound] = useState<{ distro: string; pythons: string[] } | null>(null);
  const [wslPython, setWslPython] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("new");
  const bases = useMemo(() => list.filter((s) => !["venv", "pipenv", "hatch"].includes(s.source)), [list]);
  const [base, setBase] = useState<string | null>(null);
  const [location, setLocation] = useState(`${root}/.venv`);
  // Conda keeps named environments in its own envs directory, so only a name is asked for.
  const [envName, setEnvName] = useState(() => root.replaceAll("\\", "/").split("/").filter(Boolean).at(-1) ?? "env");
  const [installPackages, setInstallPackages] = useState(true);
  const [inheritPackages, setInheritPackages] = useState(false);
  const [hatch, setHatch] = useState<{ root: string; names: string[]; error?: string }>();
  const [hatchEnv, setHatchEnv] = useState<string | null>(null);
  const [existing, setExisting] = useState<string | null>(null);
  const [browsed, setBrowsed] = useState<Sdk[]>([]);
  const [browseMenu, setBrowseMenu] = useState(false);
  const browseAnchor = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState<{ cancel: () => void } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ids = { base: useId(), location: useId(), existing: useId(), distro: useId(), wslPython: useId() };

  const wslOffered = !!onAddedTarget;
  useEffect(() => {
    if (!wslOffered) return;
    let live = true;
    // Without distributions the WSL entry is hidden: say why when listing them failed.
    wslDistros()
      .then((found) => live && setDistros(found))
      .catch(
        (e: unknown) => live && setError(tx`WSL distributions could not be listed: ${(e as Error)?.message ?? e}`),
      );
    return () => {
      live = false;
    };
  }, [wslOffered]);
  const distroValue = distro ?? distros[0] ?? null;
  useEffect(() => {
    if (!wsl || !distroValue) return;
    let live = true;
    wslPythons(distroValue)
      .then((pythons) => live && setWslFound({ distro: distroValue, pythons }))
      .catch((e: unknown) => {
        if (!live) return;
        setWslFound({ distro: distroValue, pythons: [] });
        setError(String((e as Error)?.message ?? e));
      });
    return () => {
      live = false;
    };
  }, [wsl, distroValue]);
  const wslPythonsFound = wslFound?.distro === distroValue ? wslFound.pythons : null;
  const wslPythonValue = (wslPython ?? wslPythonsFound?.[0] ?? "").trim();

  const toOption = (s: { path: string; name: string }): SelectOption => ({
    value: s.path,
    label: s.name,
    detail: tildify(s.path),
  });
  // conda installs a fresh Python of the base's version: offer versions, not environments to copy.
  // A version no local interpreter has is passed as it is (`3.12`); conda downloads it.
  const versionOptions = (() => {
    const seen = new Map<string, SelectOption>();
    for (const s of bases) {
      const short = s.version?.split(".").slice(0, 2).join(".");
      if (short && !seen.has(short)) seen.set(short, { value: s.path, label: tx`Python ${short}` });
    }
    for (const short of CONDA_VERSIONS) {
      if (!seen.has(short)) seen.set(short, { value: short, label: tx`Python ${short}` });
    }
    return [...seen.values()].sort((a, b) => b.label.localeCompare(a.label, undefined, { numeric: true }));
  })();
  // A base picked with Browse… joins the list, so the field shows it (detection may have found none).
  const baseOptions =
    kind === "conda"
      ? versionOptions
      : [
          ...(base && !bases.some((s) => s.path === base) ? [{ value: base, label: tildify(base) }] : []),
          ...bases.map(toOption),
        ];
  // The newest local version by default, as before; CONDA_DEFAULT_VERSION when nothing is installed.
  // None while detecting, so the default doesn't change under the user once interpreters arrive.
  const condaDefault = loading
    ? undefined
    : ((versionOptions.find((o) => !CONDA_VERSIONS.includes(o.value as string))?.value as string | undefined) ??
      CONDA_DEFAULT_VERSION);
  const baseValue = base ?? (kind === "conda" ? condaDefault : bases[0]?.path) ?? null;
  const existingOptions = [...browsed, ...list.filter((s) => !browsed.some((b) => b.path === s.path))].map((s) => ({
    value: s.path,
    label: `${s.name} — ${tildify(s.path)}`,
  }));

  const checkExisting = (path: string, onResolved: (sdk: Sdk) => void) => {
    setError(null);
    let cancelled = false;
    setBusy({
      cancel: () => {
        cancelled = true;
        setBusy(null);
      },
    });
    void pythonInterpreter(path)
      .then((sdk) => {
        if (cancelled) return;
        if (!sdk) {
          setError(tx("Cannot run this Python interpreter. Select a working Python executable or virtualenv folder."));
          return;
        }
        onResolved(sdk);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(String((e as Error)?.message ?? e));
      })
      .finally(() => {
        if (!cancelled) setBusy(null);
      });
  };

  const browseExisting = async (directory: boolean) => {
    const p = await choosePath(
      directory
        ? { directory: true, title: "Select Python Environment Folder", defaultPath: root, keepLinks: true }
        : { directory: false, title: "Select Python Interpreter", defaultPath: root, keepLinks: true },
    );
    if (p)
      checkExisting(p, (sdk) => {
        setBrowsed((current) => [sdk, ...current.filter((s) => s.path !== sdk.path)]);
        setExisting(sdk.path);
      });
  };
  const browseItems: MenuItem[] = [
    { label: "Python Executable…", icon: "file-python", run: () => void browseExisting(false) },
    { label: "Virtualenv Folder…", icon: "folder-open", run: () => void browseExisting(true) },
  ];

  useEffect(() => {
    let live = true;
    const job = hatchEnvs();
    void job.promise
      .then((names) => live && setHatch({ root, names }))
      .catch((e: unknown) => {
        if (live && !isCancelled(e)) setHatch({ root, names: [], error: String((e as Error)?.message ?? e) });
      })
      .finally(() => {
        live = false;
      });
    return () => {
      if (live) job.cancel();
      live = false;
    };
  }, [root]);
  const hatchForRoot = hatch?.root === root ? hatch : undefined;
  const hatchNames = hatchForRoot?.names ?? [];
  const hatchEnvValue = hatchEnv && hatchNames.includes(hatchEnv) ? hatchEnv : (hatchNames[0] ?? null);
  const hatchTarget = hatchEnvValue ? `${root}/${hatchEnvValue}` : "";
  const formError = error ?? (kind === "hatch" && mode === "new" ? hatchForRoot?.error : undefined);

  // Poetry and pipenv work on the project itself; the location is only shown, as a hint.
  const shownLocation = OWN_LOCATION.has(kind) ? `${root}/.venv` : location;
  const target = (kind === "conda" ? envName : kind === "hatch" ? hatchTarget : shownLocation).trim();
  const ok = () => {
    if (busy) return;
    setError(null);
    if (wsl) {
      // Run with `wsl.exe --exec`: no shell expands `~`, and a relative path has no folder to start from.
      // A Windows path (`C:\venv\python.exe`) is this machine's, not the distribution's. A bare
      // name (`python3`) is looked up on the distribution's `PATH`.
      const windowsPath = /^[A-Za-z]:|\\/.test(wslPythonValue);
      if (windowsPath || (wslPythonValue.includes("/") && !wslPythonValue.startsWith("/"))) {
        setError(tx("Type the absolute path of the Python in WSL, such as /home/me/.venv/bin/python."));
        return;
      }
      if (distroValue && wslPythonValue && onAddedTarget)
        onAddedTarget({
          ...DEFAULT_RUN_TARGET,
          kind: "wsl",
          name: `WSL ${distroValue}`,
          distro: distroValue,
          python: wslPythonValue,
        });
      return;
    }
    if (mode === "existing") {
      if (existing)
        checkExisting(existing, (sdk) => {
          const detected = list.find((known) => known.source === "hatch" && known.path === sdk.path);
          rememberSdk("python", detected ?? sdk);
          onAdded(sdk.path);
        });
      return;
    }
    if (!baseValue || !target) return;
    const inherit = (kind === "venv" || kind === "uv") && inheritPackages;
    startCreateVenv({
      tool: kind,
      base: baseValue,
      location: target,
      installPackages: kind === "pipenv" && installPackages,
      inheritPackages: inherit,
      root,
      assignScope,
    });
    onClose();
  };

  const canOk =
    !busy && (wsl ? !!distroValue && !!wslPythonValue : mode === "new" ? !!baseValue && !!target : !!existing?.trim());
  const note = {
    venv: inheritPackages
      ? tx(
          "Runs “<base> -m venv --system-site-packages <location>”; the new interpreter becomes the project interpreter.",
        )
      : tx("Runs “<base> -m venv <location>”; the new interpreter becomes the project interpreter."),
    conda: tx(
      "Runs “conda create -n <name> python=<version>”: a new environment with only Python in it, in conda's envs directory; the new interpreter becomes the project interpreter.",
    ),
    uv: inheritPackages
      ? tx(
          "Runs “uv venv <location> --python <base> --system-site-packages”; the new interpreter becomes the project interpreter.",
        )
      : tx("Runs “uv venv <location> --python <base>”; the new interpreter becomes the project interpreter."),
    poetry: tx(
      "Runs “poetry env use <base>” in the project; poetry keeps the environment under its own cache directory.",
    ),
    pipenv: tx(
      "Runs “pipenv --python <base>” in the project, which writes a Pipfile (from requirements.txt if there is one) when the project has none. Pipenv chooses where to store the environment and reuses an existing one.",
    ),
    hatch: tx("Runs “hatch env create <environment>” in the project. Hatch decides where to store the environment."),
  }[kind];

  const wslForm = (
    <>
      <label htmlFor={ids.distro}>
        <T>Distribution:</T>
      </label>
      <Select
        id={ids.distro}
        value={distroValue}
        options={distros.map((d) => ({ value: d, label: d, verbatim: true }))}
        onChange={(d) => {
          setDistro(d);
          setWslPython(null);
          setError(null);
        }}
        aria-label={tx("WSL distribution")}
      />
      <label htmlFor={ids.wslPython}>
        <T>Python interpreter:</T>
      </label>
      <Input
        id={ids.wslPython}
        list={`${ids.wslPython}-found`}
        value={wslPython ?? ""}
        placeholder={wslPythonsFound ? (wslPythonsFound[0] ?? "python3") : tx("Looking for Python…")}
        onChange={(e) => setWslPython(e.target.value)}
      />
      <datalist id={`${ids.wslPython}-found`}>
        {wslPythonsFound?.map((p) => (
          <option key={p} value={p} />
        ))}
      </datalist>
      {wslPythonsFound?.length === 0 && !formError && (
        <div className={styles.note}>
          <T>No Python found in this distribution. Install python3 there, or type the path of one.</T>
        </div>
      )}
      <div className={styles.note}>
        <T>
          Adds a WSL run target with this Python and makes it the project interpreter. The language server reads its
          libraries in place in the distribution; install packages there, in WSL.
        </T>
      </div>
    </>
  );

  return (
    <Dialog
      open
      onClose={() => (busy ? busy.cancel() : onClose())}
      title="Add Python Interpreter"
      width={680}
      aria-label="Add Python Interpreter"
      footerStart={busy && <Spinner size={14} label={tx("Checking interpreter")} />}
      buttons={[
        { label: "OK", role: "default", disabled: !canOk, onClick: ok },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.dialogBody}>
        <ul className={styles.kinds} aria-label={tx("Interpreter type")}>
          {KINDS.filter((k) => k.tool !== "hatch" || hatchNames.length > 0 || hatchForRoot?.error).map((k) => (
            <li key={k.tool}>
              <button
                type="button"
                disabled={!!busy}
                className={`${styles.kind} ${!wsl && kind === k.tool ? styles.kindOn : ""}`}
                aria-current={(!wsl && kind === k.tool) || undefined}
                onClick={() => {
                  setWsl(false);
                  setKind(k.tool);
                  setBase(null);
                  setError(null);
                }}
              >
                <Icon name={k.icon} size={16} />
                <T>{k.label}</T>
              </button>
            </li>
          ))}
          {distros.length > 0 && (
            <li>
              <button
                type="button"
                disabled={!!busy}
                className={`${styles.kind} ${wsl ? styles.kindOn : ""}`}
                aria-current={wsl || undefined}
                onClick={() => {
                  setWsl(true);
                  setError(null);
                }}
              >
                <Icon name="toolwindow-terminal" size={16} />
                <T>WSL</T>
              </button>
            </li>
          )}
        </ul>
        <div className={styles.form}>
          <div className={styles.radios} role="radiogroup" aria-label={tx("Environment")} hidden={wsl}>
            <label className={styles.radio}>
              <input
                type="radio"
                name="env"
                disabled={!!busy}
                checked={mode === "new"}
                onChange={() => setMode("new")}
              />{" "}
              <T>New environment</T>
            </label>
            <label className={styles.radio}>
              <input
                type="radio"
                name="env"
                disabled={!!busy}
                checked={mode === "existing"}
                onChange={() => setMode("existing")}
              />{" "}
              <T>Existing environment</T>
            </label>
          </div>
          {wsl ? (
            wslForm
          ) : mode === "new" ? (
            <>
              {kind === "conda" ? (
                <>
                  <label htmlFor={ids.location}>
                    <T>Name:</T>
                  </label>
                  <Input id={ids.location} value={envName} onChange={(e) => setEnvName(e.target.value)} />
                </>
              ) : kind === "hatch" ? (
                <>
                  <label htmlFor={ids.location}>
                    <T>Environment:</T>
                  </label>
                  <Select
                    id={ids.location}
                    value={hatchEnvValue}
                    options={hatchNames.map((name) => ({ value: name, label: name, verbatim: true }))}
                    onChange={setHatchEnv}
                    placeholder="No environments"
                    aria-label={tx("Hatch environment")}
                  />
                </>
              ) : (
                <>
                  <label htmlFor={ids.location}>
                    <T>Location:</T>
                  </label>
                  <div className={styles.pathRow}>
                    <Input
                      id={ids.location}
                      className={styles.pathInput}
                      value={shownLocation}
                      onChange={(e) => setLocation(e.target.value)}
                      disabled={OWN_LOCATION.has(kind)}
                    />
                    <IconButton
                      icon="folder-open"
                      size="small"
                      title="Browse…"
                      disabled={OWN_LOCATION.has(kind)}
                      onClick={async () => {
                        const p = await choosePath({
                          directory: true,
                          title: "Virtualenv Location",
                          defaultPath: root,
                        });
                        if (p) setLocation(p);
                      }}
                    />
                  </div>
                </>
              )}
              <label htmlFor={ids.base}>{kind === "conda" ? <T>Python version:</T> : <T>Base interpreter:</T>}</label>
              <div className={styles.pathRow}>
                <Select
                  className={styles.pathInput}
                  value={baseValue}
                  options={baseOptions}
                  onChange={setBase}
                  placeholder={loading ? "Detecting…" : "No Python found"}
                  aria-label={kind === "conda" ? "Python version" : "Base interpreter"}
                />
                {kind !== "conda" && (
                  <IconButton
                    icon="folder-open"
                    size="small"
                    title="Browse…"
                    onClick={async () => {
                      const p = await choosePath({
                        directory: false,
                        title: "Select Base Interpreter",
                        keepLinks: true,
                      });
                      if (p) setBase(p);
                    }}
                  />
                )}
              </div>
              {(kind === "venv" || kind === "uv") && (
                <Checkbox
                  checked={inheritPackages}
                  onChange={setInheritPackages}
                  disabled={!!busy}
                  label={tx("Inherit packages from base interpreter")}
                />
              )}
              {kind === "pipenv" && (
                <Checkbox
                  checked={installPackages}
                  onChange={setInstallPackages}
                  disabled={!!busy}
                  label={tx("Install packages from Pipfile")}
                />
              )}
              <div className={styles.note}>{note}</div>
            </>
          ) : (
            <>
              <label htmlFor={ids.existing}>
                <T>Interpreter:</T>
              </label>
              <div className={styles.pathRow}>
                <Select
                  id={ids.existing}
                  className={styles.pathInput}
                  value={existing}
                  disabled={!!busy}
                  options={existingOptions}
                  onChange={setExisting}
                  placeholder={loading ? "Detecting…" : "Select an interpreter"}
                  aria-label="Interpreter"
                  searchable
                  customOption={(query) => ({ value: query, label: query, verbatim: true })}
                  renderValue={(option) =>
                    option?.label ?? existing ?? tx(loading ? "Detecting…" : "Select an interpreter")
                  }
                />
                <IconButton
                  ref={browseAnchor}
                  icon="folder-open"
                  size="small"
                  title="Browse…"
                  disabled={!!busy}
                  aria-haspopup="menu"
                  aria-expanded={browseMenu}
                  onClick={() => setBrowseMenu((open) => !open)}
                />
                <Menu
                  open={browseMenu}
                  onClose={() => setBrowseMenu(false)}
                  anchor={browseAnchor}
                  items={browseItems}
                  aria-label={tx("Browse…")}
                />
              </div>
            </>
          )}
          {formError && (
            <div className={styles.error} role="alert">
              <T>{formError}</T>
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}
