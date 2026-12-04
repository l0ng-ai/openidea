import { useEffect, useMemo, useRef, useState } from "react";
import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { registerExternalIcons } from "@/ui";
import {
  PLUGIN_DEBUG_PARAM,
  PLUGIN_JAVA_DEBUG_PARAM,
  PLUGIN_LOG_FILES_PARAM,
  isLoopbackHost,
  registerRunConfigType,
  type RunConfigFormProps,
  type RunConfigTypeContribution,
} from "@/workbench/contributions";
import { pluginsBackend } from "../backend";
import { WebView, type FrameRunConfig } from "./WebView";
import styles from "./runConfigForm.module.css";

const DEFAULT_EMBEDDED_HEIGHT = 360;
const MIN_EMBEDDED_HEIGHT = 120;
const MAX_EMBEDDED_HEIGHT = 2400;

export interface RunConfigTypeDecl {
  id: string;
  label: string;
  description?: string | null;
  group?: string | null;
  icon?: string | null;
  iconDark?: string | null;
  web: string;
  layout?: "embedded" | "full" | null;
  height?: number | null;
  command?: string | null;
  args?: string[];
  debugAdapter?: string | null;
  terminal?: boolean | null;
  ownsWorkingDirectory?: boolean;
  ownsEnvironment?: boolean;
  ownsBeforeLaunch?: boolean;
  prepareCommand?: string | null;
  matchConfigPrefix?: string | null;
  defaults?: Record<string, string>;
}

export interface RunConfigFormSnapshot {
  id: string;
  name: string;
  kind: string;
  typeId: string;
  command: string;
  args: string[];
  cwd: string | null;
  env: Record<string, string>;
  params: Record<string, string>;
  debugAdapter: string | null;
  isTest: boolean;
  allowParallel: boolean;
  emulateTerminal: boolean;
  stopCommand: string | null;
  detected: boolean;
  template: boolean;
  projectRoot: string | null;
  mode?: "run" | "debug";
}

export function pluginRunConfigKind(pluginId: string, typeId: string): string {
  return `plugin:${pluginId}:${typeId}`;
}

