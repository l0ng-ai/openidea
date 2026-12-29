import type { RunConfig } from "@/bindings";
import { validateLanguages } from "./languageSettings";
import { useProject } from "./project";
import { workflowSettings } from "./workflowSettings";

const PYTHON_KINDS = new Set([
  "python",
  "pytest",
  "unittest",
  "doctest",
  "django-test",
  "django",
  "flask",
  "fastapi",
  "celery",
  "sphinx",
]);

/** Mirrors ide-sdk's interpreter target selection for guards before IPC launch. */
export function withRunTarget(config: RunConfig): RunConfig {
  if (config.target !== undefined && config.target !== null) return config;
  const languages = validateLanguages(useProject.getState().settings?.languages);
  const name = config.command
    .split(/[\\/]/)
    .at(-1)
    ?.replace(/\.(exe|cmd|bat)$/i, "");
  let selected = "";
  if (
    ["php", "composer", "phpunit", "pest"].includes(name ?? "") ||
    ["php", "composer", "phpunit"].includes(config.kind)
  ) {
    selected = languages.php.runTarget;
  } else if (
    ["node", "npm", "npx", "pnpm", "yarn", "bun"].includes(name ?? "") ||
    ["node", "npm", "vitest", "jest", "mocha"].includes(config.kind)
  ) {
    selected = languages.node.runTarget;
  } else if (PYTHON_KINDS.has(config.kind) || /^python(?:3(?:\.\d+)?)?$/.test(name ?? "")) {
    const interpreter = languages.python.interpreter.trim();
    const id = interpreter.startsWith("target:") && interpreter.slice("target:".length).trim();
    if (id) return { ...config, target: id };
  }
  if (selected === "local") return { ...config, target: "" };
  const target = selected || workflowSettings().run.defaultTarget;
  return target ? { ...config, target } : config;
}
