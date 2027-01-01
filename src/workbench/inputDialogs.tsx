/**
 * Promise-based input dialogs for shell and feature actions (IDEA's
 * `Messages.showInputDialog` and a simple chooser):
 *
 *   const name = await promptInput({ title: "Save Layout", label: "Name:" });
 *   const picked = await chooseItem({ title: "Delete Layout", items: names });
 *
 * Rendered by `InputDialogsHost` (in `OverlayHost`).
 */
import { useFormFactor } from "@/platform/formFactor";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { create } from "zustand";
import { registerHostPathChooser, type HostPathOptions } from "@/platform/choosePath";
import { t, tx, VerbatimTextContext } from "@/platform/i18n";
import { call, commands, isErrorKind, type FileEntry } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { Button, Checkbox, Dialog, Given, Icon, IconButton, Input, List, T } from "@/ui";
import { fuzzyMatch } from "@/ui/match";
import { listNavigate } from "@/ui/List";
import { confirm } from "./messages";
import styles from "./inputDialogs.module.css";

export interface PromptInputOptions {
  title: string;
  label?: string;
  initial?: string;
  placeholder?: string;
  okLabel?: string;
  /** An error message for `value`, or null when valid (default: must not be blank). */
  validate?: (value: string) => string | null;
  /** Validate on submission without closing the dialog; cancelling aborts pending validation. */
  submit?: (value: string, signal: AbortSignal) => Promise<string | null>;
  /** Initial server validation error. */
  error?: string;
  /** Extra content under the field (hints). */
  hint?: ReactNode;
  /** Closes the dialog as cancelled when aborted. */
  signal?: AbortSignal;
  /** Resolve with the text as typed instead of trimmed. */
  keepWhitespace?: boolean;
  /** A multi-line field: Enter adds a line, Cmd/Ctrl+Enter confirms. */
  multiline?: boolean;
  /** A password field (characters hidden). */
  secret?: boolean;
  /** Title, text and labels come from outside the IDE (a plugin) and are shown as written. */
  verbatim?: boolean;
}

export interface ChooseItemOptions {
  title: string;
  items: readonly string[];
  /** Shown when `items` is empty. */
  empty?: string;
}

export interface PickItemsOptions {
  title: string;
  items: readonly { key: string; label: string; description?: string | null }[];
  multiple: boolean;
  /** Closes the dialog as cancelled when aborted. */
  signal?: AbortSignal;
  /** Title, text and labels come from outside the IDE (a plugin) and are shown as written. */
  verbatim?: boolean;
  /**
   * Show a filter field above the list, where typing narrows the candidates and the arrows move
   * the selection. Off by default: a caller that passes a handful of fixed items gets the plain
   * list it always had, with the arrows and Enter doing what they did.
   */
  filter?: boolean;
  /** The filter field's placeholder; only read with `filter`. */
  filterPlaceholder?: string;
  /**
   * Show the filter field only when there are at least this many items. Ignored when `filter` is
   * set, since that asks for it outright.
   */
  filterFrom?: number;
  /**
   * Lists candidates for the typed query instead of a fixed list (a server's dynamic enum):
   * the filter field always shows and `items` is ignored. May throw to show its message;
   * an aborted fetch is retried with the next keystroke.
   */
  fetch?: (query: string, signal: AbortSignal) => Promise<PickItemsOptions["items"]>;
  /** Keep loaded items searchable across queries and append pages by stable key. */
  search?: (
    text: string,
    cursor: string | null,
    signal: AbortSignal,
  ) => Promise<{
    items: PickItemsOptions["items"];
    next: string | null;
  }>;
  /** An error line above the list, e.g. the server's rejection of the answer being corrected. */
  error?: string;
}

/**
 * A plain `pick` is a list you arrow through, which is fine for a handful of choices and
 * unworkable above a screenful. Rather than give plugins a second entry point, the field appears
 * once the list is long enough to need it.
 */
const FILTER_FROM = 15;

/** How long a fetched pick waits after a keystroke before asking again; typing a word is one fetch. */
const FILTER_DEBOUNCE_MS = 150;