export function runConfigSnapshot(
  config: RunConfig,
  typeId: string,
  template: boolean,
  projectRoot: string | null,
  mode?: "run" | "debug",
): RunConfigFormSnapshot {
  return {
    id: config.id,
    name: config.name,
    kind: config.kind,
    typeId,
    command: config.command,
    args: [...config.args],
    cwd: config.cwd ?? null,
    env: { ...config.env },
    params: { ...(config.params ?? {}) },
    debugAdapter: config.debugAdapter ?? null,
    isTest: config.isTest,
    allowParallel: !!config.allowParallel,
    emulateTerminal: !!config.emulateTerminal,
    stopCommand: config.stopCommand ?? null,
    detected: config.detected,
    template,
    projectRoot,
    ...(mode ? { mode } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function requireText(value: unknown, field: string, maxLen: number, rejectNewlines = false): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  if (value.length > maxLen) throw new Error(`${field} is too long`);
  if (value.includes("\0") || (rejectNewlines && /[\r\n]/.test(value))) {
    throw new Error(`${field} contains invalid control characters`);
  }
  return value;
}

export function applyRunConfigPatch(config: RunConfig, rawPatch: unknown, template: boolean): RunConfig {
  if (!isPlainObject(rawPatch)) throw new Error("patch must be an object");
  const next: RunConfig = {
    ...config,
    args: [...config.args],
    env: { ...config.env },
    params: { ...(config.params ?? {}) },
  };

  if (!template && "name" in rawPatch) {
    next.name = requireText(rawPatch.name, "name", 256);
  }
  if ("command" in rawPatch) {
    next.command = requireText(rawPatch.command, "command", 4096, true);
  }
  if ("args" in rawPatch) {
    if (!Array.isArray(rawPatch.args) || rawPatch.args.length > 256) {
      throw new Error("args must be an array of at most 256 strings");
    }
    next.args = rawPatch.args.map((item, i) => requireText(item, `args[${i}]`, 32768));
  }
  if ("cwd" in rawPatch) {
    if (rawPatch.cwd === null) next.cwd = null;
    else {
      const cwd = requireText(rawPatch.cwd, "cwd", 4096);
      next.cwd = cwd.trim() ? cwd : null;
    }
  }
  if ("env" in rawPatch) {
    if (!isPlainObject(rawPatch.env)) throw new Error("env must be an object");
    const entries = Object.entries(rawPatch.env);
    if (entries.length > 64) throw new Error("env may contain at most 64 variables");
    const env: Record<string, string> = {};
    for (const [k, v] of entries) {
      if (!k || k.length > 256 || /[=\s\0]/.test(k)) throw new Error(`invalid env variable name: ${k}`);
      env[k] = requireText(v, `env.${k}`, 32768);
    }
    next.env = env;
  }
  if ("params" in rawPatch) {
    if (!isPlainObject(rawPatch.params)) throw new Error("params must be an object");
    const params: Record<string, string> = { ...(next.params ?? {}) };
    for (const [k, v] of Object.entries(rawPatch.params)) {
      if (!k || k.length > 256 || k.includes("\0")) throw new Error(`invalid param key: ${k}`);
      if (v === null || v === undefined) delete params[k];
      else params[k] = requireText(v, `params.${k}`, 65536);
    }
    if (Object.keys(params).length > 256) throw new Error("params may contain at most 256 keys");
    next.params = params;
  }
  if ("debugAdapter" in rawPatch) {
    if (rawPatch.debugAdapter === null) next.debugAdapter = null;
    else {
      const adapter = requireText(rawPatch.debugAdapter, "debugAdapter", 128);
      if (/\s/.test(adapter)) throw new Error("debugAdapter cannot contain whitespace");
      next.debugAdapter = adapter || null;
    }
  }
  if ("isTest" in rawPatch) {
    if (typeof rawPatch.isTest !== "boolean") throw new Error("isTest must be a boolean");
    next.isTest = rawPatch.isTest;
  }
  if ("allowParallel" in rawPatch) {
    if (typeof rawPatch.allowParallel !== "boolean") throw new Error("allowParallel must be a boolean");
    next.allowParallel = rawPatch.allowParallel;
  }
  if ("emulateTerminal" in rawPatch) {
    if (typeof rawPatch.emulateTerminal !== "boolean") throw new Error("emulateTerminal must be a boolean");
    next.emulateTerminal = rawPatch.emulateTerminal;
  }
  if ("stopCommand" in rawPatch) {
    if (rawPatch.stopCommand === null) next.stopCommand = null;
    else {
      const stop = requireText(rawPatch.stopCommand, "stopCommand", 4096);
      next.stopCommand = stop.trim() ? stop : null;
    }
  }
  if ("javaDebug" in rawPatch) {
    const params: Record<string, string> = { ...(next.params ?? {}) };
    if (rawPatch.javaDebug === null || rawPatch.javaDebug === undefined) {
      delete params[PLUGIN_JAVA_DEBUG_PARAM];
    } else {
      if (!isPlainObject(rawPatch.javaDebug)) throw new Error("javaDebug must be an object");
      const hostRaw =
        rawPatch.javaDebug.host === undefined
          ? "127.0.0.1"
          : requireText(rawPatch.javaDebug.host, "javaDebug.host", 128, true);
      if (!isLoopbackHost(hostRaw)) {
        throw new Error("javaDebug.host must be a loopback address (127.0.0.1, localhost, or ::1)");
      }
      const javaDebug: { host: string; port?: number; timeoutMs?: number } = { host: hostRaw.trim() };
      if (rawPatch.javaDebug.port !== undefined) {
        const port = rawPatch.javaDebug.port;
        if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error("javaDebug.port must be an integer between 1 and 65535");
        }
        javaDebug.port = port;
      }
      if (rawPatch.javaDebug.timeoutMs !== undefined) {
        const timeoutMs = rawPatch.javaDebug.timeoutMs;
        if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) {
          throw new Error("javaDebug.timeoutMs must be an integer between 1000 and 60000");
        }
        javaDebug.timeoutMs = timeoutMs;
      }
      params[PLUGIN_JAVA_DEBUG_PARAM] = JSON.stringify(javaDebug);
    }
    next.params = params;
  }
  if ("logFiles" in rawPatch) {
    const params: Record<string, string> = { ...(next.params ?? {}) };
    if (rawPatch.logFiles === null || rawPatch.logFiles === undefined) {
      delete params[PLUGIN_LOG_FILES_PARAM];
    } else {
      if (!Array.isArray(rawPatch.logFiles) || rawPatch.logFiles.length > 8) {
        throw new Error("logFiles must be an array of at most 8 entries");
      }
      const normalized = rawPatch.logFiles.map((entry, idx) => {
        if (!isPlainObject(entry)) throw new Error(`logFiles[${idx}] must be an object`);
        const title = requireText(entry.title, `logFiles[${idx}].title`, 128, true).trim();
        if (!title) throw new Error(`logFiles[${idx}].title must not be empty`);
        const path = requireText(entry.path, `logFiles[${idx}].path`, 4096, true).trim();
        if (!path) throw new Error(`logFiles[${idx}].path must not be empty`);
        const id =
          entry.id !== undefined
            ? requireText(entry.id, `logFiles[${idx}].id`, 128, true).trim() || `log-${idx}`
            : `log-${idx}`;
        return { id, title, path };
      });
      if (normalized.length) params[PLUGIN_LOG_FILES_PARAM] = JSON.stringify(normalized);
      else delete params[PLUGIN_LOG_FILES_PARAM];
    }
    next.params = params;
  }

  return next;
}

