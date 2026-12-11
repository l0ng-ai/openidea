/** Offers the .NET Aspire Dashboard an AppHost announces on its Run or Debug console. */
import { openExternalUrl } from "@/platform/openUrl";
import { notifications } from "./contributions";

/**
 * The dashboard's login URL, with its token: `Login to the dashboard at <url>` from the AppHost,
 * `Dashboard:  <url>` from the Aspire CLI that `dotnet run` hands newer AppHosts to. On a
 * terminal the CLI wraps the visible text; the full URL is in its hyperlink escape, which
 * comes first. A control character or space must follow, so half a chunk never matches.
 */
// oxlint-disable-next-line no-control-regex -- terminal escapes end the URL
const LOGIN_URL = /https?:\/\/[^\x00-\x20"'<>]+\/login\?t=[^\x00-\x20"'<>&]+(?=[\x00-\x20])/;

/** Watches one AppHost session's output and offers its dashboard once, under `key`. */
export function watchAspireDashboard(key: string, name: string): (text: string) => void {
  let tail = "";
  let offered = false;
  return (text) => {
    if (offered) return;
    tail += text;
    const url = LOGIN_URL.exec(tail)?.[0];
    // Enough to hold a URL split between two chunks.
    tail = tail.slice(-2048);
    if (!url) return;
    offered = true;
    notifications().notify({
      group: "run",
      level: "info",
      key,
      sticky: true,
      title: "Aspire Dashboard is ready",
      body: name,
      actions: [{ label: "Open Dashboard", run: () => void openExternalUrl(url) }],
    });
  };
}

/** The AppHost ended: its dashboard and token went with it. */
export function expireAspireDashboard(key: string): void {
  notifications().expire?.(key);
}
