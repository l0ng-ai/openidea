import { describe, expect, it } from "vitest";
import {
  commandPrefix,
  isHiddenPermission,
  permissionDetails,
  permissionOption,
  permissionResult,
  type PermissionEntry,
} from "./permission";

const script = 'python3 -c \'from pathlib import Path\np = Path("note.txt")\np.write_text("one\\ntwo")\'';
const entry: PermissionEntry = {
  type: "permission",
  id: 1,
  title: `Run ${script}`,
  command: script,
  options: [],
  chosen: null,
};

it("separates the command from the heading without interpreting shell or Python escapes", () => {
  const { title, command } = permissionDetails(entry);
  expect(title).toBe("Codex wants to run a command");
  expect(command).toContain('Path("note.txt")\np.write_text("one\\ntwo")');
  expect(commandPrefix(command!)).toBe("python3 …");
});

it.each(["Codex", "Claude Code", "Gemini"])("names the requesting provider %s", (provider) => {
  expect(permissionDetails(entry, provider).title).toBe(`${provider} wants to run a command`);
});

it("keeps a subagent command in the code area without its session label", () => {
  expect(permissionDetails({ ...entry, title: `Explore: ${entry.title}` }).command).toBe(
    permissionDetails(entry).command,
  );
});

it("shows a request as a command only when it carries one, whatever its title", () => {
  const escalation: PermissionEntry = {
    type: "permission",
    id: 2,
    title: "Run git status",
    options: [
      { id: "turn", name: "Allow for this turn", kind: "allow_once" },
      { id: "decline", name: "Decline", kind: "reject_once" },
    ],
    chosen: null,
  };
  const details = permissionDetails(escalation);
  expect(details.command).toBeUndefined();
  expect(details.title).toBe("Allow tool call?");
  expect(details.detail).toBe("Run git status");
  expect(permissionDetails({ ...escalation, command: null }).command).toBeUndefined();
});

