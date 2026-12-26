/** When the configuration chooser last closed. */

let closedAt = 0;
/** The chooser closed within the last moment (a click on its own anchor shouldn't reopen it). */
export function chooserJustClosed(): boolean {
  return Date.now() - closedAt < 250;
}

export function chooserClosed(): void {
  closedAt = Date.now();
}
