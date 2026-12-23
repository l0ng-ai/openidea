/** The contexts of GitHub Actions expressions: their fixed properties and where each can be used. */

const names = (text: string) => text.split(" ");

/** The properties GitHub defines itself, by the path of the object that has them. */
export const PROPERTIES = new Map<string, readonly string[]>([
  [
    "github",
    names(
      "action action_path action_ref action_repository action_status actor actor_id api_url base_ref env event event_name event_path graphql_url head_ref job path ref ref_name ref_protected ref_type repository repository_id repository_owner repository_owner_id repositoryUrl retention_days run_attempt run_id run_number secret_source server_url sha token triggering_actor workflow workflow_ref workflow_sha workspace",
    ),
  ],
  [
    "job",
    names("check_run_id container services status workflow_file_path workflow_ref workflow_repository workflow_sha"),
  ],
  ["job.container", names("id network")],
  ["runner", names("arch debug environment name os temp tool_cache")],
  ["strategy", names("fail-fast job-index job-total max-parallel")],
]);

const RUN = "github inputs vars";
const JOB = `${RUN} needs strategy matrix`;
const RUNNER = `${JOB} job runner env`;
const COMPOSITE = "github inputs strategy matrix steps job runner env";

/**
 * The contexts of the values under a key path, the first match first. From "Context availability" in
 * GitHub's documentation, and for actions from the runner's `action_yaml.json`.
 */
const available = (rows: ReadonlyArray<[path: RegExp, contexts: string]>) =>
  rows.map(([path, contexts]) => ({ path, contexts: names(contexts) }));

const WORKFLOW = available([
  [/^(?:run-name|concurrency)(?:\/|$)/, RUN],
  [/^env\//, `${RUN} secrets`],
  [/^on\/workflow_call\/inputs\/[^/]+\/default$/, RUN],
  [/^on\/workflow_call\/outputs\/[^/]+\/value$/, `${RUN} jobs`],
  [/^jobs\/[^/]+\/(?:if$|strategy\/)/, `${RUN} needs`],
  [/^jobs\/[^/]+\/(?:env|secrets)\//, `${JOB} secrets`],
  [/^jobs\/[^/]+\/defaults\/run\//, `${JOB} env`],
  [/^jobs\/[^/]+\/(?:container|services\/[^/]+)\/credentials\//, `${JOB} env secrets`],
  [/^jobs\/[^/]+\/(?:container|services\/[^/]+)\/env\//, `${RUNNER} secrets`],
  [/^jobs\/[^/]+\/environment\/url$/, `${RUNNER} steps`],
  [/^jobs\/[^/]+\/outputs\//, `${RUNNER} secrets steps`],
  [/^jobs\/[^/]+\/steps\/\d+\/if$/, `${RUNNER} steps`],
  [
    /^jobs\/[^/]+\/steps\/\d+\/(?:continue-on-error|env|name|run|timeout-minutes|with|working-directory)(?:\/|$)/,
    `${RUNNER} secrets steps`,
  ],
  [
    /^jobs\/[^/]+\/(?:concurrency|container|continue-on-error|environment|name|runs-on|services|timeout-minutes|with)(?:\/|$)/,
    JOB,
  ],
]);

const ACTION = available([
  [/^inputs\/[^/]+\/default$/, "github strategy matrix job runner"],
  [/^outputs\/[^/]+\/value$/, COMPOSITE],
  [/^runs\/steps\/\d+\/(?!id$|uses$)/, COMPOSITE],
  [/^runs\/(?:args|env)\//, "inputs"],
]);

/** The contexts an expression in the value at `path` can use. */
export function contextsAt(path: readonly string[], action: boolean): readonly string[] {
  const key = path.join("/");
  return (action ? ACTION : WORKFLOW).find((row) => row.path.test(key))?.contexts ?? [];
}