export function sanitizeRunConfigErrors(raw: unknown): Record<string, string> {
  if (raw === null || raw === undefined) return {};
  if (!isPlainObject(raw)) throw new Error("errors must be an object");
  const entries = Object.entries(raw);
  if (entries.length > 32) throw new Error("errors may contain at most 32 entries");
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!k || k.length > 128 || k.includes("\0")) throw new Error(`invalid error key: ${k}`);
    const message = requireText(v, `errors.${k}`, 512);
    if (message.trim()) out[k] = message;
  }
  return out;
}

function PluginRunConfigForm({
  pluginId,
  decl,
  config,
  template = false,
  onChange,
  onFormErrors,
}: RunConfigFormProps & { pluginId: string; decl: RunConfigTypeDecl }) {
  const projectRoot = useProject((s) => s.project?.root ?? null);
  const isFull = decl.layout === "full";
  const [height, setHeight] = useState(() => decl.height ?? DEFAULT_EMBEDDED_HEIGHT);

  const configRef = useRef(config);
  const templateRef = useRef(template);
  const projectRootRef = useRef(projectRoot);
  const onChangeRef = useRef(onChange);
  const onFormErrorsRef = useRef(onFormErrors);
  const listenersRef = useRef<Set<(state: unknown) => void>>(new Set());
  const lastEmittedRef = useRef("");

  useEffect(() => {
    configRef.current = config;
    templateRef.current = template;
    projectRootRef.current = projectRoot;
    onChangeRef.current = onChange;
    onFormErrorsRef.current = onFormErrors;
  });

  const frameRunConfig = useMemo<FrameRunConfig>(
    () => ({
      get() {
        const snap = runConfigSnapshot(configRef.current, decl.id, templateRef.current, projectRootRef.current);
        lastEmittedRef.current = JSON.stringify(snap);
        return snap;
      },
      patch(raw) {
        const next = applyRunConfigPatch(configRef.current, raw, templateRef.current);
        configRef.current = next;
        const snap = runConfigSnapshot(next, decl.id, templateRef.current, projectRootRef.current);
        lastEmittedRef.current = JSON.stringify(snap);
        onChangeRef.current(next);
        return snap;
      },
      setErrors(raw) {
        onFormErrorsRef.current?.(sanitizeRunConfigErrors(raw));
      },
      setHeight(nextHeight) {
        if (!Number.isFinite(nextHeight)) throw new Error("height must be a number");
        setHeight(Math.max(MIN_EMBEDDED_HEIGHT, Math.min(MAX_EMBEDDED_HEIGHT, Math.round(nextHeight))));
      },
      subscribe(listener) {
        listenersRef.current.add(listener);
        return () => listenersRef.current.delete(listener);
      },
    }),
    [decl.id],
  );

  useEffect(() => {
    const snap = runConfigSnapshot(config, decl.id, template, projectRoot);
    const serialized = JSON.stringify(snap);
    if (serialized === lastEmittedRef.current) return;
    lastEmittedRef.current = serialized;
    for (const listener of listenersRef.current) listener(snap);
  }, [config, decl.id, template, projectRoot]);

  return (
    <div className={isFull ? styles.full : styles.embedded} style={isFull ? undefined : { height }}>
      <WebView pluginId={pluginId} view={decl.id} label={decl.label} runConfig={frameRunConfig} />
    </div>
  );
}

