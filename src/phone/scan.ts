/**
 * Reads the desktop's pairing QR code with the phone's camera. The camera runs behind the
 * webview (`windowed`), so while it does the page goes transparent around a viewfinder
 * (`html[data-phone-scanning]`); the plugin's own full-screen view has no way out.
 */
import * as scanner from "@tauri-apps/plugin-barcode-scanner";

export class CameraDenied extends Error {}

/** The scanned text, or null when the scan was cancelled. */
export async function scanPairingCode(): Promise<string | null> {
  let state = await scanner.checkPermissions();
  if (state !== "granted" && state !== "denied") state = await scanner.requestPermissions();
  if (state !== "granted") throw new CameraDenied();
  const root = document.documentElement;
  root.toggleAttribute("data-phone-scanning", true);
  try {
    return (await scanner.scan({ windowed: true, formats: [scanner.Format.QRCode] })).content;
  } catch (e) {
    if (/cancel/i.test(String(e))) return null;
    throw e;
  } finally {
    root.toggleAttribute("data-phone-scanning", false);
  }
}

export function cancelScan(): void {
  void scanner.cancel();
}
