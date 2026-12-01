/**
 * OSC 52 (`ESC ] 52 ; <selections> ; <base64> BEL`): a program that can't reach the local
 * clipboard (tmux with `set-clipboard on`, Neovim over SSH, TUI multiplexers) asks the terminal
 * to set it. Only writes are honoured: a read request (`?`) is never answered, as reading the
 * clipboard back would hand its contents to whatever runs in the terminal.
 */

/** Decoded text larger than this is dropped. */
export const OSC52_MAX_BYTES = 1 << 20;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * The text an OSC 52 payload (`<selections>;<base64>`) puts on the clipboard, or null for a read
 * request, cut buffers only, an oversized or invalid payload.
 */
export function osc52Text(data: string): string | null {
  const semi = data.indexOf(";");
  if (semi < 0) return null;
  const selections = data.slice(0, semi);
  const payload = data.slice(semi + 1).replace(/\s+/g, "");
  if (payload === "?" || !payload) return null;
  // Empty means the default (`s0`); clipboard, primary and selection all map to the one clipboard.
  if (selections && !/[cps]/.test(selections)) return null;
  if (payload.length % 4 === 1 || !BASE64.test(payload)) return null;
  if (Math.floor((payload.length * 3) / 4) > OSC52_MAX_BYTES + 2) return null;
  let binary: string;
  try {
    binary = atob(payload);
  } catch {
    return null;
  }
  if (binary.length > OSC52_MAX_BYTES) return null;
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
