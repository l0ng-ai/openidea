/**
 * HTTP Client tool window: the response history (left) and the selected
 * exchange (right): status line, timing, body (pretty-printed JSON / XML /
 * HTML or raw), response headers and the request as sent.
 */
import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  call,
  commands,
  isTauri,
  type HttpExchange,
  type HttpHistoryEntry,
  type HttpPreScriptResult,
  type HttpScriptResult,
} from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import { hasMachineRoute } from "@/platform/tauriCore";
import { isWebMode } from "@/platform/webBridge";
import { editorService, notifications } from "@/workbench/contributions";
import {
  Button,
  copyMenuFor,
  EmptyState,
  IconButton,
  showContextMenu,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Spinner,
  Tabs,
  T,
  useSelectionBoundary,
  type MenuItem,
} from "@/ui";
import { codeHighlighter, languageForPath } from "@/editor/lsp/markdown";
import { tokenSpans, type SourceToken } from "@/ui/tokenSpans";
import { ConsoleFindBar } from "@/ui/ConsoleFindBar";
import { DEFAULT_FIND_OPTIONS, findInLines, type ConsoleMatch, type FindOptions } from "@/ui/consoleFind";
import { formatBinding, hasPrimaryModifier, hostBinding, registerKeyClaim, shortcutLabel } from "@/platform/keymap";
import { CookiesDialog } from "./CookiesDialog";
import { COPY_RESPONSE_BODY } from "./copyResponse";
import { dispositionFilename, SAVE_RESPONSE_BODY, saveResponseBody } from "./saveResponse";
import { bodyKind, formatMs, formatResponseSize, prettyBody } from "./format";
import { previewDocument } from "./htmlPreview";
import { cancelRunning, clearHistory, refreshHistory, selectEntry, selectRunning, useHttpClient } from "./store";
import styles from "./HttpClient.module.css";
import { tx } from "@/platform/i18n";

function statusTone(status: number | null | undefined): string {
  if (status == null) return styles.statusError ?? "";
  if (status >= 500 || status >= 400) return styles.statusError ?? "";
  if (status >= 300) return styles.statusRedirect ?? "";
  return styles.statusOk ?? "";
}

/** A gRPC call's status name (`OK`, `NOT_FOUND`) decides its tone, not the HTTP status under it. */
function grpcTone(name: string): string {
  return (name === "OK" ? styles.statusOk : styles.statusError) ?? "";
}

function time(ms: number | null): string {
  return new Date(ms ?? 0).toLocaleTimeString();
}

function EntryRow({ entry, selected }: { entry: HttpHistoryEntry; selected: boolean }) {
  return (
    <button
      type="button"
      className={clsx(styles.entry, selected && styles.entrySelected)}
      onClick={() => void selectEntry(entry.id)}
      title={entry.error ?? entry.url}
    >
      <span
        className={clsx(
          styles.status,
          entry.grpcStatus != null ? grpcTone(entry.grpcStatus) : statusTone(entry.status),
        )}
      >
        {entry.grpcStatus ?? entry.status ?? "ERR"}
      </span>
      <span className={styles.method}>{entry.method}</span>
      <span className={styles.url}>{entry.name ?? entry.url}</span>
      <span className={styles.when}>{time(entry.timeMs)}</span>
    </button>
  );
}

/** The page is written and opened on this machine, so a phone or a browser client can't. */
const canOpenInBrowser = () => isTauri() && !isWebMode() && !hasMachineRoute();

async function openInBrowser(html: string) {
  try {
    await call(commands.webOpenHtml(html));
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot open the browser",
      body: e instanceof Error ? e.message : String(e),
      key: "web-open",
    });
  }
}

type Tab = "body" | "headers" | "request" | "tests";

