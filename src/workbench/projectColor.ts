/**
 * IDEA-style project identity: a colour slot (1–9, like RecentProject.ColorN)
 * derived from the project name, and the initials shown in the
 * title bar's project widget.
 */

export const PROJECT_COLOR_COUNT = 9;

/** Stable 1-based colour slot for a project name. */
export function projectColorIndex(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return (Math.abs(h) % PROJECT_COLOR_COUNT) + 1;
}

/**
 * Project badge text: the first three letters and digits of the name, the first
 * letter uppercase and the rest lowercase ("public" → "Pub", "my-project" → "Myp").
 * Deliberately not IDEA's AvatarUtils.initials ("P", "MP"): the avatars are fixed
 * 16–26 px squares where three characters fit and tell similar project names
 * apart, and the same badge appears in the title bar, welcome list and settings.
 */
export function projectInitials(name: string): string {
  const chars = [...name].filter((char) => /[\p{L}\p{N}]/u.test(char)).slice(0, 3);
  let firstLetter = true;
  return (
    chars
      .map((char) => {
        if (!/\p{L}/u.test(char)) return char;
        const cased = firstLetter ? char.toUpperCase() : char.toLowerCase();
        firstLetter = false;
        return [...cased][0] ?? char;
      })
      .join("") || "?"
  );
}

/**
 * CSS for slot `n`: `--project-color` (avatar / gradient start) and
 * `--project-color-end`. Theme tokens `--project-color-N(-end)` win when the
 * theme defines them; the fallbacks keep the hues distinct without them.
 */
const FALLBACK: Record<number, [string, string]> = {
  1: ["var(--syn-number)", "var(--danger)"],
  2: ["var(--warning)", "var(--syn-type)"],
  3: ["var(--success)", "var(--vcs-added)"],
  4: ["var(--info)", "var(--link)"],
  5: ["var(--accent)", "var(--syn-annotation)"],
  6: ["var(--danger)", "var(--syn-annotation)"],
  7: ["var(--syn-annotation)", "var(--accent)"],
  8: ["var(--success)", "var(--info)"],
  9: ["var(--vcs-added)", "var(--success)"],
};

export function projectColorVars(name: string): Record<string, string> {
  return projectColorSlotVars(projectColorIndex(name));
}

/** CSS vars for an explicit slot, e.g. a user-chosen tab colour. */
export function projectColorSlotVars(n: number): Record<string, string> {
  const [start, end] = FALLBACK[n]!;
  return {
    "--project-color": `var(--project-color-${n}, ${start})`,
    "--project-color-end": `var(--project-color-${n}-end, ${end})`,
  };
}
