/** Commands run with Exec… in a container, kept in `localStorage` for every container. Newest first. */
const KEY = "openidea.services.execCommands";
const MAX = 20;

export function execHistory(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((c): c is string => typeof c === "string") : [];
  } catch {
    return [];
  }
}

export function rememberExec(command: string) {
  try {
    const rest = execHistory().filter((c) => c !== command);
    localStorage.setItem(KEY, JSON.stringify([command, ...rest].slice(0, MAX)));
  } catch {
    /* storage unavailable */
  }
}
