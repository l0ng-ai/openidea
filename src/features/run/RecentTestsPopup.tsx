import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { executeAction } from "@/platform/actions";
import { useFormFactor } from "@/platform/formFactor";
import { tx } from "@/platform/i18n";
import { HighlightedText, List, PickerPopup, SearchField, T, fuzzyMatch, listNavigate } from "@/ui";
import { useRowHeight } from "@/ui/density";
import { configLabel } from "./configs";
import { openTarget, runDirectory } from "./navigate";
import { recentTests, useRecentTests, type RecentTest } from "./recentTests";
import { containerTarget } from "./remote";
import { baseConfigOf, rerunConfig, runTestPaths, startRun, useRun } from "./store";
import { jvmNodeTarget, StatusIcon } from "./TestTreeView";
import styles from "./Run.module.css";

const WIDTH = 500;
const MAX_ROWS = 14;

/** Runs a passed run's configuration again, or only the failed test. */
async function launch(e: RecentTest, debug: boolean) {
  if (e.kind === "test" && (await runTestPaths(baseConfigOf(e), [e.path], e.path.at(-1)!, debug))) return;
  // Also for a test whose runner can't be told to run it alone.
  const config = rerunConfig(e);
  if (debug) await executeAction("run.debugConfig", config);
  else await startRun(config, undefined, e.baseConfig && baseConfigOf(e));
}

function jumpToSource(e: RecentTest & { kind: "test" }) {
  const target = e.location ?? jvmNodeTarget(e);
  if (target)
    void openTarget(target, runDirectory(e.config.cwd), true, e.config.module, containerTarget(e.config) ?? undefined);
}

/** IDEA's Recent Tests: Enter runs, Shift+Enter debugs, F4 opens a failed test's source. */
export function RecentTestsOverlay() {
  return useRecentTests((s) => s.open) ? <RecentTestsPopup /> : null;
}

function RecentTestsPopup() {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const rowHeight = useRowHeight(phone ? 32 : 24);
  const [entries] = useState(() => {
    const { configs } = useRun.getState();
    return recentTests().map((entry) =>
      entry.kind === "test"
        ? { entry, name: entry.path.at(-1)!, detail: entry.path.slice(0, -1).join(" › ") }
        : { entry, name: configLabel(entry.config, configs), detail: tx`${entry.count} passed` },
    );
  });
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const rows = useMemo(
    () =>
      entries.flatMap((row) => {
        const name = query ? fuzzyMatch(row.name, query) : null;
        const detail = query && !name && row.entry.kind === "test" ? fuzzyMatch(row.detail, query) : null;
        return !query || name || detail ? [{ ...row, nameMatch: name, detailMatch: detail }] : [];
      }),
    [entries, query],
  );
  // As in the configuration chooser, holding Shift switches to Debug.
  const [shift, setShift] = useState(false);
  useEffect(() => {
    const track = (e: globalThis.KeyboardEvent) => setShift(e.shiftKey);
    const reset = () => setShift(false);
    window.addEventListener("keydown", track, true);
    window.addEventListener("keyup", track, true);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", track, true);
      window.removeEventListener("keyup", track, true);
      window.removeEventListener("blur", reset);
    };
  }, []);

  const close = () => useRecentTests.setState({ open: false });
  const choose = (e: RecentTest | undefined, debug: boolean) => {
    if (!e) return;
    close();
    void launch(e, debug);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const entry = rows[active]?.entry;
    if (e.key === "Enter") {
      e.preventDefault();
      choose(entry, e.shiftKey);
    } else if (e.key === "F4" && entry?.kind === "test") {
      e.preventDefault();
      close();
      jumpToSource(entry);
    } else {
      const next = listNavigate(e.key, { items: rows, active, wrap: true });
      if (next === null) return;
      e.preventDefault();
      setActive(next);
    }
  };

  return (
    <PickerPopup
      open
      anchor={{ x: Math.max(0, Math.round((window.innerWidth - WIDTH) / 2)), y: Math.round(window.innerHeight / 5) }}
      onClose={close}
      placement="bottom-start"
      aria-label="Recent Tests"
      className={styles.chooser}
      style={{ width: WIDTH }}
      trapFocus
    >
      <div className={styles.chooserCaption}>
        <T>{shift ? "Debug Recent Tests" : "Run Recent Tests"}</T>
      </div>
      <div className={styles.chooserSearch}>
        <SearchField
          value={query}
          onChange={(v) => {
            setQuery(v);
            setActive(0);
          }}
          placeholder="Search tests"
          aria-label="Search tests"
          data-autofocus=""
          onKeyDown={onKeyDown}
          variant="bare"
        />
      </div>
      <div className={styles.chooserViewport} style={{ height: Math.min(entries.length, MAX_ROWS) * rowHeight }}>
        <List
          aria-label="Recent Tests"
          className={styles.chooserList}
          items={rows}
          getKey={(r) => `${r.entry.kind}:${r.entry.key}`}
          activeIndex={active}
          onActiveChange={setActive}
          focusable={false}
          hoverSelects={!phone}
          rowHeight={rowHeight}
          onActivate={(r) => choose(r.entry, shift)}
          renderItem={(r) => (
            <span className={styles.chooserRow}>
              <StatusIcon status={r.entry.kind === "test" ? "failed" : "passed"} />
              <span className={styles.chooserName} title={r.name}>
                <HighlightedText text={r.name} indices={r.nameMatch} />
              </span>
              <span className={styles.chooserMuted} title={r.detail}>
                <HighlightedText text={r.detail} indices={r.detailMatch} />
              </span>
            </span>
          )}
        />
      </div>
      {!phone && (
        <div className={styles.chooserHint}>
          <T>Hold Shift to Debug, F4 to jump to a failed test's source</T>
        </div>
      )}
    </PickerPopup>
  );
}
