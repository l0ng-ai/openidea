/**
 * The connect dialog's Project directory: completes what is typed from the folders the host
 * lists, once the host is connected (Browse, an open project). Any other text stays allowed.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTx } from "@/platform/i18n";
import { isImeKey } from "@/platform/ime";
import {
  call,
  callDesktop,
  commands,
  IpcError,
  isTauri,
  nextRequestId,
  type Folders,
  type IdeError,
  type RemoteTarget,
} from "@/platform/ipc";
import { Icon, Input, List, listNavigate, Popup, Spinner } from "@/ui";
import { useRowHeight } from "@/ui/density";
import { typedDirectory } from "./model";
import styles from "./RemoteDev.module.css";

const ROW_HEIGHT = 22;
const MAX_ROWS = 8;
const TYPING_PAUSE_MS = 150;
const SHOW_LOADING_MS = 400;

/** What came back for `key`; without `folders` or an `error` the host is still being asked. */
interface Answer {
  key: string;
  /** `null`: not connected to the host. */
  folders?: Folders | null;
  error?: Pick<IdeError, "kind" | "message">;
}

/** Whether the host said which directories there are, so asking again would tell nothing new. */
const isKnown = ({ folders, error }: Answer) =>
  folders?.complete || error?.kind === "notFound" || error?.kind === "permissionDenied";

/**
 * What to show once `next` came for a directory whose names are `shown`: only a full answer takes
 * any away. Half an answer adds to them, and a failure leaves them.
 */
function withShown(shown: Answer | null, next: Answer): Answer {
  if (shown?.key !== next.key || !shown.folders?.names.length || next.folders?.complete) return next;
  const names = new Set([...shown.folders.names, ...(next.folders?.names ?? [])]);
  return { key: next.key, folders: { names: [...names], complete: false } };
}

const comparable = (name: string) => name.normalize().toLowerCase();

