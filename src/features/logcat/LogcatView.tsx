/**
 * Logcat tool window: the device picker, the level and text filters, and the
 * streaming log below them (virtualised, following the tail until scrolled up).
 */
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Channel } from "@tauri-apps/api/core";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import type { LogcatLevel, LogcatLine } from "@/platform/ipc";
import { useTx } from "@/platform/i18n";
import { formatBinding, hasPrimaryModifier, hostBinding } from "@/platform/keymap";
import { Input, IconButton, Popup, Select, T, EmptyState, showContextMenu, type MenuItem } from "@/ui";
import { PopupDocument } from "@/ui/popupDocument";
import { copySelectionOnKeyDown, copyText } from "@/ui/selectableText";
import { useConsoleSelection } from "@/ui/useConsoleSelection";
import { applyLogcatCompletion, logcatCompletions, type LogcatCompletion } from "./completion";
import { FILTER_LEVELS, LEVEL_CLASS, filterLines, formatLogcatLine, shortTime } from "./model";
import { compileQuery, mineUse, withMine } from "./query";
import { MessageText } from "./MessageText";
import { initAndroidModules, useAndroidModules } from "@/platform/android";
import { setConsoleSoftWrap, useWorkflowSettings } from "@/platform/workflowSettings";
import { forgetFilters, rememberFilter } from "./history";
import {
  IOS_PREFIX,
  appendLines,
  clearLines,
  setDevices,
  setDevicesError,
  setPaused,
  setStatus,
  simulatorUdid,
  useLogcat,
} from "./store";
import styles from "./Logcat.module.css";

/** Rows are measured: a wrapped message makes its row taller. */
const ROW_HEIGHT = 22;
const LEVEL_LABELS: Record<LogcatLevel, string> = {
  verbose: "Verbose",
  debug: "Debug",
  info: "Info",
  warn: "Warnings",
  error: "Errors",
  fatal: "Fatal",
  unknown: "Unknown",
};

/** The device whose log the buffer holds: reopening the window keeps it, switching
 * devices starts clean. */
