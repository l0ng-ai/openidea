/**
 * Generated requests reuse a host variable of the HTTP Client environment, when a run of
 * `generated-requests.http` would resolve it: in the selected environment, or `$shared` with none.
 * Otherwise they keep the literal address. Environment files are only read, never written, and no
 * value is copied into the request.
 */
import { call, commands } from "@/platform/ipc";
import { generatedRequestsPath } from "./generatedRequests";
import { useHttpClient } from "./store";

const HOST_VARIABLES = ["host", "baseUrl"];

interface HostVariable {
  name: string;
  /** Only its shape (scheme, path, trailing slash) is used. */
  value: string;
}

async function findHostVariable(): Promise<HostVariable | null> {
  const path = await generatedRequestsPath();
  const chosen = useHttpClient.getState().envByFile[path];
  const env = chosen && (await call(commands.httpEnvironments(path))).includes(chosen) ? chosen : null;
  // Without an environment, the file's own `@name = …` overrides `$shared`.
  const own = env ? "" : await call(commands.fsReadText(path)).catch(() => "");

  const valueOf = async (name: string, depth = 0): Promise<string | null> => {
    const [definition] = await call(commands.httpVariableDefinitions(path, name, env ?? "$shared"));
    if (!definition) return null;
    const text = await call(commands.fsReadText(definition.path));
    const environments = JSON.parse(text.replace(/^\uFEFF/, ""));
    const fileValue = [...own.matchAll(/^\s*@([^\s=]+)\s*=(.*)$/gm)].findLast((m) => m[1] === name)?.[2];
    let value: unknown = fileValue?.trim() ?? environments[env ?? "$shared"]?.[name] ?? environments.$shared?.[name];
    if (typeof value !== "string") return null;
    // `"host": "{{server}}"`: the scheme may come from the referenced variable.
    const reference = /^\{\{\s*([^{}\s]+)\s*\}\}/.exec(value);
    if (reference && depth < 3)
      value = ((await valueOf(reference[1]!, depth + 1)) ?? "") + value.slice(reference[0].length);
    return value as string;
  };

  for (const name of HOST_VARIABLES) {
    // oxlint-disable-next-line no-await-in-loop -- the first name that resolves wins
    const value = await valueOf(name);
    if (value) return { name, value };
  }
  return null;
}

/** `block` (one request rendered for `host`, `scheme://authority[context path]`) with the variable in its place. */
function withVariable(block: string, host: string, { name, value }: HostVariable): string {
  const [, scheme, context] = /^(\w+:\/\/)[^/]*(.*)$/.exec(host) ?? [];
  if (scheme === undefined || context === undefined) return block;
  const slash = value.endsWith("/");
  const base = value.replace(/\/+$/, "");
  // The context path stays, unless the value already ends with it.
  const rest = base.replace(/^\w+:\/\//, "").endsWith(context) ? "" : context;
  const prefix = `${/^[a-z][\w+.-]*:\/\//i.test(value) ? "" : scheme}{{${name}}}${slash ? rest.slice(1) : rest}`;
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