function ExchangeView({ ex, streaming = false }: { ex: HttpExchange; streaming?: boolean }) {
  const [tab, setTab] = useState<Tab>("body");
  const pane = useRef<HTMLDivElement>(null);
  const followTail = useRef(true);
  useSelectionBoundary(pane);
  const [raw, setRaw] = useState(false);
  const [preview, setPreview] = useState(false);
  const r = ex.response;
  const kind = !streaming && r?.body != null ? bodyKind(r.contentType, r.body) : "text";
  const body = useMemo(
    () => (r?.body == null ? null : streaming || raw ? r.body : prettyBody(kind, r.body, r.contentType)),
    [r, streaming, raw, kind],
  );
  const page = useMemo(
    () => (!streaming && preview && r?.body != null ? previewDocument(r.body) : null),
    [streaming, preview, r],
  );
  const onBodyScroll = () => {
    if (!streaming || tab !== "body" || !pane.current) return;
    const el = pane.current;
    followTail.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
  };
  useEffect(() => {
    if (streaming && tab === "body" && followTail.current && pane.current) {
      pane.current.scrollTop = pane.current.scrollHeight;
    }
  }, [streaming, tab, body]);
  const copyArg = body != null && body !== "" ? { text: body, truncated: r?.truncated ?? false } : undefined;
  const canSave = !streaming && r != null && (r.rawBodySaved || r.savedTo != null || r.body != null);
  const saveArg = canSave
    ? { id: ex.entry.id, url: ex.request.url, headers: r.headers, contentType: r.contentType }
    : undefined;
  const binaryFilename = body == null && r ? dispositionFilename(r.headers) : null;
  const bodyMenu = (e: MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const items: MenuItem[] = copyMenuFor(e.target) ?? [];
    if (items.length) items.push({ kind: "separator" });
    items.push({ kind: "action", action: COPY_RESPONSE_BODY, arg: copyArg });
    items.push({ kind: "action", action: SAVE_RESPONSE_BODY, arg: saveArg });
    showContextMenu(e, items);
  };
  const [colored, setColored] = useState<{ body: string; tokens: SourceToken[] } | null>(null);
  // Syntax colours for a formatted body; Show Raw and bodies past the cap stay plain.
  useEffect(() => {
    if (raw || kind === "text" || body == null || body.length > MAX_HIGHLIGHT) return;
    let alive = true;
    void codeHighlighter(body, languageForPath(`response.${kind}`), () => alive).then((colorize) => {
      if (alive && colorize) setColored({ body, tokens: colorize(0, body.length) });
    });
    return () => {
      alive = false;
    };
  }, [raw, kind, body]);
  const tokens = colored && colored.body === body && !raw ? colored.tokens : null;
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [findOptions, setFindOptions] = useState<FindOptions>(DEFAULT_FIND_OPTIONS);
  const [active, setActive] = useState(0);
  const findInput = useRef<HTMLInputElement>(null);
  const searchable = findOpen && tab === "body" && body != null && !preview;
  // Only Find reads the body line by line: a large response is not split into
  // line objects until the find bar is open on the body tab.
  const lines = useMemo(
    () => (searchable ? (body ?? "").split("\n").map((text, id) => ({ id, text })) : []),
    [searchable, body],
  );
  const found = useMemo(
    () => (searchable ? findInLines(lines, query, findOptions) : { matches: [], overflow: false, invalid: false }),
    [searchable, lines, query, findOptions],
  );
  const activeIndex = found.matches.length ? Math.min(active, found.matches.length - 1) : -1;
  useEffect(() => {
    pane.current?.querySelector("[data-find-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeIndex, found]);
  // The bar owns Escape / Enter / F3 / ⌘G while it is focused; keep the IDE keymap out.
  useEffect(() => {
    if (!searchable) return;
    return registerKeyClaim((e) => !!(e.target as Element | null)?.closest?.("[data-console-find]"));
  }, [searchable]);
  const openFind = () => {
    setFindOpen(true);
    // The bar mounts with this render; focus it (and select the query) once it has.
    requestAnimationFrame(() => findInput.current?.select());
  };
  const closeFind = () => {
    setFindOpen(false);
    pane.current?.focus();
  };
  // WebKit does not focus a clicked button, so the toggle's click leaves the focus on an outer
  // container (the tool window) where ⌘F misses this view: give it to the body.
  const root = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    if (!root.current?.contains(document.activeElement)) pane.current?.focus();
  }, [raw, preview]);
  const goToMatch = (step: number) => {
    const n = found.matches.length;
    if (n) setActive((activeIndex + step + n) % n);
  };
  // ⌘F in the response (its toolbar included), as in IDEA's response viewer: the find bar of the Run console.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (
      tab === "body" &&
      body != null &&
      !preview &&
      e.key.toLowerCase() === "f" &&
      hasPrimaryModifier(e) &&
      !e.altKey &&
      !e.shiftKey
    ) {
      e.preventDefault();
      e.stopPropagation();
      openFind();
    }
  };
  return (
    <div ref={root} className={styles.exchange} onKeyDown={onKeyDown}>
      <div className={styles.statusLine}>
        {r ? (
          <>
            {streaming && <Spinner size={12} />}
            {r.grpc != null ? (
              <span className={clsx(styles.status, grpcTone(r.grpc.name))}>
                {r.grpc.name}
                {r.grpc.message && `: ${r.grpc.message}`}
              </span>
            ) : (
              <span className={clsx(styles.status, statusTone(r.status))}>
                {r.status} {r.statusText}
              </span>
            )}
            <span className={styles.meta}>{r.version}</span>
            <span className={styles.meta} title={`Headers after ${formatMs(r.ttfbMs)}`}>
              {streaming ? tx("Streaming") : formatMs(r.totalMs)}
            </span>
            <span className={styles.meta}>{formatResponseSize(r)}</span>
            {!streaming && r.stopped && <span className={styles.meta}>{tx("Stopped")}</span>}
            {!streaming && ex.entry.error && (
              <span className={styles.metaError} title={ex.entry.error}>
                {tx("Incomplete")}
              </span>
            )}
          </>
        ) : (
          <span className={clsx(styles.status, styles.statusError)}>{ex.entry.error ?? "No response"}</span>
        )}
        <span className={styles.requestLine}>
          {ex.request.method} {ex.request.url}
        </span>
      </div>
      {r != null && (r.redirects?.length ?? 0) > 0 && (
        <div className={styles.redirects}>
          {r.redirects?.map((hop, i) => (
            <div
              // A redirect loop repeats status and location: the hop's position is its identity.
              // oxlint-disable-next-line react/no-array-index-key -- redirect loops repeat; position is the identity
              key={i}
              className={styles.redirectHop}
              title={hop.location}
            >
              {hop.status} {hop.statusText} → {hop.location}
            </div>
          ))}
        </div>
      )}
      {r?.savedTo && (
        <div className={styles.savedTo}>
          <span className={styles.savedToLabel}>{tx("Saved to")}</span>
          <button
            type="button"
            className={styles.savedToLink}
            title={r.savedTo}
            onClick={() => void editorService().openFile(r.savedTo!, { focus: true })}
          >
            {r.savedTo}
          </button>
        </div>
      )}
      <Tabs
        variant="compact"
        activeId={tab}
        onSelect={(id) => setTab(id as Tab)}
        items={[
          { id: "body", label: "Response" },
          { id: "headers", label: r ? tx`Headers (${r.headers.length})` : "Headers" },
          { id: "request", label: "Request" },
          ...(ex.script || ex.preScript ? [{ id: "tests", label: testsLabel(ex.script) }] : []),
        ]}
        trailing={
          tab === "body" || streaming ? (
            <>
              {streaming && <IconButton icon="stop" title="Stop Request" onClick={cancelRunning} />}
              {tab === "body" && (
                <>
                  {body != null && !preview && (
                    <IconButton
                      icon="search"
                      title="Find…"
                      shortcut={formatBinding(hostBinding("Meta+F"))}
                      pressed={findOpen}
                      onClick={() => (findOpen ? closeFind() : openFind())}
                    />
                  )}
                  {!streaming && kind !== "text" && !preview && (
                    <IconButton
                      icon="soft-wrap"
                      title={raw ? "Show Formatted" : "Show Raw"}
                      pressed={raw}
                      onClick={() => {
                        refocus.current = true;
                        setRaw((v) => !v);
                      }}
                    />
                  )}
                  {!streaming && kind === "html" && (
                    <IconButton
                      icon="eye"
                      title="Preview"
                      pressed={preview}
                      onClick={() => {
                        refocus.current = true;
                        setPreview((v) => !v);
                      }}
                    />
                  )}
                  {!streaming && kind === "html" && canOpenInBrowser() && (
                    <IconButton icon="web" title="Open in Browser" onClick={() => void openInBrowser(r!.body!)} />
                  )}
                  <IconButton
                    icon="copy"
                    title="Copy Response Body"
                    action={COPY_RESPONSE_BODY}
                    actionArg={copyArg}
                    disabled={!copyArg}
                  />
                  <IconButton
                    icon="download"
                    title="Save Response…"
                    action={SAVE_RESPONSE_BODY}
                    actionArg={saveArg}
                    disabled={!saveArg}
                  />
                </>
              )}
            </>
          ) : undefined
        }
      />
      {searchable && (
        <ConsoleFindBar
          query={query}
          onChange={(q) => {
            setQuery(q);
            setActive(0);
          }}
          options={findOptions}
          onOptionsChange={(o) => {
            setFindOptions(o);
            setActive(0);
          }}
          count={found.matches.length}
          active={activeIndex}
          overflow={found.overflow}
          invalid={found.invalid}
          inputRef={findInput}
          onNext={() => goToMatch(1)}
          onPrevious={() => goToMatch(-1)}
          onClose={closeFind}
          label="Find in response"
        />
      )}
      {/* Focusable, so Select All and Copy work on the response like in a read-only editor. */}
      <div
        ref={pane}
        className={styles.tabBody}
        tabIndex={0}
        onScroll={onBodyScroll}
        onContextMenu={tab === "body" ? bodyMenu : undefined}
      >
        {tab === "body" &&
          (r == null ? (
            <pre className={styles.pre}>{ex.entry.error}</pre>
          ) : body == null ? (
            <EmptyState
              title={streaming ? "Receiving binary response" : "Binary response"}
              actions={
                saveArg ? (
                  <Button icon="download" onClick={() => void saveResponseBody(saveArg)}>
                    <T>Save Response…</T>
                  </Button>
                ) : undefined
              }
            >
              {binaryFilename ? `${binaryFilename} · ` : ""}
              {r.contentType ?? tx("unknown type")}, {formatResponseSize(r)}
            </EmptyState>
          ) : page != null ? (
            <div className={styles.preview}>
              <iframe sandbox="" referrerPolicy="no-referrer" srcDoc={page} title={tx("Response preview")} />
              {r.truncated && (
                <div className={styles.truncated}>{`… truncated (${formatResponseSize(r)} received)`}</div>
              )}
            </div>
          ) : (
            <pre className={styles.pre} aria-label={tx("Response body")}>
              {found.matches.length
                ? highlighted(body, lines, found.matches, activeIndex, tokens)
                : tokens
                  ? tokenSpans(body, 0, body.length, tokens)
                  : body}
              {r.truncated && (
                <span className={styles.truncated}>{`\n… truncated (${formatResponseSize(r)} received)`}</span>
              )}
              {!streaming && r.stopped && (
                <span className={styles.truncated}>{`\n… stopped (${formatResponseSize(r)} received)`}</span>
              )}
              {!streaming && ex.entry.error && (
                <span className={clsx(styles.truncated, styles.statusError)}>{`\n… ${ex.entry.error}`}</span>
              )}
            </pre>
          ))}
        {tab === "headers" && r && (
          <>
            <HeaderTable headers={r.headers} />
            {r.headers.length > 0 && (
              <details className={styles.rawHeaders}>
                <summary>
                  <T>Raw headers</T>
                </summary>
                <pre className={clsx(styles.pre, styles.rawHeadersText)} aria-label={tx("Raw response headers")}>
                  {r.headers.map(([k, v]) => `${k}: ${v}`).join("\n")}
                </pre>
              </details>
            )}
          </>
        )}
        {tab === "tests" && (ex.script || ex.preScript) && <TestsTab script={ex.script} preScript={ex.preScript} />}
        {tab === "request" && (
          <pre className={styles.pre}>
            {`${ex.request.method} ${ex.request.url}\n`}
            {ex.request.headers.map(([k, v]) => `${k}: ${v}\n`).join("")}
            {ex.request.body != null ? `\n${ex.request.body}` : ""}
          </pre>
        )}
      </div>
    </div>
  );
}

