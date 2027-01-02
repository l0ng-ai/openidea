import { useRef, useState } from "react";
import clsx from "clsx";
import { BarButton, Icon, IconButton, Menu, Spinner, type MenuItem } from "@/ui";
import { executeActionFrom } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { useTx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { runExecutors, useRunExecutors, useDebugRunSessions } from "@/workbench/contributions";
import { configIcon, moduleSuffixes } from "./configs";
import { cmakeConfigName, cmakeDebugUnavailable } from "./cmake";
import { AndroidVariantChooser } from "./AndroidVariantChooser";
import { currentFlutterDevice, useFlutterDevices } from "@/workbench/flutterDevices";
import { CMakeProfileChooser } from "./CMakeProfileChooser";
import { UnrealTargetChooser } from "./UnrealTargetChooser";
import { FlutterDeviceChooser } from "./FlutterDeviceChooser";
import { IosSimulatorChooser } from "./IosSimulatorChooser";
import { DeviceChooser } from "./DeviceChooser";
import { useRemoteLabel } from "./remote";
import { CURRENT_FILE, useRun, isLive } from "./store";
import { compoundTargets, selectedTarget } from "./sessionTargets";
import { withoutAttachedDebug } from "./serviceSessions";
import { isDebugOnly } from "./types";
import styles from "./Run.module.css";
import { useChromeIconSize } from "@/ui/density";

/** Title bar: configuration chooser, Run / Debug, and Rerun / Stop while running. */
export function RunWidget() {
  const iconSize = useChromeIconSize();
  const tx = useTx();
  const label = useRemoteLabel();
  const configs = useRun((s) => s.configs);
  const selectedId = useRun((s) => s.selectedId);
  const sessions = useRun((s) => s.sessions);
  const chooserOpen = useRun((s) => s.chooserOpen);
  const selected = configs.find((c) => c.id === selectedId);
  const selectedName = selected ? cmakeConfigName(selected, tx) + moduleSuffixes(configs)(selected) : "";
  const debugUnavailable = !!selected && cmakeDebugUnavailable(selected);
  const currentFile = selectedId === CURRENT_FILE;
  // Remote JVM Debug and the like: only Debug applies, as in IDEA.
  const debugOnly = !!selected && isDebugOnly(selected);
  const running = sessions.filter((s) => isLive(s));
  const debug = useDebugRunSessions((s) => s.sessions);
  const debugServices = useDebugRunSessions((s) => s.serviceSessions);
  const compoundRunning = compoundTargets(selected, running, debug);
  // A Flutter configuration's target is its instance on the toolbar's device.
  useFlutterDevices((s) => (selected?.kind === "flutter" ? currentFlutterDevice(s)?.id : null));
  const target = selectedTarget(selectedId, running, debug, selected);
  const { active, debugging, showLoading, launch } = useLaunchFeedback(selectedId, target, compoundRunning);
  // A build (Build Project, or a CMake build configuration) runs in the Build window: Stop
  // reaches it too, as in CLion.
  const building = useContextKeys((s) => !!s["build.running"]);
  const runCount = withoutAttachedDebug(running, debugServices).length;
  // The count is the running processes (a build before launch is not another one).
  const processCount = runCount + debug.length;
  const count = processCount + (building ? 1 : 0);
  const stopping = running.some((s) => s.status === "stopping") || debug.some((s) => s.status === "stopping");
  const stop = () => void executeActionFrom("toolbar", "run.stop", "widget");
  const targetStopping =
    selected?.kind === "flutter"
      ? target?.status === "stopping"
      : running.some((s) => s.status === "stopping" && s.config.id === selectedId) ||
        debug.some((s) => s.status === "stopping" && s.configId === selectedId);
  const stopName = compoundRunning.length
    ? selected?.name
    : (target?.name ?? running[0]?.config.name ?? debug[0]?.name ?? (building ? tx("Build") : undefined));
  const moreRef = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const executors = useRunExecutors((s) => s.executors);
  // IDEA: the selected configuration's other executors (Run with Coverage, Profile) come first.
  const executorItems: MenuItem[] = selected
    ? runExecutors(executors)
        .filter((e) => e.supports(selected))
        .map((e) => ({ kind: "action", action: e.action, label: e.label(selected.name), icon: e.icon }))
    : [];
  const moreItems: MenuItem[] = [
    ...executorItems,
    ...(executorItems.length ? [{ kind: "separator" } as const] : []),
    { kind: "action", action: "run.runContext" },
    { kind: "action", action: "run.debugContext" },
    { kind: "separator" },
    { kind: "action", action: "run.editConfigs" },
    { kind: "action", action: "run.reloadConfigs" },
  ];

  return (
    <div className={styles.widget}>
      <CMakeProfileChooser />
      <UnrealTargetChooser />
      <AndroidVariantChooser />
      <FlutterDeviceChooser />
      <IosSimulatorChooser />
      <BarButton
        variant="title"
        className={styles.widgetChooser}
        tooltip={tx("Run/Debug Configurations")}
        shortcut={shortcutLabel("run.chooseConfig")}
        aria-haspopup="listbox"
        aria-expanded={chooserOpen}
        data-run-chooser=""
        data-toolbar-icon-dropdown={selected ? "" : undefined}
        onClick={() => void executeActionFrom("toolbar", "run.chooseConfig", "select")}
      >
        {selected && (
          // IDEA: the configuration's type icon, with a status dot on its top-right corner while active.
          <span className={styles.widgetConfigIcon}>
            <Icon name={configIcon(selected)} size={16} />
            {active && !showLoading && (
              <span className={styles.widgetStatusDot} aria-label={debugging ? "Debugging" : "Running"} role="img" />
            )}
          </span>
        )}
        <span className={styles.widgetName} data-toolbar-label="">
          {selected
            ? label({ name: selectedName, target: selected.target })
            : tx(currentFile ? "Current File" : "Select Configuration")}
        </span>
        <Icon name="chevron-down" size={16} className={styles.widgetChevron} />
      </BarButton>
      <DeviceChooser config={selected} />
      <span className={styles.widgetButtons}>
        {showLoading ? (
          <>
            {debugging && (
              <IconButton
                icon="run"
                size="large"
                iconSize={iconSize - 2}
                className={clsx(styles.widgetButton, styles.widgetRun)}
                title="Run"
                disabled
              />
            )}
            <span className={clsx(styles.widgetButton, styles.widgetLoading)}>
              <Spinner variant="spokes" size={iconSize - 2} label={tx("Starting…")} />
            </span>
            {!debugging && !debugUnavailable && (
              <IconButton
                icon="debug"
                size="large"
                iconSize={iconSize - 2}
                className={styles.widgetButton}
                title="Debug"
                disabled
              />
            )}
          </>
        ) : active && !selected?.allowParallel ? (
          <>
            {target?.paused ? (
              // Paused: Resume takes the other executor's slot, as in IDEA.
              <IconButton
                icon="resume"
                size="large"
                iconSize={iconSize}
                className={styles.widgetButton}
                title="Resume Program"
                shortcut={shortcutLabel("debug.resume")}
                onClick={() => target.resume()}
              />
            ) : (
              debugging && (
                // Running in Debug mode keeps the Run slot visible, as in IDEA.
                <IconButton
                  icon="run"
                  size="large"
                  iconSize={iconSize}
                  className={clsx(styles.widgetButton, styles.widgetRun)}
                  title={selected ? tx`Run '${selectedName}'` : "Run"}
                  shortcut={shortcutLabel("run.run")}
                  disabled={debugOnly}
                  onClick={() => void launch("run.run")}
                />
              )
            )}
            <IconButton
              icon={debugging ? "restart-debug-filled" : "rerun-filled"}
              size="large"
              iconSize={16}
              className={clsx(styles.widgetButton, styles.widgetFilled, styles.widgetFilledRun)}
              title={
                debugging
                  ? tx`Restart Debug '${selected?.name ?? target?.name ?? ""}'`
                  : tx`Rerun '${selected?.name ?? target?.name ?? ""}'`
              }
              shortcut={shortcutLabel(debugging ? "run.debug" : "run.run")}
              disabled={!!target && (!target.rerun || targetStopping)}
              onClick={() => void launch(debugging ? "run.debug" : "run.run")}
            />
            {!debugging && (
              // Running in Run mode keeps the Debug slot visible, as in IDEA.
              <IconButton
                icon="debug"
                size="large"
                iconSize={iconSize}
                className={styles.widgetButton}
                title={selected ? tx`Debug '${selectedName}'` : "Debug"}
                shortcut={shortcutLabel("run.debug")}
                disabled={debugUnavailable}
                onClick={() => void launch("run.debug")}
              />
            )}
          </>
        ) : (
          <>
            <IconButton
              icon="run"
              size="large"
              iconSize={iconSize}
              className={clsx(styles.widgetButton, styles.widgetRun)}
              title={
                selected
                  ? debugOnly
                    ? tx`'${selected.name}' can only be debugged`
                    : tx`Run '${selectedName}'`
                  : currentFile
                    ? "Run Current File"
                    : "Run"
              }
              shortcut={shortcutLabel("run.run")}
              disabled={(!selected && !currentFile) || debugOnly}
              onClick={() => void launch("run.run")}
            />
            <IconButton
              icon="debug"
              size="large"
              iconSize={iconSize}
              className={styles.widgetButton}
              title={selected ? tx`Debug '${selectedName}'` : currentFile ? "Debug Current File" : "Debug"}
              shortcut={shortcutLabel("run.debug")}
              disabled={(!selected && !currentFile) || debugUnavailable}
              onClick={() => void launch("run.debug")}
            />
          </>
        )}
        {count > 0 &&
          (stopping ? (
            // Between Stop and the exit: a spinner says the process is shutting down, and the
            // button kills it on the next click (IDEA's Stop turns into Kill process).
            <button
              type="button"
              className={clsx(styles.widgetButton, styles.widgetFilled, styles.widgetFilledStop, styles.widgetStopping)}
              title={tx`Kill process`}
              aria-label={tx`Kill process`}
              onClick={stop}
            >
              <Spinner size={14} />
            </button>
          ) : (
            // With several processes Stop lists them (IDEA); the badge says how many.
            <span className={styles.stopButton} data-run-stop="">
              <IconButton
                icon="stop-filled"
                size="large"
                iconSize={16}
                className={clsx(styles.widgetButton, styles.widgetFilled, styles.widgetFilledStop)}
                title={processCount > 1 ? tx`Stop (${processCount} running)` : tx`Stop '${stopName ?? ""}'`}
                shortcut={shortcutLabel("run.stop")}
                aria-haspopup={count > 1 ? "menu" : undefined}
                onClick={stop}
              />
              {processCount > 1 && (
                <span className={styles.stopCount} aria-hidden="true">
                  {processCount}
                </span>
              )}
            </span>
          ))}
        <IconButton
          ref={moreRef}
          icon="more"
          size="large"
          iconSize={iconSize}
          className={styles.widgetButton}
          title="More Actions"
          aria-haspopup="menu"
          aria-expanded={moreOpen}
          onClick={() => setMoreOpen((v) => !v)}
        />
        <Menu
          open={moreOpen}
          anchor={moreRef}
          items={moreItems}
          placement="bottom-end"
          onClose={() => setMoreOpen(false)}
        />
      </span>
    </div>
  );
}

/** Acknowledges widget clicks before a session exists; session state covers other entry points. */
function useLaunchFeedback(
  selectedId: string | null,
  target: ReturnType<typeof selectedTarget>,
  compoundRunning: ReturnType<typeof compoundTargets>,
) {
  const [pendingLaunches, setPendingLaunches] = useState<{ configId: string | null; debug: boolean }[]>([]);
  const launching = useRef(new Set<string | null>());
  const pending = pendingLaunches.find((launch) => launch.configId === selectedId);
  const active = !!target || compoundRunning.length > 0;
  // Don't replace a live toolbar button with a spinner while a rerun confirmation dialog is open.
  const showPending = !!pending && !active;
  const debugging = showPending ? pending.debug : !!target?.debug;
  const starting =
    showPending || target?.status === "starting" || compoundRunning.some((session) => session.status === "starting");
  const stopping = target?.status === "stopping" || compoundRunning.some((session) => session.status === "stopping");
  const launch = async (action: "run.run" | "run.debug") => {
    if (launching.current.has(selectedId)) return;
    launching.current.add(selectedId);
    setPendingLaunches((pending) => [...pending, { configId: selectedId, debug: action === "run.debug" }]);
    try {
      await executeActionFrom("toolbar", action, "widget");
    } finally {
      launching.current.delete(selectedId);
      setPendingLaunches((pending) => pending.filter((launch) => launch.configId !== selectedId));
    }
  };
  const showLoading = !stopping && starting;
  return { active, debugging, showLoading, launch };
}
