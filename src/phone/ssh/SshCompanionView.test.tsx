import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { createBrowserSshDemoBackend } from "./sshBackend";
import { SshCompanionView } from "./SshCompanionView";

afterEach(() => {
  cleanup();
});

describe("SshCompanionView (Remote-First UX)", () => {
  it("lists Remotes -> Active/Closed Projects, jumps via Needs input to mirrored Agents, opens ephemeral Diff sheet, switches to Passive Terminal & Run tabs, and boots Closed projects", async () => {
    const user = userEvent.setup();
    render(<SshCompanionView backend={createBrowserSshDemoBackend()} />);

    // Remotes home displays remote cards, active + closed projects, and Needs input banner.
    await waitFor(() => expect(screen.getByText("devbox-1")).toBeInTheDocument());
    expect(screen.getByText("openidea-kubernetes")).toBeInTheDocument();
    expect(screen.getByText(/Needs input \(1\)/)).toBeInTheDocument();

    // 1-tap Needs input opens the project directly on the Agents tab.
    await user.click(screen.getByText(/Needs input \(1\)/));
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByText(/Resolved: approve/)).toBeInTheDocument());

    // Ephemeral on-demand Diff sheet opens from Agent reply and dismisses cleanly on Done.
    await user.click(screen.getByRole("button", { name: /View changed files/ }));
    await waitFor(() => expect(screen.getByText("Changed Files")).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText("Changed Files")).not.toBeInTheDocument());

    // Stateful Terminals tab mirrors desktop PTY without resizing + thumb keybar.
    await user.click(screen.getByRole("tab", { name: /Terminals/ }));
    await waitFor(() => expect(screen.getByText(/Mirrored PTY/)).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "^C" }));
    await waitFor(() => expect(screen.getAllByText(/\^C/).length).toBeGreaterThanOrEqual(2));

    // Stateful Run / Services tab supports Stop & Rerun.
    await user.click(screen.getByRole("tab", { name: /Run/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Rerun" })).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Rerun" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument());

    // Returning to Remotes and tapping a Closed project starts it on demand.
    await user.click(screen.getByRole("button", { name: "Back to remotes" }));
    await user.click(screen.getByText("openidea-kubernetes"));
    await waitFor(() => expect(screen.getByText("No active agent tasks in this project yet.")).toBeInTheDocument());
  });
});
