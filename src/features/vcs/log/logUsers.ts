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

/** `Name <email>` split in two; a Subversion author has no email. */
function parseIdentity(identity: string): { name: string; email: string } {
  const m = /^(.*?)\s*<([^<>]*)>$/.exec(identity.trim());
  return m ? { name: m[1]!.trim(), email: m[2]!.trim() } : { name: identity.trim(), email: "" };
}

/**
 * What ties identities to one person: the email, case aside, and a full name compared without case,
 * spaces or punctuation (`Ann Lee`, `ann.lee`, `AnnLee`). A one-word name (`Ann`) ties nothing:
 * two people often share it.
 */
function identityKeys({ name, email }: { name: string; email: string }): string[] {
  const keys = email.includes("@") ? [`e:${email.toLowerCase()}`] : [];
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.length > 1 || /\p{Ll}\p{Lu}/u.test(name)) keys.push(`n:${words.join("").toLowerCase()}`);
  if (!email) keys.push(`s:${name.toLowerCase()}`);
  return keys;
}

/** One person in the User filter: shown as the identity they used last, standing for all of them. */
export interface LogUserGroup {
  label: string;
  members: string[];
}

/**
 * The User filter's people: `identities` (newest first) grouped when they share an email or a full
 * name, each shown as its newest identity, sorted by that label.
 */
export function groupLogUsers(identities: Iterable<string>): LogUserGroup[] {
  type Group = { members: string[]; keys: Set<string> };
  const groups = new Set<Group>();
  const byKey = new Map<string, Group>();
  const rank = new Map<string, number>();
  for (const raw of identities) {
    const identity = raw.trim();
    if (!identity || rank.has(identity)) continue;
    rank.set(identity, rank.size);
    const keys = identityKeys(parseIdentity(identity));
    const found = new Set(keys.map((k) => byKey.get(k)).filter((g): g is Group => !!g));
    // An identity can tie two entries together: they become one person.
    const group: Group = { members: [identity], keys: new Set(keys) };
    for (const other of found) {
      group.members.push(...other.members);
      for (const k of other.keys) group.keys.add(k);
      groups.delete(other);
    }
    groups.add(group);
    for (const k of group.keys) byKey.set(k, group);
  }
  return [...groups]
    .map(({ members }) => {
      const sorted = members.sort((a, b) => rank.get(a)! - rank.get(b)!);
      return { label: sorted[0]!, members: sorted };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * The identities a User filter value stands for: every identity of its person (by email or full
 * name), so a commit made under an older spelling or address still shows; the value itself otherwise.
 */
export function expandLogAuthors(values: readonly string[], identities: Iterable<string>): string[] {
  const groups = groupLogUsers(identities);
  const out = new Set<string>();
  for (const value of values) {
    out.add(value);
    const parsed = parseIdentity(value);
    const keys = new Set(
      identityKeys(value.includes("<") || !value.includes("@") ? parsed : { name: "", email: value }),
    );
    for (const g of groups) {
      if (g.members.some((m) => identityKeys(parseIdentity(m)).some((k) => keys.has(k)))) {
        for (const m of g.members) out.add(m);
      }
    }
  }
  return [...out];
}

/** Test hook: forgets every fetched list. */
export function resetLogUsers() {
  known.clear();
  pending.clear();
}
