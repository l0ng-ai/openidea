/**
 * PyCharm's "Django server" configuration: `python manage.py runserver [host:port] [options]` with
 * the project interpreter and debugpy.
 */
import type { RunConfigTypeContribution } from "@/workbench/contributions";
import { formatArgs, parseArgs } from "./configs";
import { isWindows } from "./jvmTypes";
import { systemPython } from "./pythonTypes";
import { interpreterFields } from "./pythonWebTypes";

const args = (text: string | undefined) => parseArgs(text ?? "", isWindows());

/** Host and port of a Django `runserver` address: `host:port`, `[ipv6]:port` or `port`; null otherwise. */
function parseAddress(value: string): { host: string; port: string } | null {
  const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(value);
  if (bracketed) return { host: `[${bracketed[1]}]`, port: bracketed[2]! };
  if (/^\d+$/.test(value)) return { host: "", port: value };
  const hostPort = /^([^:]+):(\d+)$/.exec(value);
  if (hostPort) return { host: hostPort[1]!, port: hostPort[2]! };
  return null;
}

export const djangoServerType: RunConfigTypeContribution = {
  id: "django",
  label: "Django server",
  icon: "file-python",
  description: "Run a Django application with manage.py runserver",
  // A getter: the host's OS is known only once the project is open.
  get defaults() {
    return { command: systemPython(), host: "127.0.0.1", port: "8000" };
  },
  debugAdapter: "debugpy",
  fields: [
    ...interpreterFields,
    {
      key: "manage",
      label: "Manage script",
      mono: true,
      placeholder: "manage.py",
      hint: "Path to manage.py, relative to the working directory",
    },
    { key: "host", label: "Host", mono: true, placeholder: "127.0.0.1" },
    { key: "port", label: "Port", mono: true, placeholder: "8000" },
    {
      key: "options",
      label: "Additional options",
      mono: true,
      placeholder: "e.g. --noreload --settings mysite.settings",
    },
  ],
  commandLine(p) {
    const manage = p.manage?.trim() || "manage.py";
    const host = p.host?.trim() ?? "";
    const port = p.port?.trim() ?? "";
    const address = host && port ? `${host}:${port}` : host ? `${host}:8000` : port;
    return {
      command: p.command?.trim() || systemPython(),
      args: [...args(p.runnerArgs), manage, "runserver", ...(address ? [address] : []), ...args(p.options)],
    };
  },
  paramsFrom(c) {
    if (c.kind !== "django") return null;
    const at = c.args.findIndex((a, i) => /(^|[/\\])manage\.py$/.test(a) && c.args[i + 1] === "runserver");
    if (at < 0) return null;
    const rest = c.args.slice(at + 2);
    let host = "";
    let port = "";
    let options = rest;
    const first = rest[0];
    if (first !== undefined && !first.startsWith("-")) {
      const parsed = parseAddress(first);
      // Another non-flag argument is not an address Django would accept: edited as a plain command.
      if (!parsed) return null;
      host = parsed.host;
      port = parsed.port;
      options = rest.slice(1);
    }
    return {
      command: c.command,
      runnerArgs: formatArgs(c.args.slice(0, at)),
      manage: c.args[at]!,
      host,
      port,
      options: formatArgs(options),
    };
  },
};
