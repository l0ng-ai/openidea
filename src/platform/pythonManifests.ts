/** CodeMirror mode name used for pip requirements files. */
export const REQUIREMENTS_UI_MODE = "Requirements";

/**
 * Whether the file at `path` lists pip requirements: `requirements.txt`, `requirements-dev.txt`,
 * `dev-requirements.txt`, or a `.txt` in a `requirements` folder (`requirements/base.txt`) that
 * isn't a constraints file. The folder of the project or workspace member that has it, `root`, doesn't count as one.
 * The backend checks the same files, those in a folder only when they don't hold prose.
 */
export function isRequirementsFile(path: string, root = ""): boolean {
  const rel = root && path.startsWith(`${root}/`) ? path.slice(root.length) : path;
  return /(?:^|\/)(?:(?:[^/]*[-_.])?requirements[^/]*|requirements\/(?![^/]*constraints)[^/]+)\.txt$/.test(rel);
}
