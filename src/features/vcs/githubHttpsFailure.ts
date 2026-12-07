import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";

/** GitHub deliberately uses "Repository not found" for inaccessible private repositories.
 * Require Git's actual failing HTTPS URL: the same error from another host or SSH is unrelated
 * to gh's HTTPS credential helper. Never infer a credential mismatch from the error alone.
 */
function isGithubHttpsFailure(message: string): boolean {
  return /^fatal: (?:repository 'https:\/\/github\.com\/[^'\r\n]+' not found|Authentication failed for 'https:\/\/github\.com\/[^'\r\n]+')\.?(?:\r?$)/im.test(
    message,
  );
}

/** Diagnose only explicit failed remote operations. The existing project account settings
 * handle selection; do not switch gh's global account, edit remotes, or retry a Git write.
 */
export async function githubHttpsFailureHelp(messages: readonly string[]) {
  if (!messages.some(isGithubHttpsFailure)) return null;
  const project = useProject.getState().project;
  const status = await call(commands.ghProjectAccountStatus()).catch(() => null);
  if (!status?.ghInstalled || status.accounts.length < 2 || useProject.getState().project !== project) return null;
  return {
    message: status.effectiveAccount
      ? tx`GitHub CLI has multiple signed-in accounts. If Git uses gh for HTTPS credentials, ${status.effectiveAccount} may not have access. Check the remote URL or choose an account with access in GitHub settings, then retry.`
      : tx(
          "GitHub CLI has multiple signed-in accounts. If Git uses gh for HTTPS credentials, check the remote URL or choose an account with access in GitHub settings, then retry.",
        ),
    action: {
      label: "GitHub Settings",
      run: () => {
        if (useProject.getState().project === project) void executeAction("file.settings", "vcs.github");
      },
    },
  };
}
