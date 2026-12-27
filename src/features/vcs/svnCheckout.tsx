/**
 * Get from VCS › Subversion as IntelliJ's svn4idea has it: the repository locations in one
 * tree (`RepositoryBrowserComponent`), Check Out of a folder there, the destination directory,
 * then the SVN Checkout Options dialog (`CheckoutOptionsDialog`). Its target strategies,
 * defaults and labels are IntelliJ's.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Commit, SvnDepth, SvnRemoteEntry } from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import {
  Button,
  Checkbox,
  Dialog,
  Icon,
  IconButton,
  Input,
  Radio,
  Select,
  Spinner,
  T,
  showContextMenu,
  type SelectOption,
} from "@/ui";
import { notifications } from "@/workbench/contributions";
import { confirmDialog, openDialog } from "./dialogs";
import { formatTime } from "./model";
import { errorMessage } from "./errorMessage";
import { addSvnLocation, discardSvnLocation, editSvnLocation, loadSvnLocations, useSvnLocations } from "./svnLocations";
import { joinSvnUrl, normalizeSvnUrl, validateSvnRevision } from "./svnUrls";
import commonStyles from "./common.module.css";
import styles from "./svn.module.css";
import checkoutStyles from "./svnCheckout.module.css";

// ---------------------------------------------------------------------------
// Destination targets (CheckoutOptionsDialog.fillTargetList)

const segmentsOf = (path: string) => path.split(/[/\\]+/).filter(Boolean);

function joinLocal(dir: string, segments: readonly string[]): string {
  if (!segments.length) return dir;
  const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return `${dir.replace(/[/\\]+$/, "")}${sep}${segments.join(sep)}`;
}

function localParent(dir: string): string | null {
  const trimmed = dir.replace(/[/\\]+$/, "");
  const at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (at < 0) return null;
  if (at === 0) return trimmed.length > 1 ? "/" : null;
  // `C:\work` → `C:\`
  return /^[a-zA-Z]:$/.test(trimmed.slice(0, at)) ? trimmed.slice(0, at + 1) : trimmed.slice(0, at);
}

const isFileSystemRoot = (dir: string) => /^([/\\]+|[a-zA-Z]:[/\\]*)$/.test(dir);
const baseName = (dir: string) => segmentsOf(dir).pop() ?? "";

/**
 * The folders a checkout of `relativePath` (its path in the repository) into `dir` may go to,
 * as IntelliJ's checkout strategies give them: `dir/<path>`, `dir` itself, `dir/<last folder>`,
 * `<parent of dir>/<path>` when `dir` is named as the path's first folder, and
 * `dir/<project>` for a `trunk`, `branches/x` or `tags/x`. Distinct, sorted as IntelliJ's
 * `File`s are.
 */
