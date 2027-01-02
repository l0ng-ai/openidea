import { beforeEach, expect, it, vi } from "vitest";
import { signInByAddress, type TakeAddress } from "./browserSignIn";
import * as openUrl from "./openUrl";

const PAGE = "https://auth.example.com/authorize?state=ours";

async function start(signal = new AbortController().signal) {
  let take: TakeAddress | undefined;
  let back = "";
  const answer = signInByAddress({
    page: (redirectUri) => {
      back = redirectUri;
      return { url: PAGE, state: "ours" };
    },
    onPage: (_url, t) => (take = t),
    signal,
  });
  await vi.waitFor(() => expect(take).toBeDefined());
  return { answer, take: take!, back };
}

beforeEach(() => {
  vi.spyOn(openUrl, "openExternalUrl").mockResolvedValue();
});

it("sends the browser to its own computer and takes the address it ends up at", async () => {
  const { answer, take, back } = await start();
  expect(back).toMatch(/^http:\/\/127\.0\.0\.1:\d{5}\/callback$/);
  expect(openUrl.openExternalUrl).toHaveBeenCalledWith(PAGE);
  expect(take(` ${back}?code=a%20b&state=ours\n`)).toBe(true);
  await expect(answer).resolves.toEqual({ redirectUri: back, query: "code=a%20b&state=ours" });
});

it.each([
  ["another spelling of this computer", (url: string) => url.replace("127.0.0.1", "localhost")],
  ["an address without http", (url: string) => url.replace("http://", "")],
])("takes %s", async (_name, spell) => {
  const { answer, take, back } = await start();
  expect(take(spell(`${back}?error=access_denied&state=ours`))).toBe(true);
  expect((await answer).query).toBe("error=access_denied&state=ours");
});

it("refuses any other address and keeps waiting", async () => {
  const { answer, take, back } = await start();
  for (const other of [
    PAGE,
    "hello",
    "http://",
    back,
    `${back}?code=1&state=another`,
    `${back}?code=1`,
    "http://127.0.0.1:1/callback?code=1&state=ours",
    `${back}/else?code=1&state=ours`,
  ]) {
    expect(take(other), other).toBe(false);
  }
  expect(take(`${back}?code=1&state=ours`)).toBe(true);
  await answer;
});

it("ends when the sign-in is cancelled", async () => {
  const abort = new AbortController();
  const { answer } = await start(abort.signal);
  abort.abort();
  await expect(answer).rejects.toThrow();
});
