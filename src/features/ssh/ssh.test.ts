import { beforeEach, describe, expect, it, vi } from "vitest";
import * as actions from "@/platform/actions";
import * as ipc from "@/platform/ipc";
import { disableRemote, enableRemote } from "@/platform/remote";
import { DEFAULT_SSH_CONFIG, type SshConfigValid } from "@/platform/remoteSettings";
import * as contributions from "@/workbench/contributions";
import * as dialogs from "@/workbench/inputDialogs";
import * as messages from "@/workbench/messages";
import {
  answerAskpass,
  askpassAnswer,
  askpassTitle,
  isKeyPassphrase,
  dropAskpass,
  enqueueAskpass,
  useAskpass,
} from "./askpass";
import { startPasswordMigrationNotice } from "./passwordMigration";
import * as workflowSettings from "@/platform/workflowSettings";
import { type ConnectDeps, startSshSession, openSshTerminal, sessionArg, sessionItems, sshRemedy } from "./session";

it("offers recovery for legacy plaintext but never removes it without confirmation", async () => {
  vi.spyOn(ipc, "isTauri").mockReturnValue(true);
  const migrate = vi.spyOn(ipc.commands, "sshLegacyPasswords").mockResolvedValue({ status: "ok", data: "locked" });
  const confirm = vi.spyOn(messages, "confirm").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const notify = vi.fn<contributions.NotificationService["notify"]>();
  vi.spyOn(contributions, "notifications").mockReturnValue({ notify });
  const dispose = startPasswordMigrationNotice();
  try {
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    const actions = notify.mock.calls[0]![0].actions!;
    actions.find((a) => a.label === "Remove plaintext copy")!.run();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(migrate.mock.calls).toEqual([["check"]]);
    actions.find((a) => a.label === "Retry migration")!.run();
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
    migrate.mockResolvedValue({ status: "ok", data: null });
    actions.find((a) => a.label === "Remove plaintext copy")!.run();
    await vi.waitFor(() => expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ level: "info" })));
    expect(migrate.mock.calls).toEqual([["check"], ["retry"], ["removePlaintext"]]);
  } finally {
    dispose();
    vi.restoreAllMocks();
  }
});

describe("askpass queue", () => {
  beforeEach(() => useAskpass.setState({ queue: [] }));

  it("queues prompts in arrival order, once each", () => {
    enqueueAskpass({ id: 1, prompt: "Password:", kind: "secret", remember: false });
    enqueueAskpass({ id: 2, prompt: "Continue connecting (yes/no)?", kind: "confirm", remember: false });
    enqueueAskpass({ id: 1, prompt: "Password:", kind: "secret", remember: false });
    expect(useAskpass.getState().queue.map((p) => p.id)).toEqual([1, 2]);
  });

  it("drops a prompt answered elsewhere", () => {
    enqueueAskpass({ id: 1, prompt: "a", kind: "text", remember: false });
    enqueueAskpass({ id: 2, prompt: "b", kind: "text", remember: false });
    dropAskpass(1);
    dropAskpass(9);
    expect(useAskpass.getState().queue.map((p) => p.id)).toEqual([2]);
  });

  it("answers the backend and shows the next prompt", () => {
    const send = vi.fn((_id: number, _answer: string | null, _remember: boolean) => Promise.resolve());
    enqueueAskpass({ id: 1, prompt: "a", kind: "secret", remember: true });
    enqueueAskpass({ id: 2, prompt: "b", kind: "secret", remember: false });
    answerAskpass({ id: 1, prompt: "a", kind: "secret", remember: true }, "hunter2", true, send);
    expect(send).toHaveBeenCalledWith(1, "hunter2", true);
    expect(useAskpass.getState().queue.map((p) => p.id)).toEqual([2]);
  });

  it("maps choices to answers", () => {
    expect(askpassAnswer("secret", { text: "pw" })).toBe("pw");
    expect(askpassAnswer("text", { text: "" })).toBe("");
    expect(askpassAnswer("confirm", { confirm: true })).toBe("yes");
    expect(askpassAnswer("confirm", { confirm: false })).toBe("no");
    expect(askpassAnswer("secret", null)).toBeNull();
    expect(askpassAnswer("confirm", null)).toBeNull();
  });
});

