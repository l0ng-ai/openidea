import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const answer = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: { sshAskpassAnswer: answer },
}));
import { setLocale } from "@/platform/i18n";
import { useAskpass } from "./askpass";
import { AskpassHost } from "./AskpassDialog";

const prompt = "Allow the dev container of Harbor to use your Git logins? It asks for github.com now.";

beforeEach(async () => {
  answer.mockClear();
  useAskpass.setState({ queue: [{ id: 7, prompt, kind: "allow", remember: false }] });
  render(<AskpassHost />);
  await screen.findByRole("dialog");
});
afterEach(cleanup);

it("asks before a dev container gets the Git logins and says what that means", () => {
  expect(screen.getByRole("dialog").textContent).toContain(prompt);
  expect(screen.getByRole("dialog").textContent).toContain("can get your login for any Git server");
  fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  expect(answer).toHaveBeenCalledExactlyOnceWith(7, "yes", false);
});

it("takes no Enter meant for the terminal as a yes", () => {
  expect(document.activeElement?.textContent).toBe(prompt);
  expect(document.activeElement?.closest("button")).toBeNull();
  fireEvent.keyDown(document.activeElement!, { key: "Enter" });
  expect(answer).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Don't Allow" }));
  expect(answer).toHaveBeenCalledExactlyOnceWith(7, "no", false);
});

it("decides nothing when it is closed", () => {
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(answer).toHaveBeenCalledExactlyOnceWith(7, null, true);
});

it("keeps the project's name in every language", async () => {
  // `dev` is a word of the catalog.
  await setLocale("zh");
  try {
    act(() =>
      useAskpass.setState({
        queue: [{ id: 8, prompt: prompt.replace("Harbor", "dev"), kind: "allow", remember: false }],
      }),
    );
    expect(screen.getByText(/github\.com/).textContent).toContain("dev");
  } finally {
    await setLocale("en");
  }
});
