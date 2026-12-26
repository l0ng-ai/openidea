import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const cancelPhoneDownload = vi.fn((_request: number) => Promise.resolve());
vi.mock("@/platform/phoneDownload", async (orig) => ({
  ...(await orig<typeof import("@/platform/phoneDownload")>()),
  cancelPhoneDownload: (request: number) => cancelPhoneDownload(request),
}));

const { usePhoneDownloads } = await import("@/workbench/phoneDownload");
const { PhoneDownloadBanner } = await import("./PhoneDownloadBanner");

afterEach(() => {
  cleanup();
  usePhoneDownloads.setState({ items: [] });
  cancelPhoneDownload.mockClear();
});

describe("PhoneDownloadBanner", () => {
  it("stays hidden when no downloads are active", () => {
    const { container } = render(<PhoneDownloadBanner />);
    expect(container.firstChild).toBeNull();
  });

  it("shows live filename, byte progress, percentage, and cancels on click", () => {
    usePhoneDownloads.setState({
      items: [
        {
          request: 11,
          name: "androidApp-release.apk",
          done: 4 * 1024 * 1024,
          total: 16 * 1024 * 1024,
          cancelling: false,
        },
      ],
    });

    render(<PhoneDownloadBanner />);
    expect(screen.getByText("androidApp-release.apk")).toBeInTheDocument();
    expect(screen.getByText("4.0 MB / 16.0 MB · 25%")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "androidApp-release.apk" })).toHaveAttribute("aria-valuenow", "25");

    const cancel = screen.getByRole("button", { name: "Cancel" });
    fireEvent.click(cancel);
    expect(cancelPhoneDownload).toHaveBeenCalledWith(11);
    expect(screen.getByText("Cancelling…")).toBeInTheDocument();
    expect(cancel).toBeDisabled();
  });
});