describe("askpass title", () => {
  it("names git HTTPS credentials without calling them SSH", () => {
    expect(askpassTitle({ kind: "secret", prompt: "Password for 'https://cnb@cnb.cool': " })).toBe("Password");
    expect(askpassTitle({ kind: "text", prompt: "Username for 'https://cnb.cool': " })).toBe("Username");
  });

  it("keeps the SSH titles for ssh prompts", () => {
    expect(askpassTitle({ kind: "secret", prompt: "dev@host's password: " })).toBe("SSH Password");
    expect(askpassTitle({ kind: "text", prompt: "Enter passphrase for key '/home/u/.ssh/id_ed25519': " })).toBe("SSH");
    // A private key's passphrase, asked again after a wrong one (#8881).
    const key = "Enter passphrase for key '/home/u/.ssh/id_ed25519':";
    expect(askpassTitle({ kind: "secret", prompt: key })).toBe("SSH Key Passphrase");
    expect(askpassTitle({ kind: "secret", prompt: "Bad passphrase, try again for /home/u/.ssh/id_ed25519:" })).toBe(
      "SSH Key Passphrase",
    );
    expect(isKeyPassphrase(key)).toBe(true);
    expect(isKeyPassphrase("dev@host's password: ")).toBe(false);
    // svn's own prompts share the dialog.
    const realm = "(<svn://host:3690> Project)";
    expect(askpassTitle({ kind: "secret", prompt: `Subversion password for 'ann' ${realm}:` })).toBe("Password");
    expect(askpassTitle({ kind: "text", prompt: `Subversion username ${realm}:` })).toBe("Username");
    // Linux svn without a keyring asks before storing a password in plain text.
    const plaintext = `ATTENTION!  Your password for authentication realm:\n\n   <svn://host:3690> Project\n\ncan only be stored to disk unencrypted!\n\nStore the password unencrypted?`;
    expect(askpassTitle({ kind: "confirm", prompt: plaintext })).toBe("Subversion");
    const certificate = "Error validating server certificate for 'https://host':\n - Unknown issuer\n\nTrust it?";
    expect(askpassTitle({ kind: "confirm", prompt: certificate })).toBe("Subversion");
  });
});

describe("Start SSH Session chooser", () => {
  const config = (patch: Partial<SshConfigValid>): SshConfigValid => ({ ...DEFAULT_SSH_CONFIG, ...patch });

  it("lists configurations, then a way to edit them", () => {
    const start = vi.fn();
    const configure = vi.fn();
    const items = sessionItems(
      [
        config({ id: "a", name: "Dev box", host: "box", user: "dev", port: 2222 }),
        config({ id: "b", host: "bastion" }),
        config({ id: "c", name: "Empty" }),
      ],
      start,
      configure,
    );
    expect(items.map((i) => [i.label, i.detail])).toEqual([
      ["Dev box", "dev@box:2222"],
      ["bastion", undefined],
      ["Empty", undefined],
      ["Edit SSH Configurations…", undefined],
    ]);
    expect(items[2]!.disabled).toBeTruthy();
    void items[0]!.run();
    expect(start).toHaveBeenCalledWith("a");
    void items[3]!.run();
    expect(configure).toHaveBeenCalled();
  });

  it("offers to add one when there are none", () => {
    const items = sessionItems([], vi.fn(), vi.fn());
    expect(items.map((i) => i.label)).toEqual(["No SSH configurations. Add one…"]);
  });
});

