/** The sudo password that "Run with elevated privileges" needs on a remote Unix host. */
import { tx } from "@/platform/i18n";
import { hostOs, isRemoteWindow } from "@/platform/remote";
import { promptInput } from "./inputDialogs";

/** Whether an elevated launch runs through `sudo` on the remote host, which has no dialog of its own. */
export const needsSudoPassword = () => isRemoteWindow() && hostOs() !== "windows";

/** Asks for the password for one launch; null when cancelled. It is not kept. */
export function promptSudoPassword(): Promise<string | null> {
  return promptInput({
    title: tx("Run with elevated privileges"),
    label: tx("Enter the password for sudo on the remote host:"),
    hint: tx("Used once for this launch and not saved."),
    secret: true,
    keepWhitespace: true,
    validate: (value) => (value.length > 0 ? null : tx("Password is required")),
  });
}