let bufferedFor: string | null = null;

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function LogcatView() {
  const tx = useTx();
  const devices = useLogcat((s) => s.devices);
  const simulators = useLogcat((s) => s.simulators);
  const devicesError = useLogcat((s) => s.devicesError);
  const loadingDevices = useLogcat((s) => s.loadingDevices);
  const serial = useLogcat((s) => s.serial);
  const level = useLogcat((s) => s.level);
  const query = useLogcat((s) => s.query);
  const applied = useLogcat((s) => s.applied);
  const history = useLogcat((s) => s.history);
  const paused = useLogcat((s) => s.paused);
  const follow = useLogcat((s) => s.follow);
  const status = useLogcat((s) => s.status);
  const error = useLogcat((s) => s.error);
  const lines = useLogcat((s) => s.lines);
  // Settings › Console › Use soft wraps is shared by every console; the toolbar toggle writes it.
  const softWrap = useWorkflowSettings((s) => s.console.softWrap);
  const modules = useAndroidModules((s) => s.modules);
  /** `package:mine`: the applicationIds of the selected variants of the project's app modules. */
  const mine = useMemo(
    () => [...new Set(modules.flatMap((m) => (m.applicationId ? [m.applicationId] : [])))],
    [modules],
  );
  useEffect(() => initAndroidModules(), []);

  const refreshDevices = useCallback(() => {
    useLogcat.setState({ loadingDevices: true });
    // adb missing is only an error when there are no simulators to show instead.
    void Promise.all([
      call(commands.androidDevices()).then(
        (list) => ({ list, error: null }),
        (e: unknown) => ({ list: [], error: message(e) }),
      ),
      call(commands.iosBootedSimulators()).catch(() => []),
    ]).then(([android, simulators]) => {
      if (android.error && !simulators.length) setDevicesError(android.error);
      else setDevices(android.list, simulators);
    });
  }, []);

  useEffect(() => {
    refreshDevices();
  }, [refreshDevices]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const ownerDoc = useContext(PopupDocument) ?? document;
  /** The scrollTop we last wrote: only the user can move the view above it. */
  const written = useRef(0);
  /** Where ↑/↓ are in the history; `null` while the box holds freshly typed text. */
  const browse = useRef<{ index: number; draft: string } | null>(null);
  const [completionState, setCompletionState] = useState<{
    open: boolean;
    explicit: boolean;
    cursor: number;
    activeIndex: number;
  }>({ open: false, explicit: false, cursor: 0, activeIndex: 0 });
  /** The buffer and typing the popup was computed from: streaming lines must not move its list. */
  const completionSnapshot = useRef({ key: "", lines });
  const completionKey = `${completionState.open}:${completionState.explicit}:${completionState.cursor}:${query}`;
  if (completionSnapshot.current.key !== completionKey) {
    completionSnapshot.current = { key: completionKey, lines };
  }

  /** ↑ walks back in time, ↓ returns to what was typed (−1 is that draft). */
  const recall = (step: 1 | -1) => {
    if (!history.length) return;
    if (!browse.current) browse.current = { index: -1, draft: query };
    const index = Math.max(-1, Math.min(browse.current.index + step, history.length - 1));
    if (index === browse.current.index) return;
    browse.current.index = index;
    useLogcat.setState({ query: index < 0 ? browse.current.draft : history[index]! });
  };

  const applyFilter = (value: string) => {
    browse.current = null;
    useLogcat.setState((s) => ({ query: value, history: rememberFilter(value), applied: s.applied + 1 }));
  };

  const historyItems = (): MenuItem[] => [
    ...history.map((entry) => ({ label: entry, verbatim: true, run: () => applyFilter(entry) })),
    { kind: "separator" as const },
    { label: "Clear History", run: () => useLogcat.setState({ history: forgetFilters() }) },
  ];

  // One stream per device: switching devices (or closing the window) cancels it.
  useEffect(() => {
    if (!serial) {
      setStatus("idle");
      return;
    }
    if (bufferedFor !== serial) {
      clearLines();
      useLogcat.setState((s) => ({ applied: s.applied + 1 }));
      bufferedFor = serial;
      written.current = 0;
    }
    const request = nextRequestId();
    let active = true;
    const isCurrent = () => active && useLogcat.getState().serial === serial;
    const channel = new Channel<LogcatLine[]>((batch) => {
      if (isCurrent()) appendLines(batch);
    });
    setStatus("running");
    const udid = simulatorUdid(serial);
    call(
      udid !== null
        ? commands.iosSimulatorLog(request, udid, channel)
        : commands.androidLogcat(request, serial, false, channel),
    )
      .then(() => {
        if (!isCurrent()) return;
        setStatus("idle");
        // A simulator's stream ends when it shuts down: drop it from the picker.
        if (udid !== null) refreshDevices();
      })
      .catch((e) => {
        if (!isCurrent()) return;
        if (isCancelled(e)) setStatus("idle");
        else setStatus("error", message(e));
      });
    return () => {
      active = false;
      void commands.cancelRequest(request);
    };
  }, [serial, refreshDevices]);

  // `age:` counts back from when the filter was applied, as in Android Studio: the lines being read stay in view.
  const filter = useMemo(() => ({ query, applied, at: Date.now() }), [query, applied]);
  const rows = useMemo(() => filterLines(lines, level, filter.query, mine, filter.at), [lines, level, filter, mine]);
  const filterError = useMemo(() => compileQuery(query, mine).error, [query, mine]);
  const mineFilter = mineUse(query);
  const noMine = !mine.length && mineFilter !== "none";
  /** Android Studio's default filter: the project's own app, whatever its PID is now. */
  const filterToApp = () => applyFilter(withMine(query));

  const suggestions = useMemo(
    () =>
      completionState.open
        ? logcatCompletions(
            query,
            completionState.cursor,
            completionSnapshot.current.lines,
            mine,
            completionState.explicit,
          )
        : [],
    [completionState.open, completionState.cursor, completionState.explicit, query, mine],
  );
  const completionVisible = completionState.open && suggestions.length > 0;
  const activeCompletionIndex = suggestions.length ? completionState.activeIndex % suggestions.length : 0;

  const acceptCompletion = (item: LogcatCompletion) => {
    const result = applyLogcatCompletion(query, item);
    browse.current = null;
    useLogcat.setState({ query: result.query });
    // After inserting a key (`tag:`), keep the popup open so value suggestions appear immediately.
    setCompletionState({
      open: item.kind === "key",
      explicit: false,
      cursor: result.cursor,
      activeIndex: 0,
    });
    requestAnimationFrame(() => {
      const input = filterInputRef.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(result.cursor, result.cursor);
    });
  };

  const { rangeExtractor, selecting } = useConsoleSelection(scrollRef, () => useLogcat.setState({ follow: false }));
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    rangeExtractor,
    // Rows are identified by their line, not by position: the buffer drops old lines.
    getItemKey: (index) => rows.at(index)!.id,
    overscan: 16,
  });

  // Rows are virtualized, so Select All selects the rows container and copies from the filtered rows.
  const selectAllLog = () => {
    const canvas = canvasRef.current;
    if (canvas) canvas.ownerDocument.getSelection()?.selectAllChildren(canvas);
  };
  const allLogSelected = () => {
    const canvas = canvasRef.current;
    const selection = canvas?.ownerDocument.getSelection();
    return (
      !!canvas &&
      !!selection &&
      !selection.isCollapsed &&
      selection.anchorNode === canvas &&
      selection.focusNode === canvas &&
      selection.anchorOffset === 0 &&
      selection.focusOffset === canvas.childNodes.length
    );
  };
  const allLogText = () => {
    const formatted: string[] = [];
    for (let index = 0; index < rows.length; index++) {
      formatted.push(formatLogcatLine(rows.at(index)!));
    }
    return formatted.join("\n");
  };
  const selectedLogText = (selection: Selection | null = canvasRef.current?.ownerDocument.getSelection() ?? null) => {
    if (allLogSelected()) return allLogText();
    const canvas = canvasRef.current;
    if (
      !canvas ||
      !selection ||
      selection.isCollapsed ||
      !canvas.contains(selection.anchorNode) ||
      !canvas.contains(selection.focusNode)
    )
      return "";
    return selection.toString();
  };

  // macOS routes Cmd+A through the native Edit menu (no keydown reaches the webview); redirect
  // body `selectstart` to the log rows when the log area holds focus so the filter bar stays unselected.
  useEffect(() => {
    const onSelectStart = (event: Event) => {
      const logElement = scrollRef.current;
      if (event.target !== ownerDoc.body || !logElement || !logElement.contains(ownerDoc.activeElement)) return;
      event.preventDefault();
      const canvas = canvasRef.current;
      if (canvas) ownerDoc.getSelection()?.selectAllChildren(canvas);
    };
    ownerDoc.addEventListener("selectstart", onSelectStart, true);
    return () => ownerDoc.removeEventListener("selectstart", onSelectStart, true);
  }, [ownerDoc]);

  // Wrapping changes every row's height; following lands on the end again below.
  useLayoutEffect(() => virtualizer.measure(), [softWrap, virtualizer]);

  // Follow the tail: `totalSize` changes only after the rows below have been
  // measured, so waiting on it as well is what lands us on the real last line
  // when a burst arrives (React commits, the virtualiser measures, this runs again).
  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    if (!follow) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    written.current = el.scrollTop;
  }, [rows, follow, totalSize]);

  const deviceOptions = devices.map((d) => ({
    value: d.serial,
    verbatim: true,
    label: d.model ? `${d.model} (${d.serial})` : d.serial,
    detail: d.state === "device" ? undefined : d.state,
    disabled: d.state !== "device",
  }));
  for (const sim of simulators) {
    deviceOptions.push({
      value: IOS_PREFIX + sim.udid,
      verbatim: true,
      label: tx`${sim.name} (${sim.runtime} Simulator)`,
      // Simulators often share a name ("iPhone 18 Pro Max" twice): the UDID tells them apart.
      detail: sim.udid.slice(0, 8),
      disabled: false,
    });
  }

  return (
    <div className={styles.view}>
      <div className={styles.toolbar}>
        <Select
          className={styles.device}
          aria-label={"Device"}
          placeholder="No devices"
          value={serial}
          options={deviceOptions}
          onChange={(value) => useLogcat.setState({ serial: value })}
        />
        <Select
          className={styles.level}
          aria-label={"Minimum level"}
          value={level}
          options={FILTER_LEVELS.map((value) => ({ value, label: LEVEL_LABELS[value] }))}
          onChange={(value) => useLogcat.setState({ level: value })}
        />
        <Input
          ref={filterInputRef}
          className={styles.search}
          placeholder="Filter, e.g. tag:glide -message:bitmap level:error"
          aria-label={"Filter log lines"}
          aria-expanded={completionVisible}
          aria-autocomplete="list"
          title={
            "tag: · tag~:regex · package: · package~:regex · line~:regex · -tag: · package:mine · process: · message: · pid: · level: · age:5m · is:crash · is:stacktrace · -term · a|b · (a|b) -c · ↑ for history"
          }
          invalid={filterError !== null}
          value={query}
          onKeyDown={(e) => {
            if (e.ctrlKey && !e.metaKey && !e.altKey && e.code === "Space") {
              e.preventDefault();
              const cursor = e.currentTarget.selectionStart ?? query.length;
              setCompletionState({ open: true, explicit: true, cursor, activeIndex: 0 });
              return;
            }
            if (completionVisible) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setCompletionState((state) => ({
                  ...state,
                  activeIndex: (state.activeIndex + 1) % suggestions.length,
                }));
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setCompletionState((state) => ({
                  ...state,
                  activeIndex: (state.activeIndex - 1 + suggestions.length) % suggestions.length,
                }));
                return;
              }
              if (e.key === "Tab" || e.key === "Enter") {
                e.preventDefault();
                acceptCompletion(suggestions[activeCompletionIndex]!);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setCompletionState((state) => ({ ...state, open: false, explicit: false }));
                return;
              }
            }
            if (e.key === "Enter") {
              applyFilter(query);
            } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              recall(e.key === "ArrowUp" ? 1 : -1);
            }
          }}
          onBlur={() =>
            setCompletionState((state) => (state.open ? { ...state, open: false, explicit: false } : state))
          }
          onChange={(e) => {
            browse.current = null;
            const nextValue = e.target.value;
            const cursor = e.target.selectionStart ?? nextValue.length;
            useLogcat.setState({ query: nextValue });
            setCompletionState({ open: true, explicit: false, cursor, activeIndex: 0 });
          }}
        />
        <Popup
          open={completionVisible}
          onClose={() => setCompletionState((state) => ({ ...state, open: false, explicit: false }))}
          anchor={filterInputRef}
          placement="bottom-start"
          matchWidth
          autoFocus={false}
          restoreFocus={false}
          role="listbox"
          aria-label="Filter log lines"
          className={styles.completionPopup}
        >
          {suggestions.map((item, index) => (
            <button
              key={`${item.kind}:${item.label}`}
              type="button"
              role="option"
              aria-selected={index === activeCompletionIndex}
              className={clsx(styles.completionItem, index === activeCompletionIndex && styles.completionActive)}
              onMouseDown={(event) => {
                // Keep focus on the filter input while applying the clicked completion.
                event.preventDefault();
                acceptCompletion(item);
              }}
              onMouseEnter={() => setCompletionState((state) => ({ ...state, activeIndex: index }))}
            >
              <span className={styles.completionLabel}>
                {item.highlight ? (
                  <>
                    {item.label.slice(0, item.highlight.start)}
                    <span className={styles.completionMatch}>
                      {item.label.slice(item.highlight.start, item.highlight.start + item.highlight.length)}
                    </span>
                    {item.label.slice(item.highlight.start + item.highlight.length)}
                  </>
                ) : (
                  item.label
                )}
              </span>
              {item.detail && (
                <span className={styles.completionDetail}>{item.kind === "key" ? tx(item.detail) : item.detail}</span>
              )}
            </button>
          ))}
        </Popup>
        <IconButton
          icon="package"
          title="Show only the project's app (package:mine)"
          size="small"
          pressed={mineFilter === "filter"}
          disabled={!mine.length}
          onClick={filterToApp}
        />
        <IconButton
          icon="history"
          title="Filter history"
          size="small"
          disabled={!history.length}
          onClick={(e) => showContextMenu({ clientX: e.clientX, clientY: e.clientY }, historyItems())}
        />
        <IconButton
          icon={paused ? "resume" : "pause"}
          title={paused ? "Resume" : "Pause"}
          size="small"
          pressed={paused}
          onClick={() => setPaused(!paused)}
        />
        <IconButton
          icon="arrow-down"
          title={follow ? "Following the end (click to stop)" : "Scroll to end"}
          size="small"
          pressed={follow}
          onClick={() => useLogcat.setState({ follow: !follow })}
        />
        <IconButton
          icon="soft-wrap"
          title="Soft-Wrap"
          size="small"
          pressed={softWrap}
          onClick={() => void setConsoleSoftWrap(!softWrap)}
        />
        <IconButton icon="trash" title="Clear" size="small" onClick={clearLines} />
        <IconButton
          icon="refresh"
          title="Refresh devices"
          size="small"
          disabled={loadingDevices}
          onClick={refreshDevices}
        />
      </div>

      {devicesError ? (
        <EmptyState title="No Android devices">
          <span>{devicesError}</span>
        </EmptyState>
      ) : !devices.length && !simulators.length ? (
        <EmptyState title={loadingDevices ? "Looking for devices…" : "No Android devices"}>
          <span>
            <T>Connect a device over USB, or start an emulator. Logcat uses the Android SDK's adb.</T>
          </span>
        </EmptyState>
      ) : (
        <div
          ref={scrollRef}
          className={clsx(styles.log, !softWrap && styles.noWrap)}
          role="log"
          aria-label={"Device log"}
          tabIndex={0}
          onKeyDown={(e) => {
            if (hasPrimaryModifier(e) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "a") {
              e.preventDefault();
              selectAllLog();
              return;
            }
            copySelectionOnKeyDown(e, (selection) => selectedLogText(selection));
          }}
          onCopy={(e) => {
            // Native copy (Edit menu, macOS) would take only the mounted rows when all are selected.
            if (!allLogSelected()) return;
            e.preventDefault();
            e.clipboardData.setData("text/plain", allLogText());
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            const selected = selectedLogText();
            showContextMenu({ clientX: e.clientX, clientY: e.clientY }, [
              {
                label: "Copy",
                icon: "copy",
                shortcut: formatBinding(hostBinding("Meta+C")),
                disabled: !selected,
                run: () => void copyText(selected, ownerDoc),
              },
              {
                label: "Select All",
                shortcut: formatBinding(hostBinding("Meta+A")),
                disabled: rows.length === 0,
                run: selectAllLog,
              },
              { kind: "separator" },
              { label: "Clear", icon: "trash", disabled: lines.length === 0, run: clearLines },
            ]);
          }}
          onScroll={(e) => {
            const el = e.currentTarget;
            // Our own writes always end at the bottom, so a move upwards is the user's:
            // scrolling up stops following, and only the toolbar arrow resumes it.
            const up = el.scrollTop < written.current - 4;
            written.current = el.scrollTop;
            if (up && follow && !selecting) useLogcat.setState({ follow: false });
          }}
        >
          <div ref={canvasRef} className={styles.canvas} style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((item) => {
              const line = rows.at(item.index)!;
              return (
                <div
                  key={item.key}
                  ref={virtualizer.measureElement}
                  data-index={item.index}
                  className={clsx(styles.row, styles[LEVEL_CLASS[line.level]])}
                  style={{ top: item.start }}
                >
                  <span className={styles.time}>{shortTime(line.time)}</span>
                  <span className={styles.pid}>{line.pid || ""}</span>
                  <span className={styles.tag}>{line.tag}</span>
                  <span className={styles.package} title={line.processName ?? undefined}>
                    {line.processName ?? ""}
                  </span>
                  <span className={styles.message}>
                    <MessageText message={line.message} />
                  </span>
                </div>
              );
            })}
          </div>
          {!rows.length && (
            <div className={styles.empty}>
              {lines.length ? <T>No lines match the filter</T> : <T>Waiting for output…</T>}
            </div>
          )}
        </div>
      )}

      <div className={styles.status}>
        <span>{status === "running" ? <T>Streaming</T> : status === "error" ? <T>Stopped</T> : <T>Idle</T>}</span>
        {paused && <span className={styles.warn}>Paused</span>}
        {filterError && <span className={styles.error}>Filter ignored: {filterError}</span>}
        {noMine && (
          <span className={styles.warn}>
            <T>package:mine matches nothing: the project has no synced Android app module</T>
          </span>
        )}
        <span className={styles.count}>
          {rows.length === lines.length ? lines.length : `${rows.length} / ${lines.length}`}
        </span>
        {error && <span className={styles.error}>{error}</span>}
      </div>
    </div>
  );
}
