import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PairMobileDialog } from "./PairMobileDialog";

const mockDevices = vi.hoisted(() => ({
  list: [{ id: "mob-1", name: "iPhone 16 Pro", keyType: "ssh-ed25519", fingerprint: "SHA256:abc123" }],
}));
const revokeSpy = vi.fn();

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      mobilePairStart: async () => ({
        status: "ok" as const,
        data: {
          sessionId: "sess-1",
          label: "linux-devbox",
          user: "dengliu",
          sshPort: 22,
          hosts: ["100.84.12.9"],
          hostFingerprint: "SHA256:hostfp999",
          pairPort: 49200,
          pairUri: "openidea://pair/v1?hosts=100.84.12.9&port=22",
          sshFallbackUri: "ssh://dengliu@100.84.12.9:22?fp=SHA256:hostfp999",
          qrSize: 21,
          qrModules: "1".repeat(21 * 21),
          fallbackQrSize: 21,
          fallbackQrModules: "10".repeat(220) + "1",
          expiresAtMs: Date.now() + 120_000,
        },
      }),
      mobilePairCancel: async () => ({ status: "ok" as const, data: null }),
      mobilePairStatus: async () => ({
        status: "ok" as const,
        data: { sessionId: "sess-1", state: { state: "waiting" as const, expires_at_ms: Date.now() + 120_000 } },
      }),
      mobilePairedDevices: async () => ({ status: "ok" as const, data: [...mockDevices.list] }),
      mobileRevokeDevice: async (deviceId: string) => {
        revokeSpy(deviceId);
        mockDevices.list = mockDevices.list.filter((d) => d.id !== deviceId);
        return { status: "ok" as const, data: true };
      },
    },
  };
});

afterEach(() => {
  cleanup();
  revokeSpy.mockReset();
  mockDevices.list = [{ id: "mob-1", name: "iPhone 16 Pro", keyType: "ssh-ed25519", fingerprint: "SHA256:abc123" }];
});

describe("PairMobileDialog", () => {
  it("renders QR code, host fingerprint, switches fallback mode, and revokes paired devices", async () => {
    const user = userEvent.setup();
    render(<PairMobileDialog onClose={() => {}} />);

    await waitFor(() => expect(screen.getByText("linux-devbox")).toBeInTheDocument());
    expect(screen.getByText("SHA256:hostfp999")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Mobile pairing QR code" })).toBeInTheDocument();
    expect(screen.getByText("iPhone 16 Pro")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Zero-Port SSH URI" }));
    expect(screen.getByRole("button", { name: "Zero-Port SSH URI" })).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith("mob-1"));
    await waitFor(() => expect(screen.getByText("No mobile devices paired yet.")).toBeInTheDocument());
  });
});
