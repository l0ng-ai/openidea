import { call, commands, nextRequestId } from "./ipc";
import { openExternalUrl } from "./openUrl";
import { isPhoneApp } from "./phoneApp";
import { isWebMode } from "./webBridge";

/** Whether the browser can come back to this window's computer. */
export const canSignInInBrowser = () => !isWebMode() && !isPhoneApp();

/** Takes the address the browser was sent back to; `false` when it is not the answer of this sign-in. */
export type TakeAddress = (address: string) => boolean;

interface SignInPage {
  url: string;
  /** Tells the answer of this sign-in from any other request to the callback. */
  state: string;
}

/**
 * Signs in on a page in the web browser and gives the query it comes back with. This computer
 * listens for the browser, wherever the project is.
 */
export async function signInInBrowser({
  port = 0,
  path = "/callback",
  page,
  onPage,
  signal,
}: {
  /** Where to listen; 0: any free port. */
  port?: number;
  path?: string;
  /** The page for the address the browser is to come back to. */
  page: (redirectUri: string) => SignInPage | Promise<SignInPage>;
  /** Gets the page's address when it opens. */
  onPage: (url: string) => void;
  signal: AbortSignal;
}): Promise<{ redirectUri: string; query: string }> {
  const { id, redirectUri } = await call(commands.oauthCallbackBegin(port, path));
  let opened: SignInPage;
  try {
    signal.throwIfAborted();
    opened = await page(redirectUri);
    signal.throwIfAborted();
  } catch (e) {
    void commands.oauthCallbackClose(id).catch(() => {});
    throw e;
  }
  const request = nextRequestId();
  const cancel = () => void commands.cancelRequest(request).catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const query = call(commands.oauthCallbackWait(id, opened.state, request));
    onPage(opened.url);
    void openExternalUrl(opened.url);
    return { redirectUri, query: await query };
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/**
 * Like {@link signInInBrowser} where the browser can't come back to this window: it is sent to an
 * address on its own computer where nothing listens, and the user copies that address here.
 */
export async function signInByAddress({
  path = "/callback",
  page,
  onPage,
  signal,
}: {
  path?: string;
  page: (redirectUri: string) => SignInPage | Promise<SignInPage>;
  /** Gets the page's address when it opens, and what takes the address the browser ends up at. */
  onPage: (url: string, take: TakeAddress) => void;
  signal: AbortSignal;
}): Promise<{ redirectUri: string; query: string }> {
  // Of the ports no service has for itself.
  const port = 49152 + Math.floor(Math.random() * 16384);
  const redirectUri = `http://127.0.0.1:${port}${path}`;
  const opened = await page(redirectUri);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
    onPage(opened.url, (address) => {
      const query = answerAt(address, { port, path, state: opened.state });
      if (query !== null) resolve({ redirectUri, query });
      return query !== null;
    });
    void openExternalUrl(opened.url);
  });
}

/** The query of `address` if the browser was sent there with the answer of the sign-in `state`. */
function answerAt(address: string, sent: { port: number; path: string; state: string }): string | null {
  const text = address.trim();
  let url: URL;
  try {
    url = new URL(text.includes("://") ? text : `http://${text}`);
  } catch {
    return null;
  }
  // The sign-in page has the state in its address too.
  const back = url.port === String(sent.port) && url.pathname === sent.path;
  return back && url.searchParams.get("state") === sent.state ? url.search.slice(1) : null;
}
