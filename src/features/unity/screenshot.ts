/** Capturing screenshots of the running Unity Editor's Game and Scene views. */
import { tx } from "@/platform/i18n";
import { call, commands, type UnityScreenshot, type UnityScreenshotView } from "@/platform/ipc";
import { projectSession } from "@/platform/projectSession";
import { editorService, notifications } from "@/workbench/contributions";

/** Captures the Unity Editor's Game or Scene view and opens the image in an editor tab. */
export async function captureUnityScreenshot(view: UnityScreenshotView): Promise<void> {
  const session = projectSession();
  let screenshot: UnityScreenshot;
  try {
    screenshot = await call(commands.unityCaptureScreenshot(view));
  } catch (err) {
    if (session !== projectSession()) return;
    notifications().notify({
      group: "unity",
      level: "warning",
      key: "unity.screenshot",
      userInitiated: true,
      title: tx("Unity did not capture a screenshot"),
      body: tx(err instanceof Error ? err.message : String(err)),
    });
    return;
  }
  if (session !== projectSession()) return;
  try {
    await editorService().openFile(screenshot.path, { focus: true });
  } catch (err) {
    if (session !== projectSession()) return;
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