export function checkoutTargets(dir: string, relativePath: string): string[] {
  const rel = segmentsOf(relativePath);
  const last = rel.at(-1);
  const parent = localParent(dir);
  const isLayoutFolder = (name: string | undefined) =>
    name !== undefined && ["branches", "tags"].includes(name.toLowerCase());
  const candidates: Array<string | null> = [
    // SimpleCheckoutStrategy
    joinLocal(dir, rel),
    // CheckoutFolderToTheSameFolder
    isFileSystemRoot(dir) ? null : dir,
    // CreateDirectoryForFolderStrategy
    last === undefined ? null : joinLocal(dir, [last]),
    // CheckoutToTheDirectoryWithModuleName
    rel[0] !== undefined && baseName(dir) === rel[0] && parent !== null ? joinLocal(parent, rel) : null,
    // SvnTrunkCheckoutStrategy
    last?.toLowerCase() === "trunk" && rel.length > 1
      ? joinLocal(dir, rel.slice(0, -1))
      : isLayoutFolder(rel.at(-2)) && rel.length > 2
        ? joinLocal(dir, rel.slice(0, -2))
        : null,
  ];
  const out: string[] = [];
  for (const target of candidates) if (target !== null && !out.includes(target)) out.push(target);
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function urlPath(url: string): string {
  try {
    return segmentsOf(new URL(url).pathname)
      .map((s) => decodeURIComponent(s))
      .join("/");
  } catch {
    return "";
  }
}

/**
 * The path a checkout of `url` is named by: under `repositoryRoot`, its path from there; a
 * repository location itself (or a root that could not be read) by the URL's whole path, as
 * IntelliJ's `RepositoryBrowserDialog.doCheckout`.
 */
export function checkoutRelativePath(url: string, repositoryRoot: string | null): string {
  const clean = normalizeSvnUrl(url);
  const root = repositoryRoot ? normalizeSvnUrl(repositoryRoot) : null;
  if (!root || clean === root) return root ? "" : urlPath(clean);
  if (!clean.startsWith(`${root}/`)) return urlPath(clean);
  return segmentsOf(clean.slice(root.length))
    .map((s) => decodeURIComponent(s))
    .join("/");
}

// ---------------------------------------------------------------------------
// Repository location dialog (AddRepositoryLocationDialog)

/** Whether `url` is a URL svn could take (IntelliJ's "Could not parse url"). */
export function validRepositoryUrl(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\/[^\s]*$/i.test(url.trim()) && !/^[a-z][a-z0-9+.-]*:\/\/\/?$/i.test(url.trim());
}

function RepositoryLocationDialog({
  title,
  initial,
  onDone,
}: {
  title: string;
  initial: string;
  onDone: (url: string | null) => void;
}) {
  const [value, setValue] = useState(initial);
  const typed = useSvnLocations((s) => s.typed);
  const field = useRef<HTMLDivElement>(null);
  const invalid = validRepositoryUrl(value) ? null : "Could not parse url";
  const showHistory = () => {
    const rect = field.current?.getBoundingClientRect();
    if (!rect || !typed.length) return;
    showContextMenu(
      { x: rect.left, y: rect.bottom },
      [...typed].sort().map((url) => ({ label: url, verbatim: true, run: () => setValue(url) })),
    );
  };
  return (
    <Dialog
      open
      title={title}
      onClose={() => onDone(null)}
      width={520}
      buttons={[
        { label: "OK", role: "default", disabled: !!invalid, onClick: () => onDone(value.trim()) },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={commonStyles.form}>
        <label className={commonStyles.fieldLabel} htmlFor="svn-location-url">
          <T>Repository URL:</T>
        </label>
        <div ref={field} className={checkoutStyles.comboField}>
          <Input
            id="svn-location-url"
            data-autofocus
            mono
            className={styles.grow}
            value={value}
            invalid={!!invalid && value.trim().length > 0}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !invalid) onDone(value.trim());
            }}
          />
          <IconButton
            icon="chevron-down"
            size="normal"
            title="Recent repository URLs"
            disabled={!typed.length}
            onClick={showHistory}
          />
        </div>
        {invalid && value.trim() && <div className={commonStyles.error}>{tx(invalid)}</div>}
      </div>
    </Dialog>
  );
}

function askLocation(title: string, initial: string): Promise<string | null> {
  return new Promise((resolve) => {
    const close = openDialog(() => (
      <RepositoryLocationDialog
        title={title}
        initial={initial}
        onDone={(url) => {
          close();
          resolve(url);
        }}
      />
    ));
  });
}

// ---------------------------------------------------------------------------
// Repository tree (RepositoryBrowserComponent)

export interface SvnTreeSelection {
  url: string;
  kind: string;
  name: string;
  /** A repository location (a top-level node). */
  isRoot: boolean;
}

interface Row {
  entry: SvnTreeSelection;
  depth: number;
  meta: string;
}

const cacheKey = (url: string, rev: string | null) => `${normalizeSvnUrl(url)}@@${rev ?? "HEAD"}`;

/**
 * Every repository location as a top-level node, its folders (and, with `showFiles`, files)
 * read with `svn list` when expanded. The toolbar is IntelliJ's: Add Repository Location,
 * Edit Location URL…, Discard Location, Show/Hide Details, Refresh, Collapse All.
 */