const SCHEME_HOST = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i;

/**
 * The strings to try a query against, most specific first.
 *
 * A plugin that lists URLs gets pasted full addresses — `http://localhost:8080/api/notes` — while
 * the label it renders is the path alone, so a plain substring search finds nothing: the host is
 * not in the text. Dropping the scheme and authority leaves the part the label actually holds.
 *
 * The path is then offered with `{id}`-style placeholders and numeric segments collapsed, because
 * the caller types the concrete value an address has, not the pattern the route was declared with.
 * Both forms are tried so either spelling of the same route matches.
 */
function queryForms(query: string): string[] {
  const bare = query.replace(SCHEME_HOST, "");
  const forms = [query];
  if (bare !== query) forms.push(bare);
  // No digit-run match is needed: a path segment that is all digits is the concrete form of a parameter.
  const loosened = bare.replace(/\/\d+(?=\/|$)/g, "/{id}");
  if (loosened !== bare) forms.push(loosened);
  return forms;
}

type Request =
  | { kind: "prompt"; id: number; options: PromptInputOptions; resolve: (v: string | null) => void }
  | { kind: "choose"; id: number; options: ChooseItemOptions; resolve: (v: string | null) => void }
  | { kind: "pick"; id: number; options: PickItemsOptions; resolve: (v: string[] | null) => void }
  | { kind: "path"; id: number; options: HostPathOptions; resolve: (v: string[] | null) => void };

const useInputDialogs = create<{ stack: Request[] }>(() => ({ stack: [] }));
let seq = 0;

function open<T>(
  make: (id: number, finish: (v: T | null) => void) => Request,
  signal?: AbortSignal,
): Promise<T | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(null);
    const id = ++seq;
    const finish = (v: T | null) => {
      signal?.removeEventListener("abort", cancel);
      useInputDialogs.setState((s) => ({ stack: s.stack.filter((r) => r.id !== id) }));
      resolve(v);
    };
    const cancel = () => finish(null);
    signal?.addEventListener("abort", cancel);
    useInputDialogs.setState((s) => ({ stack: [...s.stack, make(id, finish as never)] }));
  });
}

/** A text field dialog; resolves with the trimmed value, or null when cancelled. */
export function promptInput(options: PromptInputOptions): Promise<string | null> {
  return open<string>((id, resolve) => ({ kind: "prompt", id, options, resolve }), options.signal);
}

/** A list to pick one entry from; resolves with it, or null when cancelled. */
export function chooseItem(options: ChooseItemOptions): Promise<string | null> {
  return open<string>((id, resolve) => ({ kind: "choose", id, options, resolve }));
}

/** A list to pick one or more entries from; resolves with their keys, or null when cancelled. */
export function pickItems(options: PickItemsOptions): Promise<string[] | null> {
  return open<string[]>((id, resolve) => ({ kind: "pick", id, options, resolve }), options.signal);
}

/** A file or folder on the host this window's commands run on, browsed in the IDE (a remote window's chooser). */
function choosePathOnHost(options: HostPathOptions): Promise<string[] | null> {
  return open<string[]>((id, resolve) => ({ kind: "path", id, options, resolve }), options.signal);
}

registerHostPathChooser(choosePathOnHost);

export function InputDialogsHost() {
  const stack = useInputDialogs((s) => s.stack);
  return (
    <>
      {stack.map((r) =>
        r.kind === "prompt" ? (
          <VerbatimTextContext.Provider key={r.id} value={!!r.options.verbatim}>
            <PromptDialog options={r.options} done={r.resolve} />
          </VerbatimTextContext.Provider>
        ) : r.kind === "choose" ? (
          <ChooseDialog key={r.id} options={r.options} done={r.resolve} />
        ) : r.kind === "path" ? (
          <PathDialog key={r.id} options={r.options} done={r.resolve} />
        ) : (
          <VerbatimTextContext.Provider key={r.id} value={!!r.options.verbatim}>
            <PickDialog options={r.options} done={r.resolve} />
          </VerbatimTextContext.Provider>
        ),
      )}
    </>
  );
}

