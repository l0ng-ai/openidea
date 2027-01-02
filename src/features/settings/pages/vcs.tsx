/**
 * Version Control pages (IDEA layout): Version Control, Commit, Confirmation,
 * Directory Mappings, Issue Navigation, Shelf, Git (the vcs feature adds Log).
 * Behaviour lives in the vcs feature, which reads `vcs.*` through
 * `platform/workflowSettings`.
 */
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import clsx from "clsx";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { basename, useProject } from "@/platform/project";
import { localGlobalSettings } from "@/platform/remote";
import {
  WORKFLOW_LIMITS,
  commitModelOf,
  commitModelValue,
  commitProviderOf,
  commitProviderValue,
  type IssueLinkValid,
  type VcsSettingsValid,
} from "@/platform/workflowSettings";
import { showInFileManagerLabel } from "@/platform/fileManager";
import {
  Button,
  HighlightedText,
  Icon,
  IconButton,
  Input,
  Radio,
  rowSelectionMode,
  Select,
  selectRow,
  type SelectOption,
  T,
} from "@/ui";
import { TableSpeedSearch, useTableSpeedSearch } from "@/ui/TableSpeedSearch";
import { choosePath } from "@/platform/choosePath";
import { useMergeEditors } from "@/workbench/contributions";
import { modelServices, protocolLabels } from "@/workbench/modelServices";
import { Row, SearchLabel, SettingSelect } from "../components/Form";
import { useBackgroundOption, useSetting } from "../components/context";
import type { AgentModelCatalog, AgentProvider, AiModel, AiService, FetchTagsMode, VcsKind } from "@/bindings";
import type { PageSpec } from "./spec";
import { BoundToggle, Grid, Indented, RadioRow, TableEditor, ToggleNumber } from "./workflowControls";
import styles from "./Workflow.module.css";
import gitStyles from "./GitSettings.module.css";
import { GitSigningRow } from "./GitSigningRow";
import { tx } from "@/platform/i18n";

const L = WORKFLOW_LIMITS;

// ---------------------------------------------------------------------------
// Version Control

/**
 * Built-in, or the merge editor of an enabled plugin (`[[contributes.mergeEditor]]`). Installing a
 * plugin never changes it; a chosen plugin that is disabled or gone leaves the built-in editor.
 */
function MergeEditorRow() {
  const editors = useMergeEditors((s) => s.editors);
  const [chosen] = useSetting<string>("vcs.mergeEditor");
  const options = useMemo(() => {
    const out: SelectOption[] = [{ value: "", label: "Built-in" }];
    for (const editor of [...editors.values()].sort((a, b) => a.label.localeCompare(b.label)))
      out.push({ value: editor.id, label: editor.label, verbatim: true });
    if (chosen && !editors.has(chosen))
      out.push({ value: chosen, label: chosen, verbatim: true, detail: "Not available", disabled: true });
    return out;
  }, [editors, chosen]);
  return (
    <SettingSelect
      k="vcs.mergeEditor"
      label="Merge editor"
      options={options}
      hint="Resolve Conflicts opens files in this editor. Plugins that provide a merge editor are listed once enabled; the built-in editor opens while the chosen plugin is unavailable."
    />
  );
}

function HistoryLimitRow() {
  return (
    <ToggleNumber
      toggleKey="vcs.limitHistory"
      numberKey="vcs.historyLimit"
      label="Limit history to"
      unit="rows"
      {...L.historyLimit}
    />
  );
}

type VcsChoice = "git" | "subversion" | "none";
const VCS_OPTIONS: SelectOption<VcsChoice>[] = [
  { value: "git", label: "Git" },
  { value: "none", label: "<none>" },
];
/** A folder that is both a Git repository and a Subversion working copy is one or the other. */
const GIT_OR_SVN_OPTIONS: SelectOption<VcsChoice>[] = [
  { value: "git", label: "Git" },
  { value: "subversion", label: "Subversion" },
];

/** A mapping's directory as stored: relative to the project root (`.` for the root), absolute outside it. */
export function mappingKey(root: string, path: string): string {
  const p = path.replace(/[\\/]+$/, "");
  if (p === root) return ".";
  return p.startsWith(root + "/") || p.startsWith(root + "\\") ? p.slice(root.length + 1).replace(/\\/g, "/") : p;
}

function mappingPath(root: string, key: string): string {
  if (key === "." || key === "") return root;
  return /^([A-Za-z]:)?[\\/]/.test(key) ? key : `${root}/${key}`;
}

/**
 * IDEA's Directory Mappings: the detected repositories plus those added by hand. Choosing
 * `<none>` leaves a repository out of the Git and Commit tool windows; its files stay in the project.
 * A folder that also holds a Subversion working copy (`.git` and `.svn`) offers Subversion
 * instead: leaving its Git repository out hands the folder to Subversion.
 */