describe("Start SSH Session connection", () => {
  const config: SshConfigValid = { ...DEFAULT_SSH_CONFIG, id: "box", host: "box", auth: "password", saveSecret: true };
  const output = {} as Parameters<typeof openSshTerminal>[4];
  const deps = (errors: string[], patch: Partial<ConnectDeps> = {}): ConnectDeps => ({
    open: vi.fn(async () => {
      const error = errors.shift();
      if (error) throw new Error(error);
      return { id: 7, title: "box", pid: null };
    }),
    confirmTrust: vi.fn(async () => true),
    askSecret: vi.fn(async () => "pw"),
    trustHost: vi.fn(async () => {}),
    setSecret: vi.fn(async () => {}),
    ...patch,
  });

  it("reads a configuration id or an id with a remote folder from the action argument", () => {
    expect(sessionArg("box")).toEqual({ id: "box", cwd: null });
    expect(sessionArg({ id: "box", cwd: "/srv/app" })).toEqual({ id: "box", cwd: "/srv/app" });
    expect(sessionArg({ id: "box", cwd: "" })).toEqual({ id: "box", cwd: null });
    expect(sessionArg(undefined)).toEqual({ id: null, cwd: null });
    expect(sessionArg({ cwd: "/srv" })).toEqual({ id: null, cwd: "/srv" });
  });

  it("classifies what a failed connection needs", () => {
    expect(sshRemedy("Unknown SSH host key for box:22 (SHA256:x)", "password")).toBe("trustHost");
    expect(sshRemedy("SSH password required for dev@box", "password")).toBe("secret");
    expect(sshRemedy("SSH key passphrase required for /k/id", "keyPair")).toBe("secret");
    expect(sshRemedy("SSH authentication failed for dev@box", "password")).toBe("secret");
    expect(sshRemedy("SSH authentication failed for box", "openSsh")).toBeNull();
    expect(sshRemedy("connection refused", "password")).toBeNull();
  });

  it("opens with the saved credentials without asking", async () => {
    const d = deps([]);
    expect(await openSshTerminal(config, null, 80, 24, output, d)).toMatchObject({ id: 7 });
    expect(d.open).toHaveBeenCalledWith("box", null, 80, 24, output);
    expect(d.askSecret).not.toHaveBeenCalled();
  });

  it("opens in the requested remote folder on every attempt", async () => {
    const d = deps(["SSH password required for dev@box"]);
    await openSshTerminal(config, "/srv/app", 80, 24, output, d);
    expect(d.open).toHaveBeenNthCalledWith(1, "box", "/srv/app", 80, 24, output);
    expect(d.open).toHaveBeenNthCalledWith(2, "box", "/srv/app", 80, 24, output);
  });

  it("trusts a new host key and asks for a missing password, then connects", async () => {
    const d = deps(["Unknown SSH host key for box:22 (SHA256:x)", "SSH password required for dev@box"]);
    await openSshTerminal(config, null, 80, 24, output, d);
    expect(d.trustHost).toHaveBeenCalledWith("box");
    expect(d.setSecret).toHaveBeenCalledWith("box", "pw", true);
    expect(d.open).toHaveBeenCalledTimes(3);
  });

  it("stops when a prompt is declined or the error has no remedy", async () => {
    const declined = deps(["SSH password required for dev@box"], { askSecret: vi.fn(async () => null) });
    await expect(openSshTerminal(config, null, 80, 24, output, declined)).rejects.toThrow("SSH password required");
    expect(declined.setSecret).not.toHaveBeenCalled();
    const refused = deps(["connection refused"]);
    await expect(openSshTerminal(config, null, 80, 24, output, refused)).rejects.toThrow("connection refused");
    const changed = deps(["Unknown SSH host key a", "Unknown SSH host key b"]);
    await expect(openSshTerminal(config, null, 80, 24, output, changed)).rejects.toThrow("Unknown SSH host key b");
  });

  it("starts a configuration saved only on the desktop in a remote window", async () => {
    const run = vi.spyOn(actions, "executeAction").mockResolvedValue(true);
    vi.stubGlobal("__TAURI_INTERNALS__", {
      invoke: async (cmd: string) =>
        cmd === "settings_get_global" ? { ssh: { configs: [{ id: "work", name: "My host" }] } } : null,
    });
    enableRemote({
      target: { kind: "ssh", config: "box" },
      root: "/srv/app",
      host: "box",
      os: "linux",
      commands: ["settings_get_global"],
    });
    try {
      await startSshSession("work");
      expect(run).toHaveBeenCalledWith(
        "terminal.runCommand",
        expect.objectContaining({ desktopPty: true, name: "My host", spawn: expect.any(Function) }),
      );
    } finally {
      disableRemote();
      vi.unstubAllGlobals();
      run.mockRestore();
    }
  });

  it("answers a password challenge on the desktop that opened the session", async () => {
    const invoke = vi.fn(async (cmd: string, _args: unknown) => {
      if (cmd === "ssh_open_terminal" && !answered) {
        answered = true;
        throw { kind: "unknown", message: "SSH password required" };
      }
      return null;
    });
    let answered = false;
    vi.stubGlobal("__TAURI_INTERNALS__", { transformCallback: () => 1, invoke });
    const prompt = vi.spyOn(dialogs, "promptInput").mockResolvedValue("example");
    enableRemote({
      target: { kind: "ssh", config: "box" },
      root: "/srv/app",
      host: "box",
      os: "linux",
      commands: ["ssh_set_secret"],
    });
    try {
      await openSshTerminal({ ...config, saveSecret: false }, null, 80, 24, output);
      expect(invoke.mock.calls[1]?.[1]).toEqual({ id: config.id, secret: "example", save: false });
      expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
        "ssh_open_terminal",
        "ssh_set_secret",
        "ssh_open_terminal",
      ]);
    } finally {
      disableRemote();
      vi.unstubAllGlobals();
      prompt.mockRestore();
    }
  });

  // #9993: `ssh_open_terminal` is a desktop command, so the connection attempt — and the host
  // key it left pending — lives in the desktop's SshManager, even in a remote window whose
  // server also answers `ssh_trust_host`.
  it("sends Trust and Connect to the desktop, not the remote server", async () => {
    let nextCallback = 1;
    const invokes: Array<{ command: string; args: Record<string, unknown> }> = [];
    vi.stubGlobal("__TAURI_INTERNALS__", {
      transformCallback: () => nextCallback++,
      async invoke(command: string, args: Record<string, unknown>) {
        invokes.push({ command, args });
        if (command === "ssh_open_terminal") {
          throw { kind: "unknown", message: "Unknown SSH host key for box:22 (SHA256:x)" };
        }
        return null;
      },
    });
    const confirmSpy = vi.spyOn(messages, "confirm").mockResolvedValue(true);
    enableRemote({
      target: { kind: "ssh", config: "box" },
      root: "/srv/app",
      host: "box",
      os: "linux",
      commands: ["ssh_trust_host"],
    });
    try {
      const keyPair = { ...DEFAULT_SSH_CONFIG, id: "box", host: "box", auth: "keyPair" } as SshConfigValid;
      const channel = {} as Parameters<typeof openSshTerminal>[4];
      await expect(openSshTerminal(keyPair, null, 80, 24, channel)).rejects.toThrow("Unknown SSH host key");
      const trust = invokes.filter(
        (i) => i.command === "ssh_trust_host" || (i.command === "remote_invoke" && i.args.cmd === "ssh_trust_host"),
      );
      expect(trust.map((i) => i.command)).toEqual(["ssh_trust_host"]);
      expect(trust[0]!.args).toMatchObject({ id: "box" });
      expect(invokes.some((i) => i.command === "remote_invoke" && i.args.cmd === "ssh_open_terminal")).toBe(false);
    } finally {
      disableRemote();
      vi.unstubAllGlobals();
      confirmSpy.mockRestore();
    }
  });

  it("writes an initial command when requested for a started SSH session", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(workflowSettings, "workflowSettings").mockReturnValue({
        ssh: { configs: [config] },
      } as ReturnType<typeof workflowSettings.workflowSettings>);
      const execute = vi.spyOn(actions, "executeAction").mockImplementation(async (_id, arg) => {
        const payload = arg as { spawn: (c: number, r: number, out: typeof output) => Promise<unknown> };
        await payload.spawn(80, 24, output);
        return true;
      });
      const d = deps([]);
      const write = vi.fn(async () => {});
      await startSshSession({ id: "box", command: "tail -f /var/log/app.log", title: "Logs" }, d, write);
      expect(execute).toHaveBeenCalledWith("terminal.runCommand", expect.objectContaining({ name: "Logs" }));
      await vi.advanceTimersByTimeAsync(100);
      expect(write).toHaveBeenCalledWith(7, "tail -f /var/log/app.log\r");
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});