describe("permission choices", () => {
  it("names Codex project trust explicitly instead of a generic Always Allow", () => {
    expect(
      permissionDetails({
        ...entry,
        command: null,
        title: "Trust /project in Codex?",
        options: [{ id: "codex-trust-project", kind: "allow_always", name: "Trust Project in Codex" }],
      }),
    ).toEqual({ title: "Trust Project in Codex", command: undefined, detail: "Trust /project in Codex?" });
    expect(
      permissionOption({ id: "codex-trust-project", kind: "allow_always", name: "Trust Project in Codex" }, false)
        .label,
    ).toBe("Trust Project in Codex");
    expect(
      permissionOption({ id: "codex-keep-untrusted", kind: "reject_once", name: "Keep Untrusted" }, false).label,
    ).toBe("Keep Untrusted");
  });
  it.each([
    ["allow_once", "yes", "Allow Once", "primary"],
    ["allow_always", "policy", "Always Allow", "secondary"],
    ["reject_once", "no", "Decline", "secondary"],
    ["reject_always", "never", "Always Decline", "ghost"],
    ["reject_once", "cancel", "Decline and Stop", "ghost"],
  ])("presents %s without changing its id", (kind, id, label, variant) => {
    const option = { kind, id, name: "Always Allow `python3 -c a very long script`" };
    expect(permissionOption(option, true)).toMatchObject({ label, variant });
    expect(option.id).toBe(id);
  });

  it("preserves the narrower session scope and custom question answers", () => {
    expect(permissionOption({ id: "session", kind: "allow_always", name: "Allow for This Session" }, true).label).toBe(
      "Allow for This Session",
    );
    expect(permissionOption({ id: "ship", kind: "allow_once", name: "Ship it" }, false).label).toBe("Ship it");
  });

  it.each([
    ["allow_once", "Allowed once", true],
    ["allow_always", "Always allowed", true],
    ["reject_once", "Declined", false],
    ["reject_always", "Always declined", false],
  ])("records %s compactly", (kind, label, allowed) => {
    const name = "Option with a long command";
    expect(permissionResult({ ...entry, chosen: name, options: [{ id: "opaque", name, kind }] })).toEqual({
      label,
      allowed,
    });
  });

  it("marks answered questions and forms as accepted while keeping dismissals rejected", () => {
    const questionEntry: PermissionEntry = {
      type: "permission",
      id: 3,
      title: "Where should new worktrees be placed?",
      options: [
        { id: "submit", name: "Submit", kind: "allow_once" },
        { id: "cancel", name: "Cancel", kind: "reject_once" },
      ],
      questions: [
        {
          header: "Location",
          question: "Where should new worktrees be placed?",
          multiSelect: false,
          options: [],
        },
      ],
      chosen: "Keep current default location; rely on auto-exclusion (Recommended)",
    };
    expect(permissionResult(questionEntry)).toEqual({
      label: "Keep current default location; rely on auto-exclusion (Recommended)",
      allowed: true,
    });
    expect(permissionResult({ ...questionEntry, chosen: "Submit" })).toEqual({
      label: "Submit",
      allowed: true,
    });
    expect(permissionResult({ ...questionEntry, chosen: "Cancelled" })).toEqual({
      label: "Cancelled",
      allowed: false,
    });
    expect(permissionResult({ ...questionEntry, chosen: "Skipped" })).toEqual({
      label: "Skipped",
      allowed: false,
    });

    const formEntry: PermissionEntry = {
      type: "permission",
      id: 4,
      title: "Project details",
      options: [{ id: "decline", name: "Decline", kind: "reject_once" }],
      form: { fields: [{ name: "name", title: "Name", kind: "text" }] },
      chosen: "Name: acme-api",
    };
    expect(permissionResult(formEntry)).toEqual({ label: "Name: acme-api", allowed: true });
    expect(permissionResult({ ...formEntry, chosen: "Decline" })).toEqual({ label: "Declined", allowed: false });

    const urlEntry: PermissionEntry = {
      type: "permission",
      id: 5,
      title: "Sign in to continue",
      options: [{ id: "decline", name: "Decline", kind: "reject_once" }],
      urlElicitation: { elicitationId: "e-1", url: "https://auth.example.com/oauth" },
      chosen: "Opened link",
    };
    expect(permissionResult(urlEntry)).toEqual({ label: "Opened link", allowed: true });
    expect(permissionResult({ ...urlEntry, chosen: "Decline" })).toEqual({ label: "Declined", allowed: false });
    expect(permissionResult({ ...urlEntry, chosen: "Cancelled" })).toEqual({ label: "Cancelled", allowed: false });
  });

  it("hides pending pinned permissions and settled plain approvals, while keeping denials and interactive prompts", () => {
    const plainOptions = [
      { id: "once", name: "Allow Once", kind: "allow_once" },
      { id: "always", name: "Always Allow", kind: "allow_always" },
      { id: "no", name: "Decline", kind: "reject_once" },
      { id: "never", name: "Always Decline", kind: "reject_always" },
    ];
    expect(isHiddenPermission({ ...entry, options: plainOptions, chosen: null })).toBe(true);
    expect(isHiddenPermission({ ...entry, options: plainOptions, chosen: "Allow Once" })).toBe(true);
    expect(isHiddenPermission({ ...entry, options: plainOptions, chosen: "Always Allow" })).toBe(true);
    expect(isHiddenPermission({ ...entry, options: plainOptions, chosen: "Allow Once (whitelisted)" })).toBe(true);

    expect(isHiddenPermission({ ...entry, options: plainOptions, chosen: "Decline" })).toBe(false);
    expect(isHiddenPermission({ ...entry, options: plainOptions, chosen: "Always Decline" })).toBe(false);
    expect(isHiddenPermission({ ...entry, options: plainOptions, chosen: "Cancelled" })).toBe(false);
    expect(isHiddenPermission({ ...entry, options: plainOptions, chosen: "Blocked by policy (rm -rf *)" })).toBe(false);
    expect(isHiddenPermission({ ...entry, options: plainOptions, chosen: "Denied (read-only judge)" })).toBe(false);

    const question: PermissionEntry = {
      ...entry,
      options: [{ id: "submit", name: "Submit", kind: "allow_once" }],
      questions: [{ header: "", question: "Continue?", multiSelect: false, options: [] }],
      chosen: null,
    };
    expect(isHiddenPermission(question)).toBe(false);
    expect(isHiddenPermission({ ...question, chosen: "Yes" })).toBe(false);

    const form: PermissionEntry = {
      ...entry,
      options: [{ id: "decline", name: "Decline", kind: "reject_once" }],
      form: { fields: [{ name: "name", title: "Name", kind: "text" }] },
      chosen: null,
    };
    expect(isHiddenPermission(form)).toBe(true);
    expect(isHiddenPermission({ ...form, chosen: "Name: acme" })).toBe(false);

    const url: PermissionEntry = {
      ...entry,
      options: [{ id: "decline", name: "Decline", kind: "reject_once" }],
      urlElicitation: { elicitationId: "e-1", url: "https://example.com" },
      chosen: null,
    };
    expect(isHiddenPermission(url)).toBe(true);
    expect(isHiddenPermission({ ...url, chosen: "Opened link" })).toBe(false);
  });
});