/** Bodies longer than this stay plain: parsing them would hold up the UI. */
const MAX_HIGHLIGHT = 200_000;

/** The body with its find matches marked, the current one distinctly, over its syntax colours. */
function highlighted(
  body: string,
  lines: readonly { text: string }[],
  matches: readonly ConsoleMatch[],
  current: number,
  tokens: readonly SourceToken[] | null,
): ReactNode {
  const out: ReactNode[] = [];
  let pos = 0;
  let lineStart = 0;
  let line = 0;
  // Segments are asked for in order, so the tokens are walked once: `tokenSpans`
  // gets only those overlapping the segment, not the whole body's every time.
  let first = 0;
  const spans = (from: number, to: number) => {
    if (!tokens) return tokenSpans(body, from, to, null);
    while (first < tokens.length && tokens[first]!.to <= from) first++;
    let end = first;
    while (end < tokens.length && tokens[end]!.from < to) end++;
    return tokenSpans(body, from, to, tokens.slice(first, end));
  };
  matches.forEach((m, i) => {
    while (line < m.line) lineStart += lines[line++]!.text.length + 1;
    const from = lineStart + m.start;
    const to = lineStart + m.end;
    out.push(...spans(pos, from));
    out.push(
      <mark
        // oxlint-disable-next-line react/no-array-index-key -- matches have no id; position is the identity
        key={`m${i}`}
        className={clsx(styles.match, i === current && styles.matchCurrent)}
        data-find-current={i === current ? "" : undefined}
      >
        {spans(from, to)}
      </mark>,
    );
    pos = to;
  });
  out.push(...spans(pos, body.length));
  return <Fragment>{out}</Fragment>;
}

