/** Capturing screenshots of the running Unity Editor's Game and Scene views. */
import { chooseSavePath } from "@/platform/choosePath";
import { setContext } from "@/platform/context";
import { writeDesktopBase64 } from "@/platform/desktopFiles";
import { tx } from "@/platform/i18n";
import {
  call,
  commands,
  isCancelled,
  nextRequestId,
  type RequestId,
  type UnityScreenshot,
  type UnityScreenshotView,
} from "@/platform/ipc";
import { projectSession } from "@/platform/projectSession";
import { editorService, notifications } from "@/workbench/contributions";

/** A Unity screenshot is available to save with the explicit Save As action. */
export const SCREENSHOT = "unity.screenshot";

let latest: UnityScreenshot | null = null;
let pendingRequest: RequestId | null = null;
let captureGeneration = 0;

/** Forgets the captured screenshot and cancels a capture still running for the old project. */
export function clearUnityScreenshot() {
  captureGeneration++;
  if (pendingRequest !== null) {
    void Promise.resolve(commands.cancelRequest(pendingRequest)).catch(() => {});
    pendingRequest = null;
  }
  latest = null;
  setContext(SCREENSHOT, false);
}

/** Captures the Unity Editor's Game or Scene view into IDE-managed temporary storage and opens the image in an editor tab. */
export async function captureUnityScreenshot(view: UnityScreenshotView): Promise<void> {
  const session = projectSession();
  const generation = ++captureGeneration;
  if (pendingRequest !== null) {
    void Promise.resolve(commands.cancelRequest(pendingRequest)).catch(() => {});
  }
  const request = nextRequestId();
  pendingRequest = request;
  let screenshot: UnityScreenshot;
  try {
    screenshot = await call(commands.unityCaptureScreenshot(view, request));
  } catch (err) {
    if (session !== projectSession() || generation !== captureGeneration || isCancelled(err)) return;
    notifications().notify({
      group: "unity",
      level: "warning",
      key: "unity.screenshot",
      userInitiated: true,
      title: tx("Unity did not capture a screenshot"),
      body: tx(err instanceof Error ? err.message : String(err)),
    });
    return;
  } finally {
    if (pendingRequest === request) pendingRequest = null;
  }
  if (session !== projectSession() || generation !== captureGeneration) return;
  latest = screenshot;
  setContext(SCREENSHOT, true);
  try {
    await editorService().openFile(screenshot.path, { focus: true });
  } catch (err) {
    if (session !== projectSession() || generation !== captureGeneration) return;
    notifications().notify({
      group: "unity",
      level: "warning",
      key: "unity.screenshot",
      userInitiated: true,
      title: tx("Could not open the Unity screenshot"),
      body: tx(err instanceof Error ? err.message : String(err)),
    });
  }
}

/** Saves the last captured Unity screenshot to a path the user chooses, never automatically. */
export async function saveUnityScreenshot(): Promise<void> {
  const screenshot = latest;
  if (!screenshot) return;
  const session = projectSession();
  try {
    const to = await chooseSavePath({
      title: tx("Save Unity Screenshot"),
      defaultPath: `unity-${screenshot.view}.png`,
      filters: [{ name: "PNG", extensions: ["png"] }],
    });
    if (!to || session !== projectSession()) return;
    const url = await call(commands.fsReadImage(screenshot.path));
    if (session !== projectSession()) return;
    await writeDesktopBase64(to, url.slice(url.indexOf(",") + 1));
  } catch (err) {
    if (session !== projectSession()) return;
    notifications().notify({
      group: "unity",
      level: "warning",
      key: "unity.screenshot",
      userInitiated: true,
      title: tx("Could not save the Unity screenshot"),
      body: tx(err instanceof Error ? err.message : String(err)),
    });
  }
}