const notBlank = (v: string) => (v.trim() ? null : "Value must not be empty");

function PromptDialog({ options, done }: { options: PromptInputOptions; done: (v: string | null) => void }) {
  const [value, setValue] = useState(options.initial ?? "");
  const [touched, setTouched] = useState(false);
  const [serverError, setServerError] = useState(options.error ?? null);
  const [pending, setPending] = useState(false);
  const validation = useRef<AbortController | null>(null);
  useEffect(() => () => validation.current?.abort(), []);
  const localError = (options.validate ?? notBlank)(value);
  const error = localError ?? serverError;
  const close = () => {
    validation.current?.abort();
    done(null);
  };
  const submit = async () => {
    setTouched(true);
    if (localError || validation.current) return;
    const result = options.keepWhitespace ? value : value.trim();
    if (!options.submit) return done(result);
    const controller = new AbortController();
    validation.current = controller;
    setPending(true);
    try {
      const message = await options.submit(result, controller.signal);
      if (controller.signal.aborted) return;
      setServerError(message);
      if (!message) done(result);
    } catch (e) {
      if (!controller.signal.aborted) setServerError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!controller.signal.aborted) {
        validation.current = null;
        setPending(false);
      }
    }
  };
  return (
    <Dialog
      open
      blockWorkbenchShortcuts
      title={options.title}
      onClose={close}
      width={420}
      buttons={[
        {
          label: options.okLabel ?? tx("OK"),
          role: "default",
          disabled: !!localError || pending,
          onClick: () => void submit(),
        },
        { label: t("common.cancel"), role: "cancel" },
      ]}
    >
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {options.label && (
          <label className={styles.label}>
            <Given>{options.label}</Given>
          </label>
        )}
        {options.multiline ? (
          <textarea
            data-autofocus
            aria-label={options.label ?? options.title}
            className={styles.area}
            rows={5}
            value={value}
            placeholder={options.placeholder}
            disabled={pending}
            aria-invalid={(touched || !!serverError) && !!error}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
                e.preventDefault();
                void submit();
              }
            }}
            onChange={(e) => {
              setTouched(true);
              setValue(e.target.value);
              setServerError(null);
            }}
          />
        ) : (
          <Input
            data-autofocus
            aria-label={options.label ?? options.title}
            type={options.secret ? "password" : undefined}
            value={value}
            placeholder={options.placeholder}
            disabled={pending}
            invalid={(touched || !!serverError) && !!error}
            onChange={(e) => {
              setTouched(true);
              setValue(e.target.value);
              setServerError(null);
            }}
          />
        )}
        {(touched || !!serverError) && error && (
          <div className={styles.error}>
            <T>{error}</T>
          </div>
        )}
        {options.hint && <div className={styles.hint}>{options.hint}</div>}
      </form>
    </Dialog>
  );
}

