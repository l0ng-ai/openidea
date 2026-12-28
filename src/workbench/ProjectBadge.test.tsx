import { fireEvent, render } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { ProjectAvatar } from "./ProjectBadge";

let icon: string | null = null;
vi.mock("./projectIcon", () => ({ useProjectIcon: () => icon }));

beforeEach(() => {
  icon = null;
});

it("shows the project's icon when there is one", () => {
  icon = "data:image/png;base64,aWRlYQ==";
  const { container } = render(<ProjectAvatar name="acme-api" root="/work/acme-api" />);
  const img = container.querySelector("img")!;
  expect(img.getAttribute("src")).toBe(icon);
  // External avatars do not tell GitHub which project is open.
  expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
});

it("falls back to the project initials when the icon fails to load", () => {
  icon = "https://github.com/someone.png?size=64";
  const { container } = render(<ProjectAvatar name="acme-api" root="/work/acme-api" />);
  fireEvent.error(container.querySelector("img")!);
  expect(container.querySelector("img")).toBeNull();
  expect(container.textContent).toBe("AA");
});
