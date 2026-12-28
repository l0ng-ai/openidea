/** Tells signed-in users about new reviews of their plugins and replies to their reviews. */
import type { ReviewNews } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { backgroundRequestsBlocked, onBackgroundRequestsChange } from "@/platform/backgroundRequests";
import { tx } from "@/platform/i18n";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { accountAvailable } from "@/workbench/account";
import { notifications } from "@/workbench/contributions";
import { REVIEWS_FOCUS, SETTINGS_PAGE_ID, usePlugins } from "./store";

/** After start-up has settled. */
const FIRST_CHECK = 30_000;
/** The backend asks the service at most every 30 minutes, for all windows together. */
const CHECK_INTERVAL = 31 * 60_000;
/** After signing in, which brings what was written before. */
const SIGN_IN_CHECK = 2_000;

const nameOf = (id: string) => {
  const { plugins, market } = usePlugins.getState();
  return plugins.find((p) => p.id === id)?.name ?? market?.find((p) => p.id === id)?.name ?? id;
};

const describe = (n: ReviewNews) =>
  n.kind === "reply"
    ? tx`${n.from} replied to your review of ${nameOf(n.plugin)}`
    : tx`${n.from} reviewed ${nameOf(n.plugin)}`;

export function announceReviewNews(news: readonly ReviewNews[]) {
  const [first] = news;
  if (!first) return;
  const names = [...new Set(news.map((n) => nameOf(n.plugin)))];
  notifications().notify({
    // "Don't Show Again" turns all of them off; Settings then lists them by the title.
    muteId: "plugins.reviews",
    group: "plugins",
    level: "info",
    title: "Plugin reviews and replies",
    body: news.length === 1 ? describe(first) : tx`${news.length} new: ${names.join(", ")}`,
    actions: [
      {
        label: "Show Reviews",
        run: () => void executeAction("file.settings", `${SETTINGS_PAGE_ID}#${REVIEWS_FOCUS}${first.plugin}`),
      },
    ],
  });
}

export function startReviewNews(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let live = true;
  const check = async () => {
    // Offline, or the service is down: the next check tries again.
    const news = await call(commands.pluginReviewNews()).catch((error: unknown) => {
      console.warn("plugin reviews: no news", error);
      return [];
    });
    if (!live) return;
    announceReviewNews(news);
    schedule(CHECK_INTERVAL);
  };
  const schedule = (delay: number) => {
    clearTimeout(timer);
    if (!backgroundRequestsBlocked()) timer = setTimeout(() => void check(), delay);
  };
  const unlisten: Array<() => void> = [];
  void accountAvailable().then((available) => {
    if (!available || !live) return;
    schedule(FIRST_CHECK);
    unlisten.push(
      onIdeEvent("accountChanged", () => schedule(SIGN_IN_CHECK)),
      onBackgroundRequestsChange(() => schedule(FIRST_CHECK)),
    );
  });
  return () => {
    live = false;
    clearTimeout(timer);
    unlisten.forEach((off) => off());
  };
}
