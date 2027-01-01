/**
 * Whether Maven accepts `value` as `-T`: a thread count (`4`) or a core multiplier with an
 * optional decimal fraction (`1C`, `2.5C`). Mirrors `MavenSettings::thread_count`, which
 * leaves any other value out of the command line.
 */
export function isMavenThreadCount(value: string): boolean {
  const threads = value.trim();
  if (threads.endsWith("C")) return /^\d+(?:\.\d+)?C$/.test(threads) && parseFloat(threads) > 0;
  const count = Number(threads);
  return /^\d+$/.test(threads) && count > 0 && count <= 2_147_483_647;
}