function ChooseDialog({ options, done }: { options: ChooseItemOptions; done: (v: string | null) => void }) {
  const [active, setActive] = useState(0);
  const pick = options.items[active];
  return (
    <Dialog
      open
      blockWorkbenchShortcuts
      title={options.title}
      onClose={() => done(null)}
      width={360}
      buttons={[
        { label: "OK", role: "default", disabled: pick === undefined, onClick: () => pick !== undefined && done(pick) },
        { label: t("common.cancel"), role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <List
          items={options.items}
          getKey={(item) => item}
          activeIndex={active}
          onActiveChange={setActive}
          onActivate={(item) => done(item)}
          className={styles.list}
          aria-label={options.title}
          empty={
            <div className={styles.hint}>
              <T>{options.empty ?? "Nothing to choose from"}</T>
            </div>
          }
          renderItem={(item, state) => <div className={state.active ? styles.activeRow : styles.row}>{item}</div>}
        />
      </div>
    </Dialog>
  );
}

function mergePickItems(previous: PickItemsOptions["items"], page: PickItemsOptions["items"]) {
  const byKey = new Map(previous.map((item) => [item.key, item]));
  for (const item of page) byKey.set(item.key, item);
  return [...byKey.values()];
}

function usePickerSearch({ items, search, fetch }: PickItemsOptions, query: string) {
  const [loaded, setLoaded] = useState<PickItemsOptions["items"]>(() => (search ? mergePickItems([], items) : []));
  const [matches, setMatches] = useState<ReadonlySet<string>>(new Set());
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<{ cursor: string | null; delay: number } | null>(
    fetch ? { cursor: null, delay: FILTER_DEBOUNCE_MS } : null,
  );
  const narrow = (text: string) => {
    // A dynamic enum replaces the list. A paginated search keeps local choices selectable.
    if (fetch) setLoaded([]);
    setMatches(new Set());
    setNext(null);
    setError(null);
    setPending(fetch || text.trim() ? { cursor: null, delay: FILTER_DEBOUNCE_MS } : null);
  };
  useEffect(() => {
    if (!pending) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        if (fetch) {
          const result = await fetch(query, signal);
          if (!signal.aborted) setLoaded(result);
          return;
        }
        if (!search) return;
        const page = await search(query.trim(), pending.cursor, signal);
        if (signal.aborted) return;
        setLoaded((prev) => mergePickItems(prev, page.items));
        // A server may match fields that aren't part of the visible label.
        setMatches((prev) => new Set([...prev, ...page.items.map((i) => i.key)]));
        setNext(page.next);
      } catch (e) {
        if (!signal.aborted) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!signal.aborted) setPending(null);
      }
    }, pending.delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [fetch, search, query, pending]);
  const load = () => {
    setError(null);
    setPending({ cursor: next, delay: 0 });
  };
  const all = search || fetch ? loaded : items;
  return { all, matches, narrow, next, error, load, loading: pending !== null };
}

function PickDialog({ options, done }: { options: PickItemsOptions; done: (v: string[] | null) => void }) {
  const [active, setActive] = useState(0);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  const remote = usePickerSearch(options, query);
  const loading = !!options.fetch && remote.loading;
  // A long list gets the field without asking; a short one keeps the arrows-only behaviour every
  // existing caller has, so nothing changes for a dialog with five choices. A fetched list always
  // filters: its entries only exist in answer to the query.
  const filtering =
    options.fetch || options.search
      ? true
      : (options.filter ?? options.items.length >= (options.filterFrom ?? FILTER_FROM));
  const toggle = (key: string) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  // A filtered pick keeps every item reachable by typing, so a checked item that the current
  // query hides is still returned from the full set of loaded items.
  const { all } = remote;
  const items = useMemo(() => {
    if (options.fetch || !filtering || !query.trim()) return all;
    const q = query.trim();
    const needles = queryForms(q);
    return all.filter((i) => {
      if (remote.matches.has(i.key)) return true;
      if (needles.some((n) => fuzzyMatch(i.label, n))) return true;
      const description = i.description;
      return !!description && needles.some((n) => fuzzyMatch(description, n));
    });
  }, [filtering, options.fetch, all, remote.matches, query]);
  // The selection returns to the first match as the query narrows, so Enter acts on what is shown.
  // Reset from the change that causes it rather than from an effect, which would render twice.
  const narrow = (value: string) => {
    if ((options.fetch || options.search) && value !== query) remote.narrow(value);
    setQuery(value);
    setActive(0);
  };
  const picked = options.multiple ? all.filter((i) => checked.has(i.key)).map((i) => i.key) : [];
  const activeKey = items[active]?.key;
  const confirm = () => {
    if (loading) return;
    if (options.multiple) return done(picked);
    if (activeKey !== undefined) done([activeKey]);
  };
  // With a filter field the rows are not focusable, so the keys a list would handle arrive here.
  const onFilterKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "PageDown" || e.key === "PageUp") {
      e.preventDefault();
      const next = listNavigate(e.key, { items, active, wrap: false });
      if (next !== null) setActive(next);
      return;
    }
    if (e.key === "Enter" && (!options.search || !e.nativeEvent.isComposing)) {
      e.preventDefault();
      if (options.search && options.multiple && !e.ctrlKey && !e.metaKey) {
        if (activeKey !== undefined) toggle(activeKey);
        return;
      }
      confirm();
      return;
    }
    // Escape must reach the dialog, which cancels; every other key stays in the field.
    if (e.key !== "Escape") e.stopPropagation();
  };
  return (
    <Dialog
      open
      blockWorkbenchShortcuts
      title={options.title}
      onClose={() => done(null)}
      width={420}
      buttons={[
        {
          label: tx("OK"),
          role: "default",
          disabled: loading || (!options.multiple && activeKey === undefined),
          onClick: confirm,
        },
        { label: t("common.cancel"), role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        {options.error && (
          <div className={styles.error}>
            {options.verbatim ? <Given>{options.error}</Given> : <T>{options.error}</T>}
          </div>
        )}
        {filtering && (
          <Input
            data-autofocus
            className={styles.filterInput}
            aria-label={options.filterPlaceholder ?? options.title}
            placeholder={options.filterPlaceholder}
            value={query}
            onChange={(e) => narrow(e.target.value)}
            onKeyDown={onFilterKeyDown}
          />
        )}
        <List
          items={items}
          getKey={(item) => item.key}
          activeIndex={active}
          onActiveChange={setActive}
          // With a filter field the focus belongs to it; the rows still respond to the mouse.
          focusable={!filtering}
          onActivate={(item, _index, e) => {
            if (!options.multiple) return done([item.key]);
            if (e.type === "keydown") toggle(item.key);
          }}
          rowHeight={all.some((i) => i.description) ? 36 : 24}
          className={styles.list}
          aria-label={options.title}
          empty={
            <div className={styles.hint}>
              {options.fetch && remote.error ? (
                <div role="alert" className={styles.error}>
                  <Given>{remote.error}</Given>
                </div>
              ) : options.search && (remote.loading || remote.error !== null) ? null : loading ? (
                <T>Loading…</T>
              ) : filtering && query.trim() ? (
                <T>Nothing matches the filter</T>
              ) : (
                <T>Nothing to choose from</T>
              )}
            </div>
          }
          renderItem={(item, state) => (
            <div className={state.active ? styles.activeRow : styles.row}>
              {options.multiple ? (
                <Checkbox checked={checked.has(item.key)} onChange={() => toggle(item.key)} label={item.label} />
              ) : (
                item.label
              )}
              {item.description && <div className={styles.hint}>{item.description}</div>}
            </div>
          )}
        />
        {options.search && (
          <div className={styles.searchStatus} role="status">
            {options.multiple && <span>{tx("{length} selected").replace("{length}", String(picked.length))}</span>}
            {remote.loading ? (
              <span>{tx("Loading…")}</span>
            ) : remote.error !== null ? (
              <>
                <span className={styles.error} title={remote.error}>
                  <Given>{remote.error}</Given>
                </span>
                <Button size="small" onClick={remote.load}>
                  {tx("Retry")}
                </Button>
              </>
            ) : remote.next !== null ? (
              <Button size="small" onClick={remote.load}>
                {tx("Load more")}
              </Button>
            ) : null}
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** The folder that holds `path` (either separator), or null at a root. */
export function parentPath(path: string): string | null {
  if (/^(?:[\\/]+|[A-Za-z]:[\\/]*)$/.test(path)) return null;
  const posix = path.startsWith("/") && !path.startsWith("//");
  const trimmed = path.replace(posix ? /\/+$/ : /[\\/]+$/, "");
  const slash = trimmed.lastIndexOf("/");
  const cut = posix ? slash : Math.max(slash, trimmed.lastIndexOf("\\"));
  if (cut < 0) return null;
  const parent = trimmed.slice(0, cut);
  // `/a` → `/`; `C:\a` → `C:\`.
  if (!parent || /^[A-Za-z]:$/.test(parent)) return parent + trimmed[cut];
  return parent === trimmed ? null : parent;
}

function PathDialog({ options, done }: { options: HostPathOptions; done: (v: string[] | null) => void }) {
  type Entry = Pick<FileEntry, "name" | "path" | "kind" | "targetKind">;
  const { ssh } = options;
  const root = useProject((s) => (ssh ? "~" : (s.project?.root ?? null)));
  const title =
    options.title ?? (options.save ? tx("Save As") : options.directory ? tx("Choose Directory…") : tx("Choose File…"));
  const [dir, setDir] = useState<string | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [active, setActive] = useState(-1);
  const [value, setValue] = useState(options.defaultPath || root || "");
  const [selected, setSelected] = useState<string[]>([]);
  // What was typed after the last separator: the list shows only the names starting with it.
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const request = useRef(0);

  const inDir = (dir: string, name: string) => `${ipcPath(dir).replace(/\/$/, "")}/${name}`;
  const isAbsolute = (path: string) =>
    (!!ssh && (path === "~" || path.startsWith("~/"))) || /^(?:\/|[A-Za-z]:\/)/.test(ipcPath(path));
  const isDir = (e: Entry) => e.kind === "dir" || (e.kind === "symlink" && e.targetKind === "dir");
  const nameOf = (path: string) => ipcPath(path).split("/").at(-1) ?? "";
  const accepts = (entry: Entry) =>
    isDir(entry) ||
    (!options.directory &&
      (!options.filters?.length ||
        options.filters.some(({ extensions }) =>
          extensions.some((ext) => ext === "*" || entry.name.toLowerCase().endsWith(`.${ext.toLowerCase()}`)),
        )));
  /** Lists `path`; `typing`: the folder of what is being typed, which stays in the field. */
  const visit = async (path: string, filename = "", typing = false) => {
    const id = ++request.current;
    setLoading(true);
    try {
      const listed: Entry[] = ssh
        ? (await call(commands.remoteBootstrapList(ssh, path))).map((e) => ({
            name: e.name,
            path: e.path,
            kind: e.isDir ? "dir" : "file",
          }))
        : await call(commands.fsReadDir(path));
      if (id !== request.current) return true;
      const shown = listed
        .filter(accepts)
        .sort((a, b) => Number(isDir(b)) - Number(isDir(a)) || a.name.localeCompare(b.name));
      // SFTP returns absolute paths. Allow going up from the login directory too.
      const folder = ssh && path.startsWith("~") && listed[0] ? (parentPath(listed[0].path) ?? path) : path;
      setDir(folder);
      setEntries(shown);
      setActive(-1);
      if (!typing) {
        setValue(filename ? inDir(folder, filename) : folder);
        setTyped("");
      }
      setError(null);
      return true;
    } catch (e) {
      // A folder that doesn't exist (yet) while typing is not an error: OK says so.
      if (id === request.current && !typing) setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      if (id === request.current) setLoading(false);
    }
  };

  useEffect(() => {
    const initial = options.defaultPath || root || "/";
    const start = root && !isAbsolute(initial) ? inDir(root, initial) : initial;
    if (options.save && start !== root) {
      void visit(parentPath(start) ?? root ?? "/", nameOf(start));
      return;
    }
    // A file path starts in its folder, with the file in the field.
    void visit(start).then((ok) => {
      const parent = parentPath(start);
      if (!ok && parent) void visit(parent).then((found) => found && !options.directory && setValue(start));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const move = (path: string) => visit(path, options.save && value !== dir ? nameOf(value) : "");
  const toggle = (path: string) =>
    setSelected((paths) => (paths.includes(path) ? paths.filter((p) => p !== path) : [...paths, path]));
  const choose = (entry: Entry) => {
    if (isDir(entry)) void move(entry.path);
    else if (options.multiple) toggle(entry.path);
    else if (options.save) setValue(entry.path);
    else done([entry.path]);
  };
  const submit = async () => {
    const input = value.trim();
    if (loading || submitting) return;
    if (options.multiple && selected.length) return done(selected);
    if (!input) return;
    const path = dir && !isAbsolute(input) ? inDir(dir, input) : input;
    setSubmitting(true);
    try {
      if (ssh) {
        if (path !== dir) await call(commands.remoteBootstrapList(ssh, path));
        return done([path]);
      }
      const kind = await call(commands.fsEntryKind(path));
      const folder = kind === "dir";
      if (options.directory) return folder ? done([path]) : setError(tx("Choose a folder"));
      if (folder && !options.allowDirectory) return void visit(path);
      if (
        !options.save ||
        (await confirm({
          title,
          message: tx`File '${nameOf(path)}' already exists. Do you want to overwrite it?`,
          ok: "Overwrite",
        }))
      )
        done([path]);
    } catch (e) {
      if (options.save && isErrorKind(e, "notFound")) done([path]);
      else setError((ssh || options.save) && e instanceof Error ? e.message : tx("No such file or folder"));
    } finally {
      setSubmitting(false);
    }
  };
  /** Typing a path opens the folder it names and narrows the list to what follows the last `/`. */
  const type = (text: string) => {
    setValue(text);
    setError(null);
    setActive(-1);
    const path = ipcPath(text);
    const cut = path.lastIndexOf("/");
    if (cut < 0) {
      // A bare name is looked for in the folder shown.
      setTyped(options.save ? "" : path);
      return;
    }
    setTyped(options.save ? "" : path.slice(cut + 1));
    const folder = path.slice(0, cut + 1);
    const target = /^(?:\/|[A-Za-z]:\/)$/.test(folder) ? folder : folder.slice(0, -1);
    const absolute = isAbsolute(target) ? target : dir ? inDir(dir, target) : null;
    if (absolute && ipcPath(absolute) !== ipcPath(dir ?? "")) void visit(absolute, "", true);
  };
  const shown = useMemo(() => {
    const prefix = typed.toLowerCase();
    return prefix ? entries.filter((e) => e.name.toLowerCase().startsWith(prefix)) : entries;
  }, [entries, typed]);
  const up = dir === null ? null : parentPath(dir);
  const touch = useFormFactor((s) => s.touch);

  return (
    <Dialog
      open
      blockWorkbenchShortcuts
      title={title}
      onClose={() => done(null)}
      width={520}
      buttons={[
        {
          label: tx("OK"),
          role: "default",
          disabled: loading || submitting || (!value.trim() && !selected.length),
          onClick: () => void submit(),
        },
        { label: t("common.cancel"), role: "cancel" },
      ]}
    >
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className={styles.pathRow}>
          <IconButton
            icon="arrow-up"
            title={tx("Parent Folder")}
            disabled={!up || loading}
            onClick={() => up && void move(up)}
          />
          <Input
            data-autofocus
            className={styles.pathInput}
            aria-label={title}
            value={value}
            invalid={!!error}
            onChange={(e) => type(e.target.value)}
          />
        </div>
        <List
          items={shown}
          getKey={(e) => e.path}
          activeIndex={active}
          onActiveChange={(i) => {
            setActive(i);
            const entry = shown[i];
            if (entry && (!options.save || !isDir(entry))) setValue(entry.path);
          }}
          // A click selects; a double click or Enter opens the folder or chooses the file. A tap
          // opens it: there is no double click to a finger (✓ chooses the folder shown).
          onActivate={(entry, _i, e) => (e.type !== "click" || e.detail > 1 || touch) && choose(entry)}
          className={styles.pathList}
          aria-label={dir ?? title}
          empty={
            <div className={styles.hint}>
              <T>{loading ? "Loading…" : typed ? "Nothing matches the filter" : "Empty folder"}</T>
            </div>
          }
          renderItem={(entry, state) => (
            <div className={`${state.active ? styles.activeRow : styles.row} ${styles.entry}`}>
              <Icon name={isDir(entry) ? "folder" : "file"} />
              {options.multiple && (options.directory || options.allowDirectory || !isDir(entry)) ? (
                <Checkbox
                  label={<Given>{entry.name}</Given>}
                  checked={selected.includes(entry.path)}
                  onChange={() => toggle(entry.path)}
                />
              ) : (
                <span className={styles.entryName}>{entry.name}</span>
              )}
            </div>
          )}
        />
        {error && (
          <div className={styles.error}>
            <T>{error}</T>
          </div>
        )}
      </form>
    </Dialog>
  );
}