export function DirectoryInput({
  id,
  className,
  value,
  onChange,
  target,
  disabled,
}: {
  id: string;
  className?: string;
  value: string;
  onChange: (path: string) => void;
  /** Whose folders complete the path; `null`: none is chosen. */
  target: RemoteTarget | null;
  disabled?: boolean;
}) {
  const tx = useTx();
  const listId = useId();
  const rowHeight = useRowHeight(ROW_HEIGHT);
  const input = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  // Only what the user types or completes opens the list, not a path Browse fills in.
  const [completing, setCompleting] = useState(false);
  const [answer, setAnswer] = useState<Answer | null>(null);
  // Counts up to ask again about the same directory.
  const [attempt, setAttempt] = useState(0);
  const asking = useRef(false);
  // The chosen directory, by name: the list can change under it. None until the user moves in
  // the list: Enter keeps opening the typed path.
  const [chosen, setChosen] = useState<string | null>(null);

  const typed = completing && target ? typedDirectory(value) : null;
  // An answer counts only while its host and directory are still the ones in the field.
  const key = typed && JSON.stringify([target, typed.directory]);
  const current = answer && answer.key === key ? answer : null;

  useEffect(() => {
    if (!key) return;
    const [target, directory] = JSON.parse(key) as [RemoteTarget, string];
    const request = nextRequestId();
    let live = true;
    let asked = false;
    asking.current = true;
    const settle = (result: Omit<Answer, "key">) => {
      if (!live) return;
      asking.current = false;
      clearTimeout(loading);
      setAnswer((shown) => withShown(shown, { key, ...result }));
    };
    const ask = setTimeout(() => {
      asked = true;
      call(commands.remoteBootstrapFolders(target, directory, request)).then(
        (folders) => settle({ folders }),
        (e: unknown) => settle({ error: e instanceof IpcError ? e : { kind: "internal", message: String(e) } }),
      );
    }, TYPING_PAUSE_MS);
    const loading = setTimeout(
      () => setAnswer((a) => (a?.key === key && (isKnown(a) || a.folders) ? a : { key })),
      SHOW_LOADING_MS,
    );
    return () => {
      live = false;
      asking.current = false;
      clearTimeout(ask);
      clearTimeout(loading);
      // Frees the connection for the directory typed next. In a remote window too, it is this machine that asks.
      if (asked && isTauri()) void callDesktop("cancel_request", { id: request }).catch(() => {});
    };
  }, [key, attempt]);

  const names = useMemo(
    () => (current?.folders?.names ?? []).map((name) => ({ name, comparable: comparable(name) })),
    [current],
  );
  const start = typed?.name ?? "";
  const matches = useMemo(() => {
    const prefix = comparable(start);
    // Hidden ones once their dot is typed, as in a shell.
    const found = names.filter((n) => n.comparable.startsWith(prefix) && (prefix || !n.name.startsWith(".")));
    // What is typed exactly comes before what differs in case.
    const exactly = found.filter((n) => n.name === start);
    const sameCase = found.filter((n) => n.name !== start && n.name.startsWith(start));
    const otherCase = found.filter((n) => !n.name.startsWith(start));
    return [...exactly, ...sameCase, ...otherCase];
  }, [names, start]);
  const active = useMemo(
    () => (chosen === null ? -1 : matches.findIndex((match) => match.name === chosen)),
    [matches, chosen],
  );

  const message =
    !typed || !current || current.folders === null
      ? null
      : current.error
        ? current.error.kind === "notFound"
          ? tx`No such directory: ${typed.directory}`
          : current.error.kind === "permissionDenied"
            ? tx`No permission to read ${typed.directory}`
            : current.error.kind === "timedOut"
              ? tx("The host did not answer in time")
              : current.error.message
        : !current.folders
          ? tx`Loading ${typed.directory}…`
          : matches.length
            ? null
            : current.folders.complete
              ? tx("No matching directories")
              : tx("The host did not answer in time");
  const listed = matches.length > 0;

  const close = () => {
    setCompleting(false);
    setChosen(null);
  };
  const change = (path: string) => {
    onChange(path);
    setCompleting(true);
    setChosen(null);
    // Not connected then, or no answer: that may have changed. Half an answer stays as it is until
    // the list is opened again.
    if (current && !isKnown(current) && !current.folders?.names.length && !asking.current) setAttempt((n) => n + 1);
  };
  const complete = (match: { name: string } | undefined) => {
    if (match && typed) change(`${typed.directory}${match.name}${typed.directory.at(-1)}`);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(e.nativeEvent) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Escape" && (listed || message)) {
      close();
    } else if (e.key === "Enter" && matches[active]) {
      complete(matches[active]);
    } else if (e.key === "Tab" && !e.shiftKey && listed && (matches[active] || start)) {
      complete(matches[active] ?? matches[0]);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp" || (listed && /^Page(Up|Down)$/.test(e.key))) {
      if (!completing) setCompleting(true);
      const next = listNavigate(e.key, { items: matches, active, wrap: true });
      if (next !== null) setChosen(matches[next]!.name);
    } else {
      if (e.key === "Enter") close();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <>
      <Input
        ref={input}
        id={id}
        className={className}
        data-autofocus
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={listed}
        aria-controls={listed ? listId : undefined}
        aria-activedescendant={matches[active] ? `${listId}-${active}` : undefined}
        value={value}
        disabled={disabled}
        onChange={(e) => change(e.target.value)}
        onKeyDown={onKeyDown}
        // A click on a message to copy it keeps the message.
        onBlur={(e) => !popup.current?.parentElement?.contains(e.relatedTarget) && close()}
      />
      <span className={styles.srOnly} role="status">
        {message ?? (listed ? tx`Matching directories: ${matches.length}` : null)}
      </span>
      <Popup
        open={listed || message !== null}
        anchor={input}
        onClose={close}
        autoFocus={false}
        restoreFocus={false}
        matchWidth
        maxWidthOverAnchor={0}
        role="presentation"
        className={styles.directories}
      >
        {listed ? (
          <div
            ref={popup}
            className={styles.directoryList}
            style={{ height: Math.min(MAX_ROWS, matches.length) * rowHeight }}
            // The scrollbar too leaves the focus in the field.
            onMouseDown={(e) => e.preventDefault()}
          >
            <List
              id={listId}
              items={matches}
              getKey={(m) => m.name}
              activeIndex={active}
              onActiveChange={(i) => setChosen(matches[i]!.name)}
              onActivate={complete}
              focusable={false}
              hoverSelects
              rowHeight={rowHeight}
              aria-label={tx("Matching directories")}
              renderItem={({ name }) => (
                <span className={styles.directory} title={name}>
                  <Icon name="folder" size={14} />
                  <span className={styles.directoryName}>{name}</span>
                </span>
              )}
            />
          </div>
        ) : (
          <div ref={popup} className={styles.directoryMessage} aria-hidden>
            {current && !current.error && !current.folders && <Spinner size={12} />}
            <span>{message}</span>
          </div>
        )}
      </Popup>
    </>
  );
}
