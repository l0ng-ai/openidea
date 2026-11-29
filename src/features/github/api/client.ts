/**
 * GitHub API access through gh (`commands.ghApi`, which runs `gh api` in the connected local
 * repository with gh's authentication), like IntelliJ's `GithubApiRequestExecutor`:
 *
 *   const data = await graphql<{ repository: … }>(findRepository, { repoOwner, repoName });
 *   const page = await rest<GHLabelDto[]>("GET", `${repoPath()}/labels?per_page=100`);
 *
 * Documents are sent with the fragments they spread (`withFragments`). Requests address
 * the connected repository explicitly (`repoPath()`, `repoVariables()`), not gh's
 * `{owner}/{repo}` placeholders, since a project can have several GitHub remotes.
 */
import { call, commands } from "@/platform/ipc";
import { withFragments } from "./document";
import type { GHRepositoryCoordinates } from "./types";

export type GHApiMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/** A GraphQL response with `errors` (IntelliJ's `GithubConfusingException`). */
export class GHGraphQLError extends Error {
  constructor(
    message: string,
    readonly errors: ReadonlyArray<{ message: string; type?: string; path?: unknown[] }>,
  ) {
    super(message);
    this.name = "GHGraphQLError";
  }
}

export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** `data` of a GraphQL response body; throws on `errors` (gh usually fails the call first). */
export function graphqlData<T>(text: string): T {
  const json = JSON.parse(text) as { data?: T; errors?: Array<{ message: string; type?: string; path?: unknown[] }> };
  if (json.errors?.length) throw new GHGraphQLError(json.errors.map((e) => e.message).join("\n"), json.errors);
  if (json.data === undefined) throw new GHGraphQLError("GitHub returned no data", []);
  return json.data;
}

/**
 * Runs a document from `queries.ts` with `variables` (undefined values are dropped), in `root`
 * on `apiHost` (default: the connected repository's).
 */
export async function graphql<T>(
  doc: string,
  variables: Record<string, unknown> = {},
  root: string | null = current?.root ?? null,
  apiHost: string | null = host,
): Promise<T> {
  const body = JSON.stringify({ query: withFragments(doc), variables: definedOnly(variables) });
  const text = await call(
    commands.ghApi(root, { method: "POST", endpoint: "graphql", body, paginate: false, host: apiHost }),
  );
  return graphqlData<T>(text);
}

function definedOnly(v: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined));
}

/**
 * A REST call (`endpoint` relative to the API root, e.g. `repos/o/r/pulls/1/files`).
 * `paginate` follows every `Link` page and concatenates array pages. Empty bodies
 * (`204 No Content`) come back as `null`.
 */
export async function rest<T>(
  method: GHApiMethod,
  endpoint: string,
  body?: unknown,
  opts: { paginate?: boolean; host?: string | null; root?: string | null } = {},
): Promise<T> {
  return parseRest<T>(await restText(method, endpoint, body, opts), opts.paginate ?? false);
}

/** {@link rest}'s response body as it came, for plain-text endpoints (Actions job logs). */
export function restText(
  method: GHApiMethod,
  endpoint: string,
  body?: unknown,
  opts: { paginate?: boolean; host?: string | null; root?: string | null } = {},
): Promise<string> {
  return call(
    commands.ghApi(opts.root === undefined ? (current?.root ?? null) : opts.root, {
      method,
      endpoint,
      body: body === undefined ? null : JSON.stringify(body),
      paginate: opts.paginate ?? false,
      host: opts.host === undefined ? host : apiHost(opts.host),
    }),
  );
}

/** Parses a REST body; `--slurp` pages (an array of pages) are flattened when they are arrays. */
export function parseRest<T>(text: string, paginated: boolean): T {
  if (!text.trim()) return null as T;
  const json = JSON.parse(text) as unknown;
  if (paginated && Array.isArray(json) && json.every(Array.isArray)) return (json as unknown[][]).flat() as T;
  return json as T;
}

// ---------------------------------------------------------------------------
// The connected repository

let host: string | null = null;

/** `gh api --hostname` for `value`: null for github.com, gh's default. */
export const apiHost = (value: string | null | undefined): string | null =>
  value && value.toLowerCase() !== "github.com" ? value : null;

/** The GitHub host requests go to (`ghe.example.com`; null: gh's default, github.com). */
export function setApiHost(value: string | null | undefined) {
  host = apiHost(value);
}

let current: (GHRepositoryCoordinates & { id: string | null; root?: string | null }) | null = null;

/** Set by `data/repository.ts` when the tool window connects (null: disconnected); `root`: its local repository. */
export function setCurrentRepository(
  repo: (GHRepositoryCoordinates & { id: string | null; root?: string | null }) | null,
) {
  current = repo;
  // Disconnected: requests go to gh's default host again, not the last repository's.
  if (!repo) host = null;
}

/** The connected repository: `owner`, `name` and its GraphQL node `id` (once loaded). */
export function currentRepository(): GHRepositoryCoordinates & { id: string | null } {
  if (!current) throw new Error("Not connected to a GitHub repository");
  return current;
}

/** `repos/owner/name`, the prefix of the connected repository's REST endpoints. */
export function repoPath(repo: GHRepositoryCoordinates = currentRepository()): string {
  return `repos/${repo.owner}/${repo.name}`;
}

/** The `$repoOwner` / `$repoName` variables of the repository documents. */
export function repoVariables(repo: GHRepositoryCoordinates = currentRepository()) {
  return { repoOwner: repo.owner, repoName: repo.name };
}
