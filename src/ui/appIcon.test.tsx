import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ custom: null as string | null }));
vi.mock("@/platform/appIcon", () => ({ useCustomAppIcon: () => app.custom }));

import { Icon } from "./icons";

describe("OpenIDEA brand icons", () => {
  afterEach(() => {
    app.custom = null;
  });

  it("shows the custom app icon for the app's brand names", () => {
    app.custom = "data:image/png;base64,Y3VzdG9t";
    const { container } = render(
      <>
        <Icon name="openidea" size={24} />
        <Icon name="openidea-mark" size={20} label="OpenIDEA" />
      </>,
    );
    const images = container.querySelectorAll("img");
    expect(images).toHaveLength(2);
    expect(images[0]).toHaveAttribute("src", app.custom);
    expect(images[0]).toHaveAttribute("width", "24");
    expect(images[0]).toHaveAttribute("height", "24");
    expect(images[0]).toHaveAttribute("aria-hidden", "true");
    expect(images[1]).toHaveAttribute("src", app.custom);
    expect(images[1]).toHaveAttribute("alt", "OpenIDEA");
    expect(images[1]).not.toHaveAttribute("aria-hidden");
    expect(container.querySelector("svg")).toBeNull();
  });

  it("keeps the bundled SVGs without a custom app icon", () => {
    const { container } = render(
      <>
        <Icon name="openidea" />
        <Icon name="openidea-mark" />
        <Icon name="search" />
      </>,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelectorAll("svg")).toHaveLength(3);
  });
});
