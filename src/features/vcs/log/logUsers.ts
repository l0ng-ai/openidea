/**
 * Every author of a repository's history (`git log --all`) for the Log's User filter. On a large
 * history listing them takes seconds, so the filter opens with what is already known and the list
 * is fetched in the background, at most once per {@link REFRESH_MS} for each repository.
 */
import { call, commands } from "@/platform/ipc";

const REFRESH_MS = 5 * 60_000;

const known = new Map<string, { users: readonly string[]; at: number }>();
const pending = new Map<string, Promise<readonly string[]>>();
const key = (repo: string | null) => repo ?? "";

/** The authors of `repo`: the running fetch, else a new one unless the known list is recent. */
export function fetchLogUsers(repo: string | null, now = Date.now()): Promise<readonly string[]> {
  const k = key(repo);
  const running = pending.get(k);
  if (running) return running;
  const cached = known.get(k);
  if (cached && now - cached.at < REFRESH_MS) return Promise.resolve(cached.users);
  const fetch: Promise<readonly string[]> = call(commands.vcsLogUsers(repo))
    .then((users) => {
      // A list asked for before a mailmap edit names the old authors: its callers get the next one.
      if (pending.get(k) !== fetch) return fetchLogUsers(repo);
      known.set(k, { users, at: Date.now() });
      return users as readonly string[];
    })
    .catch(() => known.get(k)?.users ?? [])
    .finally(() => {
      if (pending.get(k) === fetch) pending.delete(k);
    });
  pending.set(k, fetch);
  return fetch;
}

/** After a mailmap edit: the next list is fetched, not the one known or on its way. */
export function forgetLogUsers(repo: string | null) {
  known.delete(key(repo));
  pending.delete(key(repo));
}

/** The authors of `repo` fetched so far, without waiting. */
export function knownLogUsers(repo: string | null): readonly string[] {
  return known.get(key(repo))?.users ?? [];
}

/** Test hook: forgets every fetched list. */
export function resetLogUsers() {
  known.clear();
  pending.clear();
}