export function SvnRepositoryTree({
  revision = null,
  showFiles = false,
  selected,
  onSelect,
  onActivate,
  onContextMenu,
  initialUrl,
  reload = null,
  onRefresh,
  disabled = false,
}: {
  revision?: string | null;
  showFiles?: boolean;
  selected: SvnTreeSelection | null;
  onSelect: (selection: SvnTreeSelection | null) => void;
  /** Enter on a row whose children need not be shown (a file, or `onActivate` taking it). */
  onActivate?: (selection: SvnTreeSelection) => void;
  onContextMenu?: (e: React.MouseEvent, selection: SvnTreeSelection) => void;
  /** Added as a location and selected when the tree opens. */
  initialUrl?: string;
  /** Reads `url`'s children again (after the repository changed there). */
  reload?: { url: string; tick: number } | null;
  /** Called when the user clicks the toolbar Refresh button. */
  onRefresh?: () => void;
  disabled?: boolean;
}) {
  const roots = useSvnLocations((s) => s.urls);
  const loaded = useSvnLocations((s) => s.loaded);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [children, setChildren] = useState<Record<string, SvnRemoteEntry[]>>({});
  const [loading, setLoading] = useState<Set<string>>(() => new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [details, setDetails] = useState(false);
  const seq = useRef(new Map<string, number>());
  const treeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void loadSvnLocations().then(async () => {
      const clean = initialUrl ? normalizeSvnUrl(initialUrl) : "";
      if (!clean) return;
      if (!useSvnLocations.getState().urls.includes(clean)) await addSvnLocation(clean).catch(() => {});
      onSelect({ url: clean, kind: "dir", name: clean, isRoot: true });
      // The location it was opened for shows its contents.
      setExpanded((s) => new Set(s).add(clean));
      fetchDir(clean);
    });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the initial location is added once
  }, []);

  const fetchDir = (url: string) => {
    const key = cacheKey(url, revision);
    const n = (seq.current.get(key) ?? 0) + 1;
    seq.current.set(key, n);
    setLoading((s) => new Set(s).add(key));
    setErrors(({ [key]: _, ...rest }) => rest);
    void call(commands.svnListUrl(nextRequestId(), normalizeSvnUrl(url), revision))
      .then((entries) => {
        if (seq.current.get(key) === n) setChildren((c) => ({ ...c, [key]: entries }));
      })
      .catch((e: unknown) => {
        if (seq.current.get(key) === n) setErrors((c) => ({ ...c, [key]: errorMessage(e) }));
      })
      .finally(() => {
        if (seq.current.get(key) !== n) return;
        setLoading((s) => {
          const next = new Set(s);
          next.delete(key);
          return next;
        });
      });
  };

  useEffect(() => {
    if (!reload) return;
    if (expanded.has(reload.url)) fetchDir(reload.url);
    else setChildren(({ [cacheKey(reload.url, revision)]: _, ...rest }) => rest);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- a reload request is handled once
  }, [reload]);

  // Another revision: the open folders show their children there.
  const shownRevision = useRef(revision);
  useEffect(() => {
    if (shownRevision.current === revision) return;
    shownRevision.current = revision;
    for (const url of expanded) if (!children[cacheKey(url, revision)]) fetchDir(url);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- runs when the revision changes
  }, [revision]);

  const toggle = (entry: SvnTreeSelection, open?: boolean) => {
    if (entry.kind !== "dir") return;
    const isOpen = expanded.has(entry.url);
    if (open === isOpen) return;
    setExpanded((s) => {
      const next = new Set(s);
      if (isOpen) next.delete(entry.url);
      else next.add(entry.url);
      return next;
    });
    if (!isOpen && !children[cacheKey(entry.url, revision)]) fetchDir(entry.url);
  };

  const rows = useMemo(() => {
    const out: Row[] = [];
    const walk = (url: string, depth: number) => {
      if (!expanded.has(url)) return;
      for (const child of children[cacheKey(url, revision)] ?? []) {
        if (!showFiles && child.kind !== "dir") continue;
        const childUrl = joinSvnUrl(url, child.name);
        const meta = [
          child.revision !== null ? `r${child.revision}` : "",
          child.author,
          child.timeMs ? formatTime(child.timeMs) : "",
        ]
          .filter(Boolean)
          .join(" · ");
        out.push({ entry: { url: childUrl, kind: child.kind, name: child.name, isRoot: false }, depth, meta });
        if (child.kind === "dir") walk(childUrl, depth + 1);
      }
    };
    for (const root of roots) {
      out.push({ entry: { url: root, kind: "dir", name: root, isRoot: true }, depth: 0, meta: "" });
      walk(root, 1);
    }
    return out;
  }, [roots, expanded, children, revision, showFiles]);

  /** The list shows the change at once; the settings file failing to save is reported. */
  const saving = (write: Promise<void>) =>
    write.catch((e: unknown) =>
      notifications().notify({
        group: "vcs",
        level: "error",
        title: tx("Cannot save the repository locations"),
        body: errorMessage(e),
      }),
    );
  const add = async () => {
    const url = await askLocation(tx("New Repository Location"), "http://");
    if (!url) return;
    void saving(addSvnLocation(url));
    onSelect({ url: normalizeSvnUrl(url), kind: "dir", name: normalizeSvnUrl(url), isRoot: true });
  };
  const edit = async () => {
    if (!selected?.isRoot) return;
    const url = await askLocation(tx("Edit Location URL"), selected.url);
    if (!url || normalizeSvnUrl(url) === selected.url) return;
    void saving(editSvnLocation(selected.url, url));
    onSelect({ url: normalizeSvnUrl(url), kind: "dir", name: normalizeSvnUrl(url), isRoot: true });
  };
  const discard = async () => {
    if (!selected?.isRoot) return;
    const ok = await confirmDialog({
      title: "Discard Location",
      message: tx`Would you like to discard the location '${selected.url}'?`,
      okLabel: "Discard",
    });
    if (!ok) return;
    void saving(discardSvnLocation(selected.url));
    onSelect(null);
  };
  const refresh = () => {
    const url = selected?.kind === "dir" ? selected.url : null;
    if (url && expanded.has(url)) fetchDir(url);
    else if (!url) for (const u of expanded) fetchDir(u);
    onRefresh?.();
  };

  const index = selected ? rows.findIndex((r) => r.entry.url === selected.url) : -1;
  const onKeyDown = (e: KeyboardEvent) => {
    const row = rows[index];
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = rows[Math.min(rows.length - 1, Math.max(0, index + (e.key === "ArrowDown" ? 1 : -1)))];
      if (next) onSelect(next.entry);
    } else if (row && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
      e.preventDefault();
      toggle(row.entry, e.key === "ArrowRight");
    } else if (row && e.key === "Enter") {
      e.preventDefault();
      if (onActivate) onActivate(row.entry);
      else toggle(row.entry);
    }
  };

  return (
    <div className={checkoutStyles.repositories}>
      <div className={checkoutStyles.toolbar}>
        <span className={checkoutStyles.toolbarLabel}>
          <T>Repositories:</T>
        </span>
        <span className={checkoutStyles.toolbarButtons} role="toolbar" aria-label={tx("Repositories")}>
          <IconButton
            icon="plus"
            size="small"
            title="Add Repository Location"
            disabled={disabled}
            onClick={() => void add()}
          />
          <IconButton
            icon="edit"
            size="small"
            title="Edit Location URL…"
            disabled={disabled || !selected?.isRoot}
            onClick={() => void edit()}
          />
          <IconButton
            icon="minus"
            size="small"
            title="Discard Location"
            disabled={disabled || !selected?.isRoot}
            onClick={() => void discard()}
          />
          <IconButton
            icon="eye"
            size="small"
            title="Show/Hide Details"
            aria-pressed={details}
            disabled={disabled}
            onClick={() => setDetails((d) => !d)}
          />
          <span className={checkoutStyles.separator} aria-hidden />
          <IconButton
            icon="refresh"
            size="small"
            title="Refresh"
            disabled={disabled || !roots.length}
            onClick={refresh}
          />
          <IconButton
            icon="collapse-all"
            size="small"
            title="Collapse All"
            disabled={disabled || !expanded.size}
            onClick={() => setExpanded(new Set())}
          />
        </span>
      </div>
      <div
        ref={treeRef}
        className={styles.browserTree}
        role="tree"
        aria-label={tx("Repositories")}
        tabIndex={rows.length ? 0 : -1}
        onKeyDown={onKeyDown}
      >
        {!loaded ? (
          <div className={styles.browserEmpty}>
            <Spinner />
          </div>
        ) : !roots.length ? (
          <div className={styles.browserEmpty}>
            <span>
              <T>No repository locations added.</T>
            </span>
            <button type="button" className={checkoutStyles.link} disabled={disabled} onClick={() => void add()}>
              <T>Add repository location</T>
            </button>
          </div>
        ) : (
          rows.map(({ entry, depth, meta }) => {
            const key = cacheKey(entry.url, revision);
            const open = expanded.has(entry.url);
            const error = errors[key];
            return (
              <div key={entry.url}>
                <div
                  role="treeitem"
                  aria-level={depth + 1}
                  aria-selected={selected?.url === entry.url}
                  aria-expanded={entry.kind === "dir" ? open : undefined}
                  className={styles.branchRow}
                  data-selected={selected?.url === entry.url || undefined}
                  style={{ paddingInlineStart: `calc(var(--space-2) + ${depth * 16}px)` }}
                  onClick={() => {
                    onSelect(entry);
                    treeRef.current?.focus();
                  }}
                  onDoubleClick={() => toggle(entry)}
                  onContextMenu={(e) => {
                    onSelect(entry);
                    onContextMenu?.(e, entry);
                  }}
                >
                  <span className={styles.browserRow}>
                    {entry.kind === "dir" ? (
                      <span
                        className={styles.disclosure}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggle(entry);
                        }}
                      >
                        <Icon name={open ? "chevron-down" : "chevron-right"} />
                      </span>
                    ) : (
                      <span className={styles.disclosureSpacer} />
                    )}
                    <Icon name={entry.kind === "dir" ? "folder" : "file"} />
                    <span className={styles.path}>{entry.name}</span>
                    {loading.has(key) ? (
                      <Spinner />
                    ) : (
                      details && meta && <span className={styles.browserMeta}>{meta}</span>
                    )}
                  </span>
                </div>
                {error && (
                  <div
                    className={commonStyles.error}
                    style={{ paddingInlineStart: `calc(var(--space-4) + ${(depth + 1) * 16}px)` }}
                  >
                    {error}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// SVN Checkout Options (CheckoutOptionsDialog)

/** IntelliJ's `DepthCombo` of a checkout, named as svn's `--depth` values: no "working copy" entry. */
export const CHECKOUT_DEPTHS: readonly SelectOption<SvnDepth>[] = (
  ["empty", "files", "immediates", "infinity"] as const
).map((depth) => ({ value: depth, label: depth, verbatim: true }));

export interface SvnCheckoutPlan {
  url: string;
  dest: string;
  /** `null`: HEAD. */
  revision: string | null;
  depth: SvnDepth;
  ignoreExternals: boolean;
}

/** Choose Revision: the URL's recent commits (SvnRevisionPanel's browse button). */
function RevisionChooser({ url, onDone }: { url: string; onDone: (revision: string | null) => void }) {
  const [commits, setCommits] = useState<Commit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void call(commands.svnRemoteLog(nextRequestId(), url, null, 100)).then(
      (list) => alive && setCommits(list),
      (e: unknown) => alive && setError(errorMessage(e)),
    );
    return () => {
      alive = false;
    };
  }, [url]);
  return (
    <Dialog
      open
      title="Choose Revision"
      onClose={() => onDone(null)}
      width={640}
      buttons={[
        { label: "OK", role: "default", disabled: !picked, onClick: () => onDone(picked) },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={checkoutStyles.revisions} role="listbox" aria-label={tx("Revisions")}>
        {error ? (
          <div className={commonStyles.error}>{error}</div>
        ) : !commits ? (
          <div className={styles.browserEmpty}>
            <Spinner />
          </div>
        ) : (
          commits.map((c) => (
            <div
              key={c.id}
              role="option"
              aria-selected={picked === c.id}
              className={styles.branchRow}
              data-selected={picked === c.id || undefined}
              onClick={() => setPicked(c.id)}
              onDoubleClick={() => onDone(c.id)}
            >
              <span className={styles.browserRow}>
                <span className={styles.revBadge}>r{c.id}</span>
                <span className={styles.path}>{c.summary || tx("(no comment)")}</span>
                <span className={styles.metaCell}>{c.author}</span>
                <span className={styles.metaCell}>{formatTime(c.timeMs)}</span>
              </span>
            </div>
          ))
        )}
      </div>
    </Dialog>
  );
}

export function SvnCheckoutOptionsDialog({
  url,
  dir,
  relativePath,
  initialRevision,
  onDone,
}: {
  url: string;
  /** The folder chosen as Destination Directory. */
  dir: string;
  relativePath: string;
  initialRevision?: string | null;
  onDone: (plan: SvnCheckoutPlan | null) => void;
}) {
  const [base, setBase] = useState(dir);
  const targets = useMemo(() => checkoutTargets(base, relativePath), [base, relativePath]);
  const [target, setTarget] = useState<string | null>(() => (targets.includes(dir) ? dir : (targets[0] ?? null)));
  const seeded = initialRevision?.trim() ?? "";
  const hasSeededRevision = Boolean(seeded && seeded.toUpperCase() !== "HEAD");
  const [specified, setSpecified] = useState(hasSeededRevision);
  const [revision, setRevision] = useState(hasSeededRevision ? seeded : "");
  const [choosing, setChoosing] = useState(false);
  const [depth, setDepth] = useState<SvnDepth>("infinity");
  const [externals, setExternals] = useState(true);
  const revisionText = specified ? revision.trim() || "HEAD" : "HEAD";
  const revisionInvalid = validateSvnRevision(revisionText) !== null;
  const ok = !!target && !revisionInvalid;
  const finish = () => {
    if (!ok) return;
    onDone({
      url,
      dest: target,
      revision: revisionText.toUpperCase() === "HEAD" ? null : revisionText,
      depth,
      ignoreExternals: !externals,
    });
  };
  const chooseDir = async () => {
    const { open } = await import("@/platform/dialog");
    const picked = await open({ directory: true, multiple: false, title: "Checkout Directory", defaultPath: base });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (!path) return;
    setBase(path);
    const next = checkoutTargets(path, relativePath);
    setTarget(next.includes(path) ? path : (next[0] ?? null));
  };
  return (
    <>
      <Dialog
        open
        title="SVN Checkout Options"
        onClose={() => onDone(null)}
        width={560}
        buttons={[
          { label: "OK", role: "default", disabled: !ok, onClick: finish },
          { label: "Cancel", role: "cancel" },
        ]}
      >
        <div className={checkoutStyles.options}>
          <span className={commonStyles.fieldLabel}>
            <T>Checkout:</T>
          </span>
          <span className={checkoutStyles.url} title={url}>
            {decodeURI(url)}
          </span>

          <span className={commonStyles.fieldLabel} id="svn-checkout-destination">
            <T>Destination:</T>
          </span>
          <div className={checkoutStyles.destination}>
            <div
              className={checkoutStyles.targets}
              role="listbox"
              aria-labelledby="svn-checkout-destination"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                e.preventDefault();
                const at = target ? targets.indexOf(target) : -1;
                const next = targets[Math.min(targets.length - 1, Math.max(0, at + (e.key === "ArrowDown" ? 1 : -1)))];
                if (next) setTarget(next);
              }}
            >
              {targets.map((t) => (
                <div
                  key={t}
                  role="option"
                  aria-selected={t === target}
                  className={styles.branchRow}
                  data-selected={t === target || undefined}
                  onClick={() => setTarget(t)}
                  onDoubleClick={() => {
                    setTarget(t);
                    finish();
                  }}
                >
                  <span className={styles.path}>{t}</span>
                </div>
              ))}
            </div>
            <Button className={checkoutStyles.browse} title={tx("Checkout Directory")} onClick={() => void chooseDir()}>
              …
            </Button>
          </div>

          <fieldset className={checkoutStyles.revision}>
            <legend>
              <T>Update/Switch to revision:</T>
            </legend>
            <Radio
              name="svn-checkout-revision"
              checked={!specified}
              onChange={() => setSpecified(false)}
              label="HEAD"
            />
            <div className={checkoutStyles.specified}>
              <Radio
                name="svn-checkout-revision"
                checked={specified}
                onChange={() => {
                  setSpecified(true);
                  if (!revision.trim()) setRevision("HEAD");
                }}
                label="Specified"
              />
              <Input
                mono
                aria-label={tx("Revision")}
                value={revision}
                disabled={!specified}
                invalid={specified && revisionInvalid}
                onChange={(e) => setRevision(e.target.value)}
              />
              <IconButton
                icon="history"
                size="normal"
                title="Choose Revision"
                disabled={!specified}
                onClick={() => setChoosing(true)}
              />
            </div>
            {specified && revisionInvalid && (
              <div className={commonStyles.error}>{tx`Invalid svn revision: ${revisionText}`}</div>
            )}
          </fieldset>

          <label
            className={commonStyles.fieldLabel}
            htmlFor="svn-checkout-depth"
            title={tx(
              'Replaces old "recursive" option. "Recursive"=false is equivalent to "immediates", "recursive"=true is equivalent to "infinity"',
            )}
          >
            <T>Depth:</T>
          </label>
          <Select<SvnDepth>
            id="svn-checkout-depth"
            aria-label={tx("Depth")}
            value={depth}
            options={CHECKOUT_DEPTHS}
            onChange={setDepth}
            className={checkoutStyles.depth}
          />

          <div className={checkoutStyles.externals}>
            <Checkbox checked={externals} onChange={setExternals} label="Include externals locations" />
          </div>
        </div>
      </Dialog>
      {choosing && (
        <RevisionChooser
          url={url}
          onDone={(rev) => {
            setChoosing(false);
            if (rev) setRevision(rev);
          }}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// The flow

/** Destination Directory: the folder chosen before the options (IntelliJ's `selectFile`). */
export async function chooseCheckoutDirectory(defaultPath?: string): Promise<string | null> {
  const { open } = await import("@/platform/dialog");
  const picked = await open({
    directory: true,
    multiple: false,
    title: tx("Destination Directory"),
    defaultPath: defaultPath || undefined,
  });
  return (Array.isArray(picked) ? picked[0] : picked) ?? null;
}

/** The repository path a checkout of `selection` is named by (reads the repository root of a folder). */
export async function relativePathOf(selection: SvnTreeSelection): Promise<string> {
  if (selection.isRoot) return checkoutRelativePath(selection.url, null);
  const root = await call(commands.svnUrlRepositoryRoot(nextRequestId(), selection.url)).catch(() => null);
  return checkoutRelativePath(selection.url, root);
}

/**
 * Check Out from a dialog shown with `openDialog`: Destination Directory, then SVN Checkout
 * Options. Null when either is cancelled.
 */
export async function askSvnCheckout(
  selection: SvnTreeSelection,
  defaultPath?: string,
  initialRevision?: string | null,
): Promise<SvnCheckoutPlan | null> {
  const relativePath = await relativePathOf(selection);
  const dir = await chooseCheckoutDirectory(defaultPath);
  if (!dir) return null;
  return new Promise((resolve) => {
    const close = openDialog(() => (
      <SvnCheckoutOptionsDialog
        url={selection.url}
        dir={dir}
        relativePath={relativePath}
        initialRevision={initialRevision}
        onDone={(plan) => {
          close();
          resolve(plan);
        }}
      />
    ));
  });
}