function MappingsTable() {
  const project = useProject((s) => s.project);
  const root = project?.root ?? null;
  const [{ excluded, added }, setMappings] = useSetting<VcsSettingsValid["mappings"]>("vcs.mappings", "project");
  const [detected, setDetected] = useState<string[] | null>(null);
  const [registered, setRegistered] = useState<{ root: string; kind: VcsKind }[]>([]);
  // Git roots that are Subversion working copies too, by mapping key.
  const [svnFolders, setSvnFolders] = useState<ReadonlySet<string>>(() => new Set());
  const [selection, setSelection] = useState<{ keys: ReadonlySet<string>; anchor: string | null }>(() => ({
    keys: new Set(),
    anchor: null,
  }));
  useEffect(() => {
    if (!root || !isTauri()) return;
    let live = true;
    call(commands.vcsDetectedRoots()).then(
      (roots) => live && setDetected(roots),
      () => live && setDetected([]),
    );
    const refreshRegistered = () =>
      call(commands.vcsRoots()).then(
        (roots) => live && setRegistered(roots.map((repo) => ({ root: repo.root, kind: repo.kind }))),
        () => live && setRegistered([]),
      );
    void refreshRegistered();
    const off = onIdeEvent("vcsChanged", (event) => {
      if (event.root === root) void refreshRegistered();
    });
    return () => {
      live = false;
      off();
    };
  }, [root]);

  const rows = useMemo(() => {
    if (!root) return [];
    const detectedKeys = new Set((detected ?? []).map((path) => mappingKey(root, path)));
    const registeredKeys = new Set(registered.map((r) => mappingKey(root, r.root)));
    // Working copies of other systems (Subversion) are found by their own scan, not Git's.
    const kinds = new Map(registered.map((r) => [mappingKey(root, r.root), r.kind]));
    const others = registered.filter((r) => r.kind !== "git").map((r) => mappingKey(root, r.root));
    const keys = new Set([...detectedKeys, ...others, ...added, ...excluded]);
    if (!keys.size && detected === null && project?.isGit) keys.add(".");
    return [...keys]
      .sort((a, b) => (a === "." ? -1 : b === "." ? 1 : a.localeCompare(b)))
      .map((key) => ({
        key,
        path: mappingPath(root, key),
        detected: detectedKeys.has(key),
        knownRoot: detectedKeys.has(key) || registeredKeys.has(key),
        // Left out of Git for the Subversion working copy in the same folder: still mapped.
        unregistered: excluded.includes(key) && !svnFolders.has(key),
        kind: kinds.get(key) ?? ("git" as VcsKind),
        both: svnFolders.has(key),
      }));
  }, [root, detected, registered, added, excluded, project?.isGit, svnFolders]);

  // Every folder Git maps or could map, whichever system has it now.
  const gitKeys = root
    ? [...new Set([...(detected ?? []).map((path) => mappingKey(root, path)), ...added, ...excluded])].sort().join("\n")
    : "";
  useEffect(() => {
    if (!root || !gitKeys) return;
    let live = true;
    const keys = gitKeys.split("\n");
    void Promise.all(
      keys.map((key) =>
        call(commands.fsEntryKind(`${mappingPath(root, key)}/.svn`)).then(
          (kind) => kind === "dir",
          () => false,
        ),
      ),
    ).then((svn) => live && setSvnFolders(new Set(keys.filter((_, i) => svn[i]))));
    return () => {
      live = false;
    };
  }, [root, gitKeys]);

  const activeRows = rows.filter((row) => !row.unregistered);
  const unregisteredRows = rows.filter((row) => row.unregistered);
  const displayedRows = [...activeRows, ...unregisteredRows].map((row) => {
    const directory = mappingKey(root!.replaceAll("\\", "/"), row.path.replaceAll("\\", "/"));
    return { ...row, name: directory === "." ? tx("<Project>") : directory };
  });
  const search = useTableSpeedSearch(displayedRows.map((row) => row.name));
  const selected = displayedRows.filter((row) => selection.keys.has(row.key));
  const selectedUnregistered = selected.filter((row) => row.unregistered);
  const canAdd = !selectedUnregistered.length || selectedUnregistered.length === selected.length;
  // A working copy of another system is found by its own scan, not by these mappings: removing
  // its row would change nothing.
  const canRemove =
    selected.length > 0 && !selectedUnregistered.length && selected.every((row) => row.kind === "git" && !row.both);

  const setVcs = (key: string, vcs: VcsChoice) =>
    setMappings({
      added,
      excluded: vcs === "git" ? excluded.filter((k) => k !== key) : [...new Set([...excluded, key])],
    });

  const register = (mappings: readonly { key: string; detected: boolean }[]) => {
    const keys = new Set(mappings.map((row) => row.key));
    setMappings({
      added: [...new Set([...added, ...mappings.filter((row) => !row.detected).map((row) => row.key)])],
      excluded: excluded.filter((entry) => !keys.has(entry)),
    });
  };
  const add = async () => {
    if (!root || !canAdd) return;
    if (selectedUnregistered.length) {
      register(selectedUnregistered);
      return;
    }
    const picked = await choosePath({ directory: true, title: "Select Repository Root", defaultPath: root });
    if (!picked) return;
    const key = mappingKey(root, picked);
    register([{ key, detected: rows.some((row) => row.key === key && row.detected) }]);
    setSelection({ keys: new Set([key]), anchor: key });
  };
  const remove = () => {
    if (!canRemove) return;
    const moved = selected.filter((row) => row.knownRoot).map((row) => row.key);
    setMappings({
      added: added.filter((key) => !selection.keys.has(key)),
      excluded: [...excluded, ...moved],
    });
    setSelection({
      keys: new Set(moved),
      anchor: selection.anchor && moved.includes(selection.anchor) ? selection.anchor : (moved[0] ?? null),
    });
  };
  const revealRow = useCallback((row: HTMLTableRowElement | null) => {
    row?.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    <div className={clsx(styles.tableBox, styles.mappingsTable)}>
      {root && (
        <div className={styles.toolbar} role="toolbar" aria-label={tx("Directory mappings actions")}>
          <IconButton icon="plus" title="Add" size="small" disabled={!canAdd} onClick={() => void add()} />
          <IconButton icon="minus" title="Remove" size="small" disabled={!canRemove} onClick={remove} />
          <TableSpeedSearch search={search} />
        </div>
      )}
      <div
        className={styles.mappingRows}
        tabIndex={root ? 0 : undefined}
        role="group"
        aria-label={tx("Directory mappings")}
        onKeyDown={(e) => {
          const active = displayedRows.findIndex((row) => row.key === selection.anchor);
          search.onKeyDown(e, active, (index, extend) => selectMapping(index, extend ? "range" : "single"));
        }}
        onBlur={search.clear}
        onClick={(event) => {
          if (root && event.target instanceof Element && !event.target.closest("button")) {
            event.currentTarget.focus({ preventScroll: true });
          }
        }}
      >
        <table className={styles.table} aria-label={tx("Directory mappings")}>
          <colgroup>
            <col />
            <col className={styles.mappingVcsColumn} />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">
                <T>Directory</T>
              </th>
              <th scope="col">
                <T>VCS</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {root ? (
              activeRows.map((_, index) => renderRow(index))
            ) : (
              <tr>
                <td colSpan={2} className={styles.empty}>
                  <T>No project is open</T>
                </td>
              </tr>
            )}
          </tbody>
          {unregisteredRows.length > 0 && (
            <tbody className={styles.unregisteredMappings} aria-label={tx("Unregistered roots")}>
              <tr className={styles.mappingGroupHeader}>
                <td colSpan={2}>
                  <T>Unregistered roots</T>
                </td>
              </tr>
              {unregisteredRows.map((_, index) => renderRow(activeRows.length + index))}
            </tbody>
          )}
        </table>
      </div>
    </div>
  );

  function renderRow(index: number) {
    const row = displayedRows[index]!;
    const { name } = row;
    const hit = search.matches[index];
    const leaf = name.lastIndexOf("/") + 1;
    const isSelected = selection.keys.has(row.key);
    return (
      <tr
        key={row.key}
        ref={isSelected && selection.anchor === row.key ? revealRow : undefined}
        aria-selected={isSelected}
        className={clsx(isSelected && styles.selectedRow)}
        onClick={(event) => {
          if (event.currentTarget.contains(event.target as Node)) {
            search.clear();
            selectMapping(index, rowSelectionMode(event));
          }
        }}
      >
        <td title={row.path}>
          <span className={styles.mappingDirectory}>
            <Icon name="folder" size={16} className={styles.mappingIcon} />
            <span className={styles.mappingPath}>
              {leaf > 0 && (
                <HighlightedText
                  className={styles.mappingParent}
                  text={name.slice(0, leaf)}
                  indices={hit?.filter((i) => i < leaf)}
                />
              )}
              <HighlightedText
                className={styles.mappingName}
                text={name.slice(leaf)}
                indices={hit?.filter((i) => i >= leaf).map((i) => i - leaf)}
              />
            </span>
          </span>
        </td>
        <td>
          {row.both ? (
            <Select
              value={excluded.includes(row.key) ? "subversion" : "git"}
              options={GIT_OR_SVN_OPTIONS}
              variant="ghost"
              className={styles.mappingSelect}
              aria-label={tx`VCS of ${name}`}
              onChange={(v) => setVcs(row.key, v)}
            />
          ) : row.kind === "subversion" ? (
            <span className={styles.mappingDirectory}>
              <Icon name="subversion" size={16} className={styles.mappingIcon} />
              <T>Subversion</T>
            </span>
          ) : row.unregistered ? (
            <T>Git</T>
          ) : (
            <Select
              value="git"
              options={VCS_OPTIONS}
              variant="ghost"
              className={styles.mappingSelect}
              aria-label={tx`VCS of ${name}`}
              onChange={(v) => setVcs(row.key, v)}
            />
          )}
        </td>
      </tr>
    );
  }

  function selectMapping(index: number, mode: ReturnType<typeof rowSelectionMode>) {
    const row = displayedRows[index]!;
    setSelection(({ keys, anchor }) => {
      if (mode === "toggle" && keys.size === 1 && keys.has(row.key)) {
        return { keys: new Set(), anchor: null };
      }
      const anchorIndex = displayedRows.findIndex((entry) => entry.key === anchor);
      const next = selectRow(
        displayedRows,
        { keys, lead: anchorIndex, anchor: anchorIndex },
        index,
        anchorIndex < 0 ? "single" : mode,
      );
      return {
        keys: next.keys ?? new Set([row.key]),
        anchor: displayedRows[next.anchor]?.key ?? null,
      };
    });
  }
}

// ---------------------------------------------------------------------------
// Git

function GitExecutableRow() {
  const [path, setPath] = useSetting<string>("vcs.git.executable");
  const [detected, setDetected] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const id = useId();
  useEffect(() => {
    if (!isTauri()) return;
    void commands.vcsDetectedGit().then(setDetected, () => undefined);
  }, []);
  const test = async () => {
    setTesting(true);
    setResult(null);
    try {
      const info = await call(commands.vcsGitVersion(path));
      setResult({ ok: true, text: `${info.version.replace(/^git version/, "Git version is")} (${info.path})` });
    } catch (e) {
      setResult({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(false);
    }
  };
  return (
    <div className={gitStyles.executable}>
      <Row
        label="Path to Git executable"
        htmlFor={id}
        hint={
          result ? (
            <span className={clsx(gitStyles.testResult, result.ok ? styles.ok : styles.error)} role="status">
              {result.text}
            </span>
          ) : undefined
        }
      >
        <div className={gitStyles.executableControls}>
          <Input
            id={id}
            mono
            value={path}
            placeholder={detected ? tx`Auto-detected: ${detected}` : "Auto-detected"}
            onChange={(e) => {
              setPath(e.target.value);
              setResult(null);
            }}
          />
          <Button disabled={testing || !isTauri()} onClick={() => void test()}>
            <T>Test</T>
          </Button>
        </div>
      </Row>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Subversion

function SvnExecutableRow() {
  const [path, setPath] = useSetting<string>("vcs.svn.executable");
  const [detected, setDetected] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const id = useId();
  useEffect(() => {
    if (!isTauri()) return;
    void call(commands.svnVersion("")).then(
      (info) => setDetected(info.detected),
      () => undefined,
    );
  }, []);
  const test = async () => {
    setTesting(true);
    setResult(null);
    try {
      const info = await call(commands.svnVersion(path));
      setResult(
        info.version && !info.error
          ? { ok: true, text: tx`Subversion version is ${info.version}` }
          : { ok: false, text: info.error ?? tx`Subversion was not found` },
      );
    } catch (e) {
      setResult({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(false);
    }
  };
  return (
    <Row
      className={gitStyles.svnPath}
      label="Path to Subversion executable"
      htmlFor={id}
      hint={
        result ? (
          <span className={clsx(gitStyles.testResult, result.ok ? styles.ok : styles.error)} role="status">
            {result.text}
          </span>
        ) : undefined
      }
    >
      <Input
        id={id}
        mono
        value={path}
        placeholder={detected ? tx`Auto-detected: ${detected}` : "Auto-detected"}
        onChange={(e) => {
          setPath(e.target.value);
          setResult(null);
        }}
      />
      <IconButton
        icon="folder-open"
        size="small"
        title="Browse…"
        onClick={async () => {
          const chosen = await choosePath({ directory: false, defaultPath: path || detected || undefined });
          if (chosen) {
            setPath(chosen);
            setResult(null);
          }
        }}
      />
      <Button disabled={testing || !isTauri()} onClick={() => void test()}>
        <T>Test</T>
      </Button>
    </Row>
  );
}

function SvnConfigDirRow() {
  const [custom] = useSetting<boolean>("vcs.svn.useCustomConfigDir");
  const [dir, setDir] = useSetting<string>("vcs.svn.configDir");
  const id = useId();
  return (
    <>
      <BoundToggle k="vcs.svn.useCustomConfigDir" label="Use custom configuration directory" />
      <Row label="Configuration directory" htmlFor={id} className={clsx(gitStyles.svnPath, gitStyles.svnConfig)}>
        <Input
          id={id}
          mono
          disabled={!custom}
          value={dir}
          placeholder="~/.subversion"
          onChange={(e) => setDir(e.target.value)}
        />
        <IconButton
          icon="folder-open"
          size="small"
          title="Browse…"
          disabled={!custom}
          onClick={async () => {
            const chosen = await choosePath({ directory: true, defaultPath: dir || undefined });
            if (chosen) setDir(chosen);
          }}
        />
      </Row>
    </>
  );
}

function ProtectedBranchesRow() {
  const [value, set] = useSetting<string>("vcs.git.protectedBranches");
  const id = useId();
  return (
    <Row
      label="Protected branches"
      htmlFor={id}
      hint="Force push is not allowed to these branches. Separate patterns with ; (wildcards * and ? are supported)."
    >
      <Input id={id} className={gitStyles.branchPatterns} value={value} onChange={(e) => set(e.target.value)} />
    </Row>
  );
}

/** Key prefix of a saved SSH private key passphrase (`ide-ssh::git_creds::SSH_KEY`). */
const SSH_KEY = "ssh-key:";

/** Saved git HTTPS credentials and SSH key passphrases (Settings › Git › Passwords): list and forget. */
function GitCredentialsRow() {
  const [hosts, setHosts] = useState<string[]>([]);
  useEffect(() => {
    if (!isTauri()) return;
    void commands.gitCredentials().then(setHosts, () => undefined);
  }, []);
  const forget = async (key: string) => {
    await commands.gitCredentialForget(key);
    setHosts((h) => h.filter((k) => k !== key));
  };
  if (hosts.length === 0)
    return (
      <Row
        label="Passwords"
        hint={
          'Credentials the IDE answers git\'s HTTPS prompts and SSH key passphrase prompts with. Saved after a successful fetch / pull / push when "Remember for this host" or "Save passphrase" was checked.'
        }
      >
        <span className={styles.empty}>
          <T>No saved credentials</T>
        </span>
      </Row>
    );
  return (
    <Row
      label="Passwords"
      stacked
      hint={
        "Credentials the IDE answers git's HTTPS prompts and SSH key passphrase prompts with, stored in the app's own secret file (not git's credential.helper). A rejected credential is forgotten automatically."
      }
    >
      <div className={styles.tableBox}>
        <table className={styles.table} aria-label={tx("Saved git credentials")}>
          <tbody>
            {hosts.map((h) => (
              <tr key={h}>
                <td>
                  {h.startsWith(SSH_KEY) ? (
                    <>
                      <T>SSH Key Passphrase</T> <span className={styles.mono}>{h.slice(SSH_KEY.length)}</span>
                    </>
                  ) : (
                    <span className={styles.mono}>{h}</span>
                  )}
                </td>
                <td style={{ width: 90 }}>
                  <Button size="small" onClick={() => void forget(h)}>
                    <T>Forget</T>
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Row>
  );
}

/**
 * What the user answered when a dev container asked for the Git logins, to change or to be asked again.
 * As it is now and saved at once, one answer at a time: questions are answered while the dialog is open.
 */
function ContainerLoginsRow() {
  const [answers, setAnswers] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string>();
  useEffect(() => {
    let latest = 0;
    const load = () => {
      const read = ++latest;
      void localGlobalSettings().then(
        (s) => read === latest && setAnswers(s.vcs?.git?.containerLogins ?? {}),
        () => {},
      );
    };
    load();
    return onIdeEvent("settingsChanged", load);
  }, []);
  const projects = Object.entries(answers);
  if (projects.length === 0) return null;
  const answer = (project: string, allow: boolean | null) =>
    void call(commands.gitLoginSet(project, allow)).then(
      () => setError(undefined),
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  return (
    <Row label="Dev containers that asked for Git logins" stacked>
      <div className={styles.tableBox}>
        <table className={styles.table} aria-label={tx("Dev containers that asked for Git logins")}>
          <tbody>
            {projects.map(([project, allowed]) => (
              <tr key={project}>
                <td title={project}>
                  {basename(project)} <span className={styles.empty}>{project}</span>
                </td>
                <td style={{ width: 140 }}>
                  <Select<"yes" | "no">
                    value={allowed ? "yes" : "no"}
                    options={[
                      { value: "yes", label: "Allow" },
                      { value: "no", label: "Don't Allow" },
                    ]}
                    onChange={(next) => answer(project, next === "yes")}
                    aria-label={project}
                  />
                </td>
                <td style={{ width: 90 }}>
                  <Button size="small" onClick={() => answer(project, null)}>
                    <T>Forget</T>
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {error && (
        <div className={styles.error} role="alert">
          {error}
        </div>
      )}
    </Row>
  );
}

function LargeFilesRow() {
  return (
    <ToggleNumber
      toggleKey="vcs.git.warnLargeFiles"
      numberKey="vcs.git.largeFileMb"
      label="Warn when committing files larger than"
      unit="MB"
      {...L.largeFileMb}
    />
  );
}

function InlineBlameRows() {
  const [show] = useSetting<boolean>("vcs.git.inlineBlame");
  return (
    <>
      <BoundToggle k="vcs.git.inlineBlame" label="Show inline blame for the current line" />
      <Indented>
        <BoundToggle
          k="vcs.git.inlineBlameClickable"
          label="Open the commit when the inline blame is clicked"
          disabled={!show}
        />
      </Indented>
    </>
  );
}

function PushDialogRows() {
  const [show] = useSetting<boolean>("vcs.git.showPushDialog");
  return (
    <>
      <BoundToggle k="vcs.git.showPushDialog" label="Show Push dialog for Commit and Push" />
      <Indented>
        <BoundToggle
          k="vcs.git.pushDialogOnlyProtected"
          label="Show Push dialog only when committing to protected branches"
          disabled={!show}
        />
      </Indented>
    </>
  );
}

function GitUpdateMethodRow() {
  const [method, setMethod] = useSetting<"merge" | "rebase">("vcs.git.updateMethod");
  const name = useId();
  return (
    <div>
      <Row label="Update method">
        <div className={gitStyles.updateMethods} role="radiogroup" aria-label={tx("Update method")}>
          <Radio
            name={name}
            checked={method === "merge"}
            onChange={() => setMethod("merge")}
            label={<SearchLabel text="Merge" />}
          />
          <Radio
            name={name}
            checked={method === "rebase"}
            onChange={() => setMethod("rebase")}
            label={<SearchLabel text="Rebase" />}
          />
        </div>
      </Row>
    </div>
  );
}

const PATCH_CREATED: SelectOption[] = [
  { value: "ask", label: "Ask" },
  { value: "no", label: "No" },
  { value: "reveal", label: showInFileManagerLabel() },
];

const ON_CREATE: SelectOption[] = [
  { value: "ask", label: "Ask" },
  { value: "silently", label: "Add silently" },
  { value: "never", label: "Do not add" },
];

function CreationConfirmationRows() {
  const [onCreate] = useSetting<"ask" | "silently" | "never">("vcs.confirmation.onCreate");
  return (
    <>
      <SettingSelect k="vcs.confirmation.onCreate" label="When files are created" options={ON_CREATE} />
      <Indented>
        <BoundToggle
          k="vcs.confirmation.applyToExternalFiles"
          label="Apply to files created outside OpenIDEA"
          hint="Automatically add files created by other programs inside the project to Git. Ignored files and files that were already unversioned when this option was enabled or the project opened are left alone. Only available when Add silently is selected."
          disabled={onCreate !== "silently"}
        />
      </Indented>
    </>
  );
}

const INCOMING: SelectOption[] = [
  { value: "auto", label: "Auto" },
  { value: "always", label: "Always" },
  { value: "check", label: "Check without fetching" },
  { value: "never", label: "Never" },
];

function IncomingCheckRow() {
  const background = useBackgroundOption(
    "Check without fetching looks up remote branch tips. Auto and Always fetch in the background. Auto skips a failing remote for one check before retrying.",
  );
  return (
    <SettingSelect
      k="vcs.git.incomingCheck"
      label="Explicitly check for incoming commits on remotes"
      options={INCOMING}
      {...background}
    />
  );
}

const FETCH_TAGS: SelectOption<FetchTagsMode>[] = [
  { value: "auto", label: "Auto", detail: "Follow Git config" },
  { value: "sync", label: "Sync", detail: "Delete local tags missing on remote" },
  { value: "always", label: "Always", detail: "Fetch all remote tags" },
  { value: "never", label: "Never", detail: "Disable automatic tag fetching" },
];

// ---------------------------------------------------------------------------
// Commit

function MessageLimits() {
  const [limitBody] = useSetting<boolean>("vcs.commit.limitBody");
  const [limitSubject] = useSetting<boolean>("vcs.commit.limitSubject");
  const anyLimit = limitBody || limitSubject;
  return (
    <>
      <ToggleNumber
        toggleKey="vcs.commit.limitSubject"
        numberKey="vcs.commit.subjectLimit"
        label="Limit subject line"
        {...L.messageLimit}
      />
      <ToggleNumber
        toggleKey="vcs.commit.limitBody"
        numberKey="vcs.commit.bodyLimit"
        label="Limit body line"
        {...L.messageLimit}
      />
      <Indented>
        <BoundToggle k="vcs.commit.showRightMargin" label="Show right margin" disabled={!anyLimit} />
        <BoundToggle k="vcs.commit.wrapAtMargin" label="Wrap when typing reaches right margin" disabled={!limitBody} />
      </Indented>
    </>
  );
}

const AUTOMATIC = "";

/** The providers with an enabled model; `null` until they are loaded. */
function useModelProviders(): AiService[] | null {
  const [services, setServices] = useState<AiService[] | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    modelServices
      .load()
      .then((catalog) => live && setServices(catalog.services.filter((s) => s.models.some((m) => m.enabled))))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return services;
}

/** The installed coding agents, as the agents feature reports them; empty where agents can't run. */
function useInstalledAgents(): AgentProvider[] {
  const [agents, setAgents] = useState<AgentProvider[]>([]);
  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    call(commands.agentProviders())
      .then((all) => live && setAgents(all.filter((p) => p.installed)))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return agents;
}

type ModelCatalog = Pick<AgentModelCatalog, "config" | "thoughtLevels">;

/** Reports the model catalog of agent `id`, asking the agent for it once when it hasn't reported one; returns the stop. */
function watchCatalog(id: string, report: (catalog: AgentModelCatalog) => void): () => void {
  let live = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polls = 0;
  const load = () =>
    call(commands.agentRefreshModels(id, false, null))
      .then((c) => {
        if (!live) return;
        report(c);
        if (c.refreshing && ++polls < CATALOG_POLLS) timer = setTimeout(load, CATALOG_POLL_MS);
      })
      .catch(() => {});
  void load();
  return () => {
    live = false;
    clearTimeout(timer);
  };
}

/** `catalog` once it lists models, else what `agent` itself reports. */
const catalogOf = (agent: AgentProvider, catalog: ModelCatalog | undefined): ModelCatalog =>
  catalog?.config.some((o) => o.category === "model")
    ? catalog
    : { config: agent.config, thoughtLevels: agent.thoughtLevels ?? {} };

const modelsOf = (catalog: ModelCatalog | undefined) => catalog?.config.find((o) => o.category === "model");

/** The models `agent` offers, from its catalog. */
export function useModelCatalog(agent: AgentProvider | undefined): ModelCatalog | undefined {
  const [catalog, setCatalog] = useState<AgentModelCatalog>();
  const id = agent?.id;
  useEffect(() => (id ? watchCatalog(id, setCatalog) : undefined), [id]);
  return agent && catalogOf(agent, catalog?.provider === agent.id ? catalog : undefined);
}

/** The models of every one of `agents`; their catalogs are only asked for once `wanted`. */
function useModelCatalogs(agents: readonly AgentProvider[], wanted: boolean) {
  const [catalogs, setCatalogs] = useState<ReadonlyMap<string, ModelCatalog>>(new Map());
  useEffect(() => {
    if (!wanted) return;
    const stops = agents.map((p) => watchCatalog(p.id, (c) => setCatalogs((all) => new Map(all).set(p.id, c))));
    return () => stops.forEach((stop) => stop());
  }, [agents, wanted]);
  return agents.map((agent) => ({ agent, models: modelsOf(catalogOf(agent, catalogs.get(agent.id)))?.values ?? [] }));
}

const CATALOG_POLL_MS = 1_500;
const CATALOG_POLLS = 40;

/** `values` as options after `automatic`, keeping a saved value the agent no longer lists. */
function choiceOptions(
  automatic: string,
  values: readonly { value: string; name: string }[],
  saved: string,
): SelectOption<string>[] {
  const options = [
    { value: AUTOMATIC, label: automatic },
    ...values.map((v) => ({ value: v.value, verbatim: true, label: v.name })),
  ];
  return saved && !values.some((v) => v.value === saved)
    ? [...options, { value: saved, verbatim: true, label: saved }]
    : options;
}

function CommitAgentRows() {
  const agents = useInstalledAgents();
  const [agent, setAgent] = useSetting<string>("vcs.commit.agent");
  const [model, setModel] = useSetting<string>("vcs.commit.agentModel");
  const [effort, setEffort] = useSetting<string>("vcs.commit.agentEffort");
  const services = useModelProviders();
  const providerId = commitProviderOf(agent);
  const provider = services?.find((s) => s.id === providerId);
  const [browsing, setBrowsing] = useState(false);
  const catalog = useModelCatalog(agents.find((p) => p.id === agent));
  const models = modelsOf(catalog);
  const offered = useModelCatalogs(agents, browsing && !agent).filter((o) => o.models.length > 0);
  const shown = model || models?.current;
  const levels = (shown ? catalog?.thoughtLevels[shown] : undefined)?.find((o) => o.category === "thought_level");
  const agentOptions = choiceOptions(
    tx("Automatic (the agent of the latest task)"),
    agents.map((p) => ({ value: p.id, name: p.name })),
    providerId === null ? agent : AUTOMATIC,
  );
  if (services?.length || providerId !== null) {
    agentOptions.push({ value: "providers", label: "Providers", section: true });
    agentOptions.push(
      ...(services ?? []).map((s) => ({ value: commitProviderValue(s.id), verbatim: true, label: s.name })),
    );
    if (providerId !== null && !provider) {
      agentOptions.push({ value: agent, label: services ? "Unavailable provider" : "Loading…" });
    }
  }
  const pick = (next: string) => {
    if (next === agent) return;
    setAgent(next);
    const first = services?.find((s) => s.id === commitProviderOf(next))?.models.find((m) => m.enabled);
    setModel(first ? commitModelValue(first) : AUTOMATIC);
    setEffort(AUTOMATIC);
  };
  // Without a chosen agent the list has every agent's and provider's models, and choosing one chooses its agent too.
  const modelOptions =
    providerId === null
      ? choiceOptions(tx("The agent's current model"), models?.values ?? [], model)
      : providerModelOptions(provider?.models ?? [], model);
  const owners = new Map<string, { agent: string; model: string }>();
  if (!agent) {
    for (const { agent: owner, models: values } of offered) {
      modelOptions.push({ value: owner.id, verbatim: true, label: owner.name, section: true });
      for (const v of values) {
        const value = JSON.stringify([owner.id, v.value]);
        owners.set(value, { agent: owner.id, model: v.value });
        modelOptions.push({ value, verbatim: true, label: v.name, keywords: owner.name });
      }
    }
    for (const service of services ?? []) {
      const owner = commitProviderValue(service.id);
      modelOptions.push({ value: owner, verbatim: true, label: service.name, section: true });
      for (const option of providerModelOptions(service.models, AUTOMATIC)) {
        const value = JSON.stringify([owner, option.value]);
        owners.set(value, { agent: owner, model: option.value });
        modelOptions.push({ ...option, value, keywords: service.name });
      }
    }
  }
  const pickModel = (next: string) => {
    const owner = owners.get(next);
    if (owner) setAgent(owner.agent);
    setModel(owner?.model ?? next);
    setEffort(AUTOMATIC);
  };
  return (
    <>
      <Row
        label="Agent"
        hint={
          providerId === null
            ? "Commit messages are short: a fast model with low effort is usually enough."
            : "The changes are sent straight to the provider's model, without starting an agent."
        }
      >
        <Select value={agent} options={agentOptions} onChange={pick} aria-label={tx("Agent")} />
      </Row>
      <Row label="Model" hint={agent ? undefined : "Choosing a model also chooses its agent."}>
        <Select
          value={model}
          options={modelOptions}
          onChange={pickModel}
          onOpen={() => setBrowsing(true)}
          searchable
          searchPlaceholder="Search models"
          aria-label={tx("Model")}
        />
      </Row>
      <Row label="Effort" disabled={!agent || providerId !== null}>
        <Select
          value={effort}
          options={choiceOptions(tx("The agent's default"), levels?.values ?? [], effort)}
          onChange={setEffort}
          disabled={!agent || providerId !== null}
          aria-label={tx("Effort")}
        />
      </Row>
    </>
  );
}

/** A provider's enabled models, naming the protocol of those it offers over several, and keeping a saved one it dropped. */
function providerModelOptions(models: readonly AiModel[], saved: string): SelectOption<string>[] {
  const enabled = models.filter((m) => m.enabled);
  const options: SelectOption<string>[] = enabled.map((m) => ({
    value: commitModelValue(m),
    label: m.id,
    verbatim: true,
    detail: enabled.some((o) => o !== m && o.id === m.id) ? protocolLabels[m.protocol] : undefined,
  }));
  return saved && !options.some((o) => o.value === saved)
    ? [...options, { value: saved, verbatim: true, label: commitModelOf(saved).id }]
    : options;
}

function AgentInstructionsRow() {
  const [value, set] = useSetting<string>("vcs.commit.agentInstructions");
  const id = useId();
  return (
    <Row
      label="Instructions for Generate Commit Message with Agent"
      htmlFor={id}
      hint="Added to the agent's prompt, e.g. a commit format, issue key prefixes or the language to write in."
      stacked
    >
      <textarea
        id={id}
        className={styles.instructions}
        rows={4}
        spellCheck={false}
        placeholder={tx(
          "Use Conventional Commits (feat:, fix:, …) and start with the issue key if the branch has one.",
        )}
        value={value}
        onChange={(e) => set(e.target.value)}
      />
    </Row>
  );
}

function CommitChecks() {
  const [nonModal] = useSetting<boolean>("vcs.commit.nonModal");
  return (
    <Grid
      left={
        <>
          <BoundToggle
            k="vcs.commit.analyzeCode"
            label="Analyze code"
            hint="Reports errors and warnings from language servers."
          />
          <BoundToggle k="vcs.commit.checkTodo" label="Check TODO" hint="Looks for TODO and FIXME in added lines." />
          <BoundToggle k="vcs.commit.cleanup" label="Cleanup" hint="Applies fix-all code actions." />
          <BoundToggle
            k="vcs.commit.fixOnCommit"
            label="Fix Ruff safe lint issues"
            hint="Runs ruff check --fix-only on Python files before composing the commit. This does not format code."
          />
          <BoundToggle
            k="vcs.commit.goFix"
            label="Run go fix"
            hint="Applies the fixes go fix suggests to Go files before composing the commit. Needs Go 1.26 or later."
          />
        </>
      }
      right={
        <>
          <BoundToggle k="vcs.commit.reformat" label="Reformat code" />
          <BoundToggle k="vcs.commit.optimizeImports" label="Optimize imports" />
          <BoundToggle
            k="vcs.commit.postponeSlowChecks"
            label="Run advanced checks after commit"
            hint="Runs code analysis and TODO checks in the background after a local commit. Commit and Push checks them first."
            disabled={!nonModal}
          />
        </>
      }
    />
  );
}

// ---------------------------------------------------------------------------
// Issue Navigation

const ISSUE_COLUMNS = [
  { key: "pattern", title: "Issue ID", placeholder: "[A-Z]+-\\d+", mono: true },
  { key: "link", title: "Issue Link", placeholder: "https://tracker.example.com/issue/$0", mono: true },
];

function IssueTable() {
  const [links, setLinks] = useSetting<IssueLinkValid[]>("vcs.issueNavigation");
  const invalid = links.filter((l) => {
    try {
      new RegExp(l.pattern);
      return false;
    } catch {
      return true;
    }
  });
  return (
    <Row
      label="Issue navigation"
      stacked
      hint={
        <>
          {tx(
            "Matches of an Issue ID regular expression in commit messages (Git log, commit details) become links; $0 is the whole match, $1… the groups.",
          )}
          {invalid.length > 0 && (
            <span className={styles.error}> {tx`Invalid pattern: ${invalid.map((l) => l.pattern).join(", ")}`}</span>
          )}
        </>
      }
    >
      <TableEditor
        rows={links.map((l) => ({ pattern: l.pattern, link: l.link }))}
        columns={ISSUE_COLUMNS}
        onChange={(rows) => setLinks(rows.map((r) => ({ pattern: r.pattern ?? "", link: r.link ?? "" })))}
        empty="No issue navigation links"
        aria-label="Issue navigation links"
      />
    </Row>
  );
}

function IssuePresets() {
  const [links, setLinks] = useSetting<IssueLinkValid[]>("vcs.issueNavigation");
  const add = (link: IssueLinkValid) => setLinks([...links, link]);
  return (
    <Row label="Add pattern">
      <Button
        size="small"
        onClick={() => add({ pattern: "[A-Z][A-Z0-9]+-\\d+", link: "https://jira.example.com/browse/$0" })}
      >
        <T>Add JIRA Pattern</T>
      </Button>
      <Button
        size="small"
        onClick={() => add({ pattern: "[A-Z][A-Z0-9]+-\\d+", link: "https://youtrack.example.com/issue/$0" })}
      >
        <T>Add YouTrack Pattern</T>
      </Button>
      <Button size="small" onClick={() => add({ pattern: "#(\\d+)", link: "https://github.com/owner/repo/issues/$1" })}>
        <T>Add GitHub Pattern</T>
      </Button>
    </Row>
  );
}

export const VCS_PAGES: PageSpec[] = [
  // No sections: the page links to its sub-pages.
  { id: "vcs", title: "Version Control", order: 300, keywords: ["git", "vcs", "history"] },
  {
    id: "vcs.changelists",
    title: "Changelists",
    order: 0,
    keywords: ["cherry-pick", "revert", "local changes", "conflict"],
    sections: [
      {
        options: [
          {
            kind: "toggle",
            key: "vcs.createChangelistsAutomatically",
            label: "Create changelists for conflicted cherry-picks and reverts",
          },
        ],
      },
    ],
  },
  {
    id: "vcs.commit",
    title: "Commit",
    order: 1,
    projectScope: true,
    keywords: ["commit checks", "commit message", "modal commit", "commit dialog"],
    sections: [
      {
        options: [
          {
            kind: "toggle",
            key: "vcs.commit.nonModal",
            label: "Use non-modal commit interface",
            hint: "When off, Local Changes and Stash are tabs of the Git tool window and Commit opens a dialog.",
          },
          {
            kind: "toggle",
            key: "vcs.commit.includeChangesByDefault",
            label: "Include changes in the commit by default",
          },
          { kind: "toggle", key: "vcs.commit.clearInitialMessage", label: "Clear initial commit message" },
        ],
      },
      {
        title: "Commit Message Inspections",
        options: [
          { kind: "toggle", key: "vcs.commit.blankLineAfterSubject", label: "Blank line between subject and body" },
          {
            kind: "custom",
            label: "Limit subject line",
            keywords: ["Limit body line", "Show right margin", "Wrap when typing reaches right margin"],
            component: MessageLimits,
          },
        ],
      },
      {
        title: "Commit Message Generation",
        options: [
          {
            kind: "toggle",
            key: "vcs.commit.agentButton",
            label: "Show the Generate Commit Message with Agent button",
          },
          {
            kind: "custom",
            label: "Agent",
            keywords: ["agent", "ai", "model", "effort", "thinking", "reasoning", "generate commit message"],
            component: CommitAgentRows,
          },
          {
            kind: "custom",
            label: "Instructions for Generate Commit Message with Agent",
            keywords: ["agent", "ai", "prompt", "conventional commits"],
            component: AgentInstructionsRow,
          },
        ],
      },
      {
        title: "Commit Checks",
        options: [
          {
            kind: "custom",
            label: "Analyze code",
            keywords: [
              "Check TODO",
              "Reformat code",
              "Optimize imports",
              "Cleanup",
              "Fix Ruff safe lint issues",
              "before commit",
            ],
            component: CommitChecks,
          },
        ],
      },
    ],
  },
  {
    id: "vcs.confirmation",
    title: "Confirmation",
    order: 2,
    projectScope: true,
    keywords: ["add to git", "remove from git", "ask"],
    sections: [
      {
        title: "Confirmation",
        options: [
          {
            kind: "custom",
            label: "When files are created",
            keywords: ["Add silently", "Apply to files created outside OpenIDEA", "external", "unversioned"],
            component: CreationConfirmationRows,
          },
          {
            kind: "select",
            key: "vcs.confirmation.onDelete",
            label: "When files are deleted",
            options: [
              { value: "ask", label: "Ask" },
              { value: "silently", label: "Remove silently" },
              { value: "never", label: "Do not remove" },
            ],
          },
          { kind: "toggle", key: "vcs.confirmation.showUpdateOptions", label: "Show options before Update" },
          {
            kind: "toggle",
            key: "vcs.confirmation.confirmDropCommits",
            label: "Ask for confirmation to drop commits",
            hint: "Applicable to Git",
          },
        ],
      },
      {
        title: "Changes",
        options: [
          {
            kind: "toggle",
            key: "vcs.showDirtyDirectories",
            label: "Highlight directories that contain modified files in the Project tree",
          },
          {
            kind: "toggle",
            key: "vcs.diffAsEditorTab",
            label: "Open diff as editor tab",
            hint: "When off, diffs you open (changes, history, Compare) show in a separate window.",
          },
          {
            kind: "custom",
            label: "Merge editor",
            keywords: ["Built-in", "merge tool", "conflicts", "resolve", "plugin"],
            component: MergeEditorRow,
          },
        ],
      },
      {
        options: [
          {
            kind: "select",
            key: "vcs.confirmation.onPatchCreated",
            label: "When patch is created",
            options: PATCH_CREATED,
          },
          { kind: "custom", label: "Limit history to", keywords: ["rows", "file history"], component: HistoryLimitRow },
        ],
      },
    ],
  },
  {
    id: "vcs.mappings",
    title: "Directory Mappings",
    order: 3,
    keywords: ["root", "repository", "vcs root"],
    component: MappingsTable,
    sections: [
      { options: [{ kind: "custom", label: "Directory", keywords: ["VCS", "Git"], component: MappingsTable }] },
    ],
  },
  {
    id: "vcs.svn",
    title: "Subversion",
    order: 9,
    projectScope: true,
    keywords: ["svn", "subversion", "executable", "interactive", "configuration directory", "certificate"],
    sections: [
      {
        options: [
          {
            kind: "custom",
            label: "Path to Subversion executable",
            keywords: ["Test", "svn version", "Browse"],
            component: SvnExecutableRow,
          },
          {
            kind: "toggle",
            key: "vcs.svn.interactive",
            label: "Enable interactive mode",
            hint: "Runs svn as it runs in a terminal. Password and passphrase prompts of svn+ssh repositories and untrusted server certificates of https repositories are then answered in dialogs. Off, svn never asks: a rejected login opens a login dialog once.",
          },
          {
            kind: "custom",
            label: "Use custom configuration directory",
            keywords: ["config-dir", "~/.subversion"],
            component: SvnConfigDirRow,
          },
        ],
      },
    ],
  },
  {
    id: "vcs.git",
    title: "Git",
    order: 8,
    projectScope: true,
    keywords: ["git", "executable", "push", "pull", "update", "disable git"],
    master: {
      key: "vcs.git.enabled",
      label: "Enable Git integration",
      hint: "Off, the IDE runs no git: repositories are not detected, and Git actions, menus and tool windows are hidden. Applies to all projects.",
      scope: "global",
    },
    sections: [
      {
        options: [
          {
            kind: "custom",
            label: "Path to Git executable",
            keywords: ["Test", "git version"],
            component: GitExecutableRow,
          },
          {
            kind: "custom",
            label: "Recursively clone submodules",
            keywords: ["clone", "submodules"],
            component: () => (
              <BoundToggle
                k="vcs.git.cloneSubmodules"
                label="Recursively clone submodules"
                hint={<T>Applies to all projects.</T>}
                scope="global"
              />
            ),
          },
          {
            kind: "custom",
            label: "GPG signing",
            keywords: ["Configure GPG Signature…", "Signing key", "Sign commits with GPG"],
            component: GitSigningRow,
          },
          {
            kind: "custom",
            label: "Show inline blame for the current line",
            keywords: ["Open the commit when the inline blame is clicked"],
            component: InlineBlameRows,
          },
          {
            kind: "toggle",
            key: "vcs.git.showBranchInProjectView",
            label: "Show the current branch beside repository roots in the Project view",
          },
          {
            kind: "toggle",
            key: "vcs.git.showSyncDetailsInProjectView",
            label: "Also show incoming/outgoing commits and local changes in the Project view",
          },
          {
            kind: "toggle",
            key: "vcs.git.includeUntrackedInProjectView",
            label: "Include untracked files in the local changes count in the Project view",
            hint: "Only affects the local changes count in the Project view. Untracked files stay in the Commit window.",
          },
          {
            kind: "toggle",
            key: "vcs.git.syncBranchOperations",
            label: "Execute branch operations on all repositories",
            hint: "Only applies to projects with several Git repositories.",
          },
          {
            kind: "toggle",
            key: "vcs.git.cliStatus",
            label: "Detect changes with the Git command line",
            hint: "Slower, but matches git status where encryption or file protection software makes files look modified.",
          },
        ],
      },
      {
        title: "Commit",
        options: [
          {
            kind: "toggle",
            key: "vcs.git.stagingArea",
            label: "Enable staging area",
            hint: "Commit works on the Git index: stage and unstage changes instead of checking them. Change lists are not used. Only for the non-modal commit interface.",
          },
          { kind: "toggle", key: "vcs.git.warnCrlf", label: "Warn if CRLF line separators are about to be committed" },
          {
            kind: "toggle",
            key: "vcs.git.warnDetachedHead",
            label: "Warn when committing in detached HEAD or during rebase",
          },
          {
            kind: "custom",
            label: "Warn when committing files larger than",
            keywords: ["MB"],
            component: LargeFilesRow,
          },
          {
            kind: "toggle",
            key: "vcs.git.warnBadFileNames",
            label: "Warn when committing files with names that might cause issues on other systems",
          },
          {
            kind: "toggle",
            key: "vcs.git.addCherryPickOrigin",
            label: "Record the source of cherry-picked commits from protected branches",
            hint: "Adds the source commit hash to the commit message.",
          },
          {
            kind: "custom",
            label: "On empty cherry-pick",
            keywords: ["Skip commit", "Create empty commit"],
            component: () => (
              <RadioRow
                k="vcs.git.emptyCherryPick"
                label="On empty cherry-pick"
                hint={<T>Applies to all projects.</T>}
                scope="global"
                choices={[
                  { value: "skip", label: "Skip commit" },
                  { value: "createEmpty", label: "Create empty commit" },
                ]}
              />
            ),
          },
          {
            kind: "toggle",
            key: "vcs.git.signOff",
            label: "Sign-off commit",
            hint: "Adds a Signed-off-by trailer by default; it can still be switched per commit in Commit Options.",
          },
        ],
      },
      {
        title: "Push",
        options: [
          {
            kind: "toggle",
            key: "vcs.git.autoUpdateOnPushRejected",
            label: "Auto-update if push of the current branch was rejected",
          },
          {
            kind: "custom",
            label: "Show Push dialog for Commit and Push",
            keywords: ["Show Push dialog only when committing to protected branches"],
            component: PushDialogRows,
          },
          { kind: "custom", label: "Protected branches", keywords: ["force push"], component: ProtectedBranchesRow },
        ],
      },
      {
        title: "Update",
        options: [
          {
            kind: "custom",
            label: "Update method",
            keywords: ["Merge", "Rebase", "pull"],
            component: GitUpdateMethodRow,
          },
          {
            kind: "custom",
            label: "Clean working tree using",
            keywords: ["Shelve", "Stash", "Smart Checkout"],
            component: () => (
              <RadioRow
                k="vcs.git.saveChangesPolicy"
                label="Clean working tree using"
                choices={[
                  { value: "shelve", label: "Shelve" },
                  { value: "stash", label: "Stash" },
                ]}
              />
            ),
          },
          {
            kind: "custom",
            label: "Explicitly check for incoming commits on remotes",
            keywords: ["Auto", "Always", "Never", "fetch", "check remote refs"],
            component: IncomingCheckRow,
          },
          {
            kind: "number",
            key: "vcs.git.incomingCheckInterval",
            label: "Check for incoming commits every",
            ...L.incomingCheckInterval,
            integer: true,
            unit: "min",
          },
          {
            kind: "custom",
            label: "Fetch tags",
            keywords: ["Auto", "Sync", "Always", "Never", "prune"],
            component: () => (
              <SettingSelect k="vcs.git.fetchTagsMode" label="Fetch tags" options={FETCH_TAGS} alignDetails />
            ),
          },
        ],
      },
      {
        title: "Passwords",
        options: [
          {
            kind: "custom",
            label: "Passwords",
            keywords: ["credentials", "remember", "forget", "https"],
            component: GitCredentialsRow,
          },
          {
            kind: "custom",
            label: "Let dev containers use my Git logins, name and email",
            component: () => (
              <BoundToggle
                k="vcs.git.shareWithContainers"
                scope="global"
                label="Let dev containers use my Git logins, name and email"
                hint="The container keeps no login. OpenIDEA asks once per project."
              />
            ),
          },
          {
            kind: "custom",
            label: "Dev containers that asked for Git logins",
            keywords: ["Allow", "Don't Allow", "credentials"],
            component: ContainerLoginsRow,
          },
        ],
      },
      {
        title: "Stash",
        options: [
          { kind: "toggle", key: "vcs.git.combineStashAndShelf", label: "Combine stashes and shelves in one tab" },
          {
            kind: "custom",
            label: "Compare stashed changes when showing a diff",
            keywords: ["With the local version of a file", "With the parent commit"],
            component: () => (
              <RadioRow
                k="vcs.git.stashDiffTarget"
                label="Compare stashed changes when showing a diff"
                hint={<T>Applies to all projects.</T>}
                scope="global"
                choices={[
                  { value: "local", label: "With the local version of a file" },
                  { value: "parent", label: "With the parent commit" },
                ]}
              />
            ),
          },
        ],
      },
    ],
  },
  {
    id: "vcs.shelf",
    title: "Shelf",
    order: 7,
    projectScope: true,
    keywords: ["shelve", "unshelve"],
    sections: [
      {
        options: [
          {
            kind: "toggle",
            key: "vcs.shelf.removeApplied",
            label: "Remove successfully applied files from the shelf",
          },
        ],
      },
    ],
  },
  {
    id: "vcs.issueNavigation",
    title: "Issue Navigation",
    order: 5,
    projectScope: true,
    keywords: ["issue", "tracker", "jira", "youtrack", "link"],
    sections: [
      {
        options: [
          { kind: "custom", label: "Issue ID", keywords: ["Issue Link", "regex"], component: IssueTable },
          {
            kind: "custom",
            label: "Add JIRA Pattern",
            keywords: ["Add YouTrack Pattern", "GitHub"],
            component: IssuePresets,
          },
        ],
      },
    ],
  },
];
