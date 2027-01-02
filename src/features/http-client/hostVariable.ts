/**
 * Generated requests reuse a host variable of the HTTP Client environment, when a run of
 * `generated-requests.http` would resolve it: in the selected environment, or `$shared` with none.
 * Otherwise they keep the literal address. Environment files are only read, never written, and no
 * value is copied into the request.
 */
import { call, commands } from "@/platform/ipc";
import { generatedRequestsPath } from "./generatedRequests";
import { effectiveEnvironmentSource, useHttpClient } from "./store";

const HOST_VARIABLES = ["host", "baseUrl"];

interface HostVariable {
  name: string;
  /** Its value in every environment that can run the request. Only the shape is used. */
  values: string[];
}

async function findHostVariable(): Promise<HostVariable | null> {
  const path = await generatedRequestsPath();
  const envDir = effectiveEnvironmentSource(path);
  const environments = await call(commands.httpEnvironments(path, envDir));
  const chosen = useHttpClient.getState().envByFile[path];
  const selected = chosen && environments.includes(chosen) ? chosen : null;
  const own = await call(commands.fsReadText(path)).catch(() => "");

  const valueOf = async (name: string, env: string | null, depth = 0): Promise<string | null> => {
    const [definition] = await call(commands.httpVariableDefinitions(path, name, env ?? "$shared", envDir));
    if (!definition) return null;
    const text = await call(commands.fsReadText(definition.path));
    const json = JSON.parse(text.replace(/^\uFEFF/, ""));
    // Without an environment, the file's own `@name = …` overrides `$shared`.
    const fileValue = env
      ? undefined
      : [...own.matchAll(/^\s*@([^\s=]+)\s*=(.*)$/gm)].findLast((m) => m[1] === name)?.[2];
    let value: unknown = fileValue?.trim() ?? json[env ?? "$shared"]?.[name] ?? json.$shared?.[name];
    if (typeof value !== "string") return null;
    // `"host": "{{server}}"`: the scheme may come from the referenced variable.
    const reference = /^\{\{\s*([^{}\s]+)\s*\}\}/.exec(value);
    if (reference && depth < 3)
      value = ((await valueOf(reference[1]!, env, depth + 1)) ?? "") + value.slice(reference[0].length);
    return value as string;
  };

  for (const name of HOST_VARIABLES) {
    // oxlint-disable-next-line no-await-in-loop -- the first name that resolves wins
    if (!(await valueOf(name, selected))) continue;
    // oxlint-disable-next-line no-await-in-loop -- returns right after
    const values = await Promise.all([null, ...environments].map((env) => valueOf(name, env)));
    return { name, values: values.filter((v): v is string => !!v) };
  }
  return null;
}

/** Whether all of `values` pass `test`, or none; `null` when they differ. */
function uniform(values: string[], test: (value: string) => boolean): boolean | null {
  const passed = values.filter(test).length;
  return passed === 0 ? false : passed === values.length ? true : null;
}

/**
 * `block` (one request rendered for `host`, `scheme://authority[context path]`) with the variable in its
 * place, or unchanged when no single text suits every environment's value.
 */
function withVariable(block: string, host: string, { name, values }: HostVariable): string {
  const [, scheme, context] = /^(\w+:\/\/)[^/]*(.*)$/.exec(host) ?? [];
  if (scheme === undefined || context === undefined) return block;
  const schemed = uniform(values, (v) => /^[a-z][\w+.-]*:\/\//i.test(v));
  const slash = uniform(values, (v) => v.endsWith("/"));
  // The context path stays, unless the values already end with it.
  const contained = uniform(values, (v) =>
    v
      .replace(/\/+$/, "")
      .replace(/^\w+:\/\//, "")
      .endsWith(context),
  );
  // The client adds `http://` to a bare address, so mixed values work only for an http server.
  if (slash === null || contained === null || (schemed === null && scheme !== "http://")) return block;
  const rest = contained ? "" : context;
  const prefix = `${schemed === false ? scheme : ""}{{${name}}}${slash ? rest.slice(1) : rest}`;
  // A value ending in `/` takes the place of the next one.
  const written = slash && !rest ? `${host}/` : host;
  return block.replace(` ${written}`, () => ` ${prefix}`);
}

/** The request `blocks` rendered for `host`, on the environment's host variable when there is one. */
export async function applyHostVariable(blocks: string[], host: string): Promise<string[]> {
  // No project, or unreadable environment files: the literal address still works.
  const variable = await findHostVariable().catch(() => null);
  return variable ? blocks.map((block) => withVariable(block, host, variable)) : blocks;
}
