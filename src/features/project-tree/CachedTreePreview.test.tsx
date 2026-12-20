import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CachedStatus } from "./CachedTreePreview";

describe("CachedStatus", () => {
  it("leaves the time out when the cache has none", () => {
    render(<CachedStatus savedAtMs={null} connected={false} />);
    expect(screen.getByRole("status").textContent).toBe("Cached · Connecting…");
  });

  it("shows when the cache was saved", () => {
    render(<CachedStatus savedAtMs={Date.UTC(2026, 0, 2)} connected />);
    const text = screen.getByRole("status").textContent ?? "";
    expect(text).toMatch(/^Cached from .+ · Refreshing…$/);
    expect(text).not.toContain("1970");
  });
});