/** Projects a `[[contributes.runConfigTypes]]` declaration into `useRunConfigTypes`. */
export function projectRunConfigType(pluginId: string, decl: RunConfigTypeDecl): () => void {
  const kind = pluginRunConfigKind(pluginId, decl.id);
  const initialIcon = decl.icon && !decl.icon.endsWith(".svg") ? decl.icon : "terminal";
  const matchPrefix = decl.matchConfigPrefix != null ? `plugin:${pluginId}:${decl.matchConfigPrefix}` : null;

  function Form(props: RunConfigFormProps) {
    return <PluginRunConfigForm pluginId={pluginId} decl={decl} {...props} />;
  }

  const baseContribution: RunConfigTypeContribution = {
    id: kind,
    label: decl.label,
    icon: initialIcon,
    description: decl.description ?? undefined,
    group: decl.group ?? undefined,
    defaults: decl.defaults,
    fields: [],
    customForm: Form,
    customFormLayout: decl.layout === "full" ? "full" : "embedded",
    ownsWorkingDirectory: decl.ownsWorkingDirectory || undefined,
    ownsEnvironment: decl.ownsEnvironment || undefined,
    ownsBeforeLaunch: decl.ownsBeforeLaunch || undefined,
    commandOptional: !!decl.prepareCommand,
    terminal: decl.terminal ?? undefined,
    debugAdapter: decl.debugAdapter ?? undefined,
    commandLine: () => (decl.command ? { command: decl.command, args: [...(decl.args ?? [])] } : null),
    matches: matchPrefix !== null ? (c) => c.kind === "plugin" && c.id.startsWith(matchPrefix) : undefined,
    prepareLaunch: decl.prepareCommand
      ? async (config, options) => {
          const mode = options?.mode ?? "run";
          const projectRoot = useProject.getState().project?.root ?? null;
          const snap = runConfigSnapshot(config, decl.id, false, projectRoot, mode);
          const reply = await pluginsBackend().runCommand(
            pluginId,
            decl.prepareCommand!,
            JSON.stringify(snap),
            null,
            [],
          );
          let next = config;
          if (reply?.trim()) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(reply);
            } catch {
              throw new Error(`Invalid launch configuration returned by '${decl.prepareCommand}'`);
            }
            next = applyRunConfigPatch(config, parsed, true);
          }
          if (mode === "debug") {
            next = { ...next, params: { ...(next.params ?? {}), [PLUGIN_DEBUG_PARAM]: "1" } };
          }
          return next;
        }
      : undefined,
  };

  let disposed = false;
  let unregisterType = registerRunConfigType(baseContribution);
  let unregisterIcons = () => {};

  if (decl.icon?.endsWith(".svg")) {
    const lightAsset = `runConfigIcon/${decl.id}`;
    const darkAsset = `runConfigIconDark/${decl.id}`;
    Promise.all([
      pluginsBackend().assets(pluginId, lightAsset),
      decl.iconDark ? pluginsBackend().assets(pluginId, darkAsset) : Promise.resolve([]),
    ])
      .then(([lightAssets, darkAssets]) => {
        if (disposed) return;
        const lightSvg = lightAssets.find(([id]) => id === lightAsset)?.[1];
        if (!lightSvg) return;
        const darkSvg = darkAssets.find(([id]) => id === darkAsset)?.[1];
        const name = `ext:runConfigIcon/${pluginId}/${decl.id}`;
        unregisterIcons();
        unregisterIcons = registerExternalIcons(
          darkSvg
            ? [
                [name, lightSvg],
                [`${name}_dark`, darkSvg],
              ]
            : [[name, lightSvg]],
        );
        unregisterType();
        unregisterType = registerRunConfigType({ ...baseContribution, icon: name });
      })
      .catch((e: unknown) => console.warn(`plugin ${pluginId}: runConfig icon ${decl.id}`, e));
  }

  return () => {
    disposed = true;
    unregisterType();
    unregisterIcons();
  };
}
