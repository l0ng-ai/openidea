import { useEffect } from "react";
import { choosePath } from "@/platform/choosePath";
import { tx } from "@/platform/i18n";
import { call, commands, type CocosProcess, type CocosGameView } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { usePlatform } from "@/platform/platformInfo";
import { basename, useProject } from "@/platform/project";
import { projectSession } from "@/platform/projectSession";
import { useRemote } from "@/platform/remote";
import { Dialog, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import debug from "../../../../crates/ide-dap/src/cocos_debug.json";
import creator from "@/platform/cocosDebug.json";
import { attachConfig, attachDetail } from "../attach";
import { canAttachCocos, gameViewResult, reselectCocosTarget } from "../attachPopup";
import { startSession } from "../state";
import { useOverlays, type AttachPopupState } from "./popoverStore";
import styles from "./Overlays.module.css";

function statusHint(view: AttachPopupState["gameView"], busy: boolean, windows: boolean) {
  if (!view) return busy ? "Checking for a Game View preview…" : null;
  switch (view.state) {
    case "notRunning":
      return view.launched
        ? "Waiting for Cocos Creator to start…"
        : "Cocos Creator is not running for this project. Start it in debug mode to use Game View.";
    case "needsRestart":
      return "Save your work and close this project in Cocos Creator. Then refresh here and start Creator in debug mode.";
    case "waiting":
      return "In Cocos Creator, start the in-editor preview. OpenIDEA will keep checking for Game View.";
    case "ready":
      return "Game View is ready. Disconnecting the debugger leaves the preview running.";
    case "unsupported":
      return windows
        ? "Check that this project uses a supported Cocos Creator installation and local debug settings."
        : "Game View debugging is currently available on Windows only.";
    case "ambiguous":
      return "More than one Creator instance or preview matches this project. Close the extra instances and refresh.";
    default:
      return "Game View is unavailable. Check the Creator project and refresh.";
  }
}

const timeout = "Game View did not become ready in time. Start the in-editor preview in Creator, then refresh.";

function current(popup: AttachPopupState) {
  const { project } = useProject.getState();
  return (
    useOverlays.getState().attach === popup &&
    popup.mode === "cocos-game-view" &&
    popup.session === projectSession() &&
    canAttachCocos() &&
    popup.projectRoot === project?.root &&
    popup.editorVersion === project?.cocos?.editorVersion
  );
}

function sameTarget(left: CocosProcess, right: CocosProcess) {
  return (
    left.pid === right.pid &&
    left.port === right.port &&
    left.host === right.host &&
    left.cocos.url === right.cocos.url &&
    left.cocos.webSocketDebuggerUrl === right.cocos.webSocketDebuggerUrl
  );
}

// A native start can outlive its popup. A reopened picker must not start a second instance.
const starting = new Map<string, Promise<CocosGameView>>();
function startCreator(root: string, executable: string) {
  const existing = starting.get(root);
  if (existing) return existing;
  const result = call(commands.debugStartCocosGameView(executable)).finally(() => starting.delete(root));
  starting.set(root, result);
  return result;
}

async function request(popup: AttachPopupState, action: "refresh" | "poll" | "start" | "attach") {
  const { projectRoot: root, gameView: previous } = popup;
  if (!root || !current(popup) || popup.processes === null) return;
  let pending: AttachPopupState = {
    ...popup,
    processes: null,
    error: null,
    gameView: popup.error === timeout ? undefined : previous,
  };
  useOverlays.setState({ attach: pending });
  try {
    let executable = previous?.editorPath;
    if (action === "start" && !executable) {
      const file = debug.gameView.creatorExecutable;
      executable = await choosePath({
        directory: false,
        title: tx("Select CocosCreator.exe"),
        filters: [{ name: file, extensions: [file.slice(file.lastIndexOf(".") + 1)] }],
      });
      if (!current(pending)) return;
      if (!executable) {
        useOverlays.setState({ attach: popup });
        return;
      }
    }

    // A project can start while the file picker is open, and a preview can be replaced before Attach.
    let result = await call(commands.debugCocosGameView());
    if (!current(pending)) return;
    // After a manual restart, reuse the signed editor we just observed for this project.
    // Keep this suggestion in the open dialog only. The host verifies it again on launch.
    if (
      action === "refresh" &&
      previous?.state === "needsRestart" &&
      previous.editorPath &&
      result.state === "notRunning" &&
      !result.editorPath
    ) {
      result = { ...result, editorPath: previous.editorPath };
    }
    if (action === "start" && result.state === "notRunning" && executable) {
      const path = ipcPath(executable);
      if (
        !/^[A-Za-z]:\//.test(path) ||
        basename(path).toLowerCase() !== debug.gameView.creatorExecutable.toLowerCase()
      ) {
        throw new Error(tx("Choose a local CocosCreator.exe file."));
      }
      if (!result.editorPath || ipcPath(result.editorPath) === path) {
        pending = { ...pending, gameView: gameViewResult(result, root, true).gameView };
        useOverlays.setState({ attach: pending });
        result = await startCreator(root, path);
        if (!current(pending)) return;
      }
    }
    const next = gameViewResult(result, root, pending.gameView?.launched, pending.gameView?.watchUntil);
    let error: string | null = null;
    if (action === "attach") {
      const target = next.gameView.target;
      if (target && previous?.target && sameTarget(previous.target, target)) {
        const config = await attachConfig(target, root);
        if (!current(pending)) return;
        useOverlays.setState({ attach: null });
        await startSession(config, {
          rerunnable: false,
          runConfig: popup.runConfig,
          reselect: reselectCocosTarget(popup),
        }).catch((e: unknown) => {
          if (popup.session === projectSession() && canAttachCocos()) {
            notifications().notify({
              group: "run",
              level: "error",
              key: "debug.attach",
              title: creator.gameViewPicker.title,
              body: e instanceof Error ? e.message : String(e),
            });
          }
        });
        return;
      }
      error = "The Game View target changed. Check the current preview before attaching.";
    }
    useOverlays.setState({ attach: { ...popup, ...next, error } });
  } catch (e) {
    if (!current(pending)) return;
    const error = e instanceof Error ? e.message : String(e);
    // A failed recheck must not leave an old target looking ready.
    const next = action === "start" ? popup : { ...popup, gameView: undefined, processes: [] };
    useOverlays.setState({ attach: { ...next, error } });
  }
}

export function GameViewPicker() {
  const popup = useOverlays((s) => s.attach);
  const windows = usePlatform((s) => s.os === "windows");
  useEffect(() => {
    const invalidate = () => {
      const active = useOverlays.getState().attach;
      if (active?.mode === "cocos-game-view" && !current(active)) useOverlays.setState({ attach: null });
    };
    const stopProject = useProject.subscribe(invalidate);
    const stopRemote = useRemote.subscribe(invalidate);
    invalidate();
    return () => {
      stopRemote();
      stopProject();
    };
  }, []);
  useEffect(() => {
    const until = popup?.gameView?.watchUntil;
    if (!popup || !until || popup.error === timeout) return;
    // During a request only the deadline remains armed, never a second probe.
    const remaining = Math.max(0, until - Date.now());
    const delay = popup.processes === null ? remaining : Math.min(debug.gameView.pollIntervalMs, remaining);
    const timer = window.setTimeout(() => {
      if (!current(popup)) return;
      if (popup.processes === null || Date.now() >= until) {
        useOverlays.setState({ attach: { ...popup, processes: [], error: timeout } });
      } else void request(popup, "poll");
    }, delay);
    return () => window.clearTimeout(timer);
  }, [popup]);

  if (!popup || popup.mode !== "cocos-game-view") return null;
  const { gameView, error } = popup;
  const busy = popup.processes === null;
  const start = gameView?.state === "notRunning" && !gameView.launched;
  const close = () => {
    if (useOverlays.getState().attach === popup) useOverlays.setState({ attach: null });
  };
  const hint = statusHint(gameView, busy, windows);
  return (
    <Dialog
      open
      title={creator.gameViewPicker.title}
      aria-label={creator.gameViewPicker.title}
      onClose={close}
      width={560}
      blockWorkbenchShortcuts
      buttons={[
        { label: "Refresh", role: "extra", disabled: busy, onClick: () => void request(popup, "refresh") },
        { label: "Cancel", role: "cancel", onClick: close },
        {
          label: start ? creator.gameViewPicker.start : "Attach",
          role: "default",
          disabled: busy || !(start || gameView?.target),
          onClick: () => void request(popup, start ? "start" : "attach"),
        },
      ]}
    >
      <div className={styles.gameView} aria-busy={busy}>
        <dl>
          <dt>
            <T>Project</T>
          </dt>
          <dd>{popup.projectRoot}</dd>
          {gameView?.editorPath && (
            <>
              <dt>
                <T>Executable</T>
              </dt>
              <dd>{gameView.editorPath}</dd>
            </>
          )}
          {gameView?.target && (
            <>
              <dt>
                <T>PID</T>
              </dt>
              <dd>
                {gameView.target.pid} · {attachDetail(gameView.target)}
              </dd>
            </>
          )}
        </dl>
        {hint && error !== timeout && <div role="status">{tx(hint)}</div>}
        {error && <div role="alert">{tx(error)}</div>}
      </div>
    </Dialog>
  );
}