function testsLabel(script: HttpScriptResult | null | undefined): string {
  const tests = script?.tests ?? [];
  if (!tests.length) return tx("Tests");
  const passed = tests.filter((t) => t.passed).length;
  return tx`Tests (${passed}/${tests.length})`;
}

function handlerReported(script: HttpScriptResult | null | undefined): boolean {
  return script != null && (script.error != null || script.tests.length > 0 || script.logs.length > 0);
}

/** Pre-request logs above response-handler results. The section is omitted when the script logged nothing. */
function TestsTab({
  script,
  preScript,
}: {
  script: HttpScriptResult | null | undefined;
  preScript: HttpPreScriptResult | null | undefined;
}) {
  const logs = preScript?.logs ?? [];
  const handler = handlerReported(script);
  return (
    <>
      {logs.length > 0 && (
        <section aria-labelledby="http-pre-request-script">
          <h3 id="http-pre-request-script" className={styles.scriptSectionTitle}>
            {tx("Pre-request script")}
          </h3>
          <pre className={styles.pre}>{logs.join("\n")}</pre>
        </section>
      )}
      {handler && script && <ScriptResult script={script} />}
      {!logs.length && !handler && <EmptyState title="No tests" />}
    </>
  );
}

/** What the response handlers reported: their error, `client.test` outcomes and `client.log` lines. */
function ScriptResult({ script }: { script: HttpScriptResult }) {
  return (
    <>
      {script.error != null && <pre className={clsx(styles.pre, styles.statusError)}>{script.error}</pre>}
      {script.tests.length > 0 && (
        <table className={styles.headers} aria-label={tx("Tests")}>
          <tbody>
            {script.tests.map((t, i) => (
              // oxlint-disable-next-line react/no-array-index-key -- test names may repeat; position is the identity
              <tr key={i}>
                <th className={t.passed ? styles.statusOk : styles.statusError}>
                  {t.passed ? tx("Passed") : tx("Failed")}
                </th>
                <td>{t.message ? `${t.name}: ${t.message}` : t.name}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {script.logs.length > 0 && (
        <section aria-labelledby="http-response-handler-log">
          <h3 id="http-response-handler-log" className={styles.scriptSectionTitle}>
            {tx("Response handler log")}
          </h3>
          <pre className={styles.pre}>{script.logs.join("\n")}</pre>
        </section>
      )}
    </>
  );
}

function HeaderTable({ headers }: { headers: Array<[string, string]> }) {
  return (
    <table className={styles.headers}>
      <tbody>
        {headers.map(([k, v], i) => (
          // oxlint-disable-next-line react/no-array-index-key -- duplicate HTTP headers are legal; position is the identity
          <tr key={i}>
            <th>{k}</th>
            <td>{v}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function HttpClientView() {
  const history = useHttpClient((s) => s.history);
  const selected = useHttpClient((s) => s.selected);
  const exchange = useHttpClient((s) => s.exchanges.find((e) => e.entry.id === s.selected));
  const running = useHttpClient((s) => s.running);
  const viewingLive = useHttpClient((s) => s.viewingLive);
  const pending = running?.signInUrl
    ? tx("Waiting for sign-in in the browser…")
    : running && tx`Sending request #${running.index + 1}…`;
  useEffect(() => {
    void refreshHistory();
  }, []);
  return (
    <SplitGroup orientation="horizontal" className={styles.root} storageKey="openidea.httpClient.split">
      <SplitPanel id="http-history" defaultSize="32%" minSize="160px">
        <div className={styles.list} role="list" aria-label={tx("Response history")}>
          {running && (
            <button
              type="button"
              className={clsx(styles.entry, viewingLive && styles.entrySelected)}
              onClick={selectRunning}
              title={running.live?.entry.url ?? running.url ?? pending ?? undefined}
            >
              <Spinner size={12} />
              {running.live?.response ? (
                <>
                  <span className={clsx(styles.status, statusTone(running.live.response.status))}>
                    {running.live.response.status}
                  </span>
                  <span className={styles.method}>{running.live.entry.method}</span>
                  <span className={styles.url}>{running.live.entry.name ?? running.live.entry.url}</span>
                  <span className={styles.when}>{formatResponseSize(running.live.response)}</span>
                </>
              ) : (
                <span className={styles.url}>{pending}</span>
              )}
            </button>
          )}
          {history.length === 0 && !running ? (
            <EmptyState title="No requests yet">
              {tx`Run a request from an .http file with the gutter ▶ or ${shortcutLabel("http.runRequest") ?? formatBinding(hostBinding("Meta+Enter"))}.`}
            </EmptyState>
          ) : (
            history.map((h) => (
              <EntryRow key={h.id} entry={h} selected={!(running && viewingLive) && h.id === selected} />
            ))
          )}
        </div>
      </SplitPanel>
      <SplitHandle />
      <SplitPanel id="http-response" minSize="200px">
        {running && viewingLive ? (
          running.live ? (
            <ExchangeView key={`live-${running.request}`} ex={running.live} streaming />
          ) : (
            <div className={styles.pending} role="status">
              <div className={styles.pendingLine}>
                <Spinner size={12} /> {pending}
              </div>
              {running.method && (
                <div className={styles.pendingRequest}>
                  <span className={styles.pendingMethod}>{running.method}</span> {running.url}
                </div>
              )}
              <div className={styles.pendingActions}>
                {running.signInUrl && (
                  <Button onClick={() => void openExternalUrl(running.signInUrl!)}>
                    <T>Open Page Again</T>
                  </Button>
                )}
                <Button onClick={cancelRunning}>
                  <T>Stop Request</T>
                </Button>
              </div>
            </div>
          )
        ) : exchange ? (
          <ExchangeView key={exchange.entry.id} ex={exchange} />
        ) : selected ? (
          <div className={styles.center}>
            <Spinner />
          </div>
        ) : (
          <EmptyState title="No response selected" />
        )}
      </SplitPanel>
    </SplitGroup>
  );
}

export function HttpClientHeaderActions() {
  const running = useHttpClient((s) => !!s.running);
  const [cookiesOpen, setCookiesOpen] = useState(false);
  return (
    <>
      <IconButton icon="stop" title="Stop Request" disabled={!running} onClick={cancelRunning} />
      <IconButton icon="refresh" title="Reload History" onClick={() => void refreshHistory()} />
      <IconButton icon="cookie" title="Cookies" onClick={() => setCookiesOpen(true)} />
      <IconButton icon="trash" title="Clear History" onClick={() => void clearHistory()} />
      {cookiesOpen && <CookiesDialog onClose={() => setCookiesOpen(false)} />}
    </>
  );
}
