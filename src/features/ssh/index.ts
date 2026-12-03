/**
 * SSH: credential prompts of `ssh` / `git` child processes (askpass) and
 * Tools › Start SSH Session. The configurations live in Settings › Tools ›
 * SSH Configurations.
 */
import { executeAction, registerActions } from "@/platform/actions";
import { useAskpass } from "./askpass";
import { activateAskpassPrompts } from "./askpassPrompts";
import { startPasswordMigrationNotice } from "./passwordMigration";
import {
  browseSshHost,
  chooseSshHostToBrowse,
  chooseSshSession,
  sessionArg,
  SSH_SETTINGS_PAGE,
  startSshSession,
  type SshSessionRequest,
} from "./session";

export function activate(): () => void {
  const disposers = [
    startPasswordMigrationNotice(),
    activateAskpassPrompts(),
    registerActions([
      {
        id: "ssh.startSession",
        title: "Start SSH Session…",
        // `arg`: a configuration id or `{ id, cwd }` (Remote Host › Start SSH Session in Directory).
        description: "Opens a terminal tab connected to an SSH configuration (`arg`: its id; otherwise a chooser).",
        category: "Tools",
        icon: "terminal",
        when: "projectOpen",
        keywords: ["ssh", "remote", "terminal", "shell", "connect"],
        run: ({ arg }) => {
          if (
            arg &&
            typeof arg === "object" &&
            typeof (arg as SshSessionRequest).id === "string" &&
            (arg as SshSessionRequest).id &&
            ("command" in arg || "title" in arg)
          ) {
            return startSshSession(arg as SshSessionRequest);
          }
          const { id, cwd } = sessionArg(arg);
          return id ? startSshSession(id, cwd) : chooseSshSession();
        },
      },
      {
        id: "ssh.browseHost",
        title: "Browse SSH Host…",
        description:
          "Opens the Remote Host file browser for an SSH configuration (`arg`: its id; otherwise a chooser).",
        category: "Tools",
        icon: "folder",
        keywords: ["ssh", "remote", "sftp", "files", "browser", "host", "finder"],
        run: ({ arg }) => {
          const { id } = sessionArg(arg);
          if (id) browseSshHost(id);
          else chooseSshHostToBrowse();
        },
      },
      {
        id: "ssh.configurations",
        title: "SSH Configurations…",
        category: "Tools",
        icon: "settings",
        keywords: ["ssh", "remote", "host"],
        run: () => void executeAction("file.settings", SSH_SETTINGS_PAGE),
      },
    ]),
  ];
  return () => {
    disposers.reverse().forEach((d) => d());
    useAskpass.setState({ queue: [] });
  };
}
