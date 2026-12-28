/** The credentials that "Run with elevated privileges" needs on a remote host. */
import { tx } from "@/platform/i18n";
import { hostOs, isRemoteWindow } from "@/platform/remote";
import { promptInput } from "./inputDialogs";

export type RemoteElevation = { username: string | null; password: string };

/** Whether an elevated launch runs outside a local elevation dialog (Remote Dev Unix sudo or Windows admin credentials). */
export const needsRemoteElevation = () => isRemoteWindow();

/** Asks for credentials for one launch; null when cancelled. They are not kept. */
export async function promptRemoteElevation(): Promise<RemoteElevation | null> {
  const title = tx("Run with elevated privileges");
  const windows = hostOs() === "windows";
  let username: string | null = null;
  if (windows) {
    username = await promptInput({
      title,
      label: tx("Enter the Windows administrator user name on the remote host:"),
      hint: tx("Used once for this launch and not saved."),
      validate: (value) => (value.trim().length > 0 ? null : tx("User name is required")),
    });
    if (username === null) return null;
  }
  const password = await promptInput({
    title,
    label: windows
      ? tx("Enter the Windows administrator password on the remote host:")
      : tx("Enter the password for sudo on the remote host:"),
    hint: tx("Used once for this launch and not saved."),
    secret: true,
    keepWhitespace: true,
    validate: (value) => (value.length > 0 ? null : tx("Password is required")),
  });
  if (password === null) return null;
  return { username, password };
}
