import { matchingUrlHandlers, runSingleUrlHandler, URL_HANDLER_TIMEOUT_MS } from "./openUrl";

/** Snapshot the actual registrations. A replacement, even with the same id, needs fresh consent. */
export function externalUrlChoices(probe: string) {
  const parsed = new URL(probe);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return [];
  return matchingUrlHandlers(probe).flatMap((handler) => {
    const external = handler.external;
    if (!external) return [];
    return [
      {
        label: external.label,
        async open(url: string, current: () => boolean) {
          const target = new URL(url);
          if (
            target.origin !== parsed.origin ||
            target.pathname !== parsed.pathname ||
            target.username ||
            target.password
          )
            return false;
          if (!current() || !(await external.revalidate(target))) return false;
          if (!current() || !matchingUrlHandlers(url).includes(handler)) return false;
          return runSingleUrlHandler(handler, url, URL_HANDLER_TIMEOUT_MS);
        },
      },
    ];
  });
}
