import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { createBrowserDemoBackend } from "./backend";
import { MobileApp } from "./MobileApp";

afterEach(() => {
  cleanup();
});

describe("OpenIDEA MobileApp", () => {
  it("triages Inbox, approves agent permission, navigates Projects tree, opens recent project, and saves Editor quick edit", async () => {
    const user = userEvent.setup();
    render(<MobileApp backend={createBrowserDemoBackend()} />);

    // 1. Inbox displays urgency-sorted agents across machines
    await waitFor(() => expect(screen.getByText(/openidea — fix-daemon-mux/)).toBeInTheDocument());
    expect(screen.getAllByText("Needs input").length).toBeGreaterThanOrEqual(2);

    // 2. Tap urgent task -> Approve permission
    await user.click(screen.getByText(/openidea — fix-daemon-mux/));
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByText(/Permission: approve/)).toBeInTheDocument());

    // 3. Back to navigation -> Projects tree (Agent / Terminal / Editor) + Open Project
    await user.click(screen.getByRole("button", { name: "Back to navigation" }));
    await user.click(screen.getByRole("button", { name: "Projects" }));
    await waitFor(() => expect(screen.getAllByText("Agent").length).toBeGreaterThanOrEqual(1));
    expect(screen.getAllByText("Terminal").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Editor").length).toBeGreaterThanOrEqual(1);

    await user.click(screen.getByRole("button", { name: /Open Project/ }));
    await waitFor(() => expect(screen.getByText("openidea-kubernetes")).toBeInTheDocument());
    await user.click(screen.getByText("openidea-kubernetes"));
    await waitFor(() => expect(screen.getByText("Opened openidea-kubernetes")).toBeInTheDocument());

    // 4. Open passive Terminal and verify non-resizing strip + keybar
    await user.click(screen.getByText("cargo-nextest"));
    await waitFor(() => expect(screen.getByText(/Passive view/)).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "^C" }));
    await waitFor(() => expect(screen.getAllByText(/\^C/).length).toBeGreaterThanOrEqual(2));

    // 5. Open Search Everywhere -> jump to rpc.rs -> Quick Edit + Save
    await user.click(screen.getByRole("button", { name: "Search Everywhere" }));
    await user.type(screen.getByRole("textbox", { name: "Search Everywhere input" }), "rpc.rs");
    await waitFor(() => expect(screen.getAllByText("rpc.rs").length).toBeGreaterThanOrEqual(1));
    await user.click(screen.getAllByText("rpc.rs")[0]!);
    await waitFor(() => expect(screen.getByRole("button", { name: "Quick Edit" })).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Quick Edit" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByText("Saved rpc.rs")).toBeInTheDocument());
  });
});
