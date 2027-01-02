import { call, commands, nextRequestId } from "./ipc";
import { openExternalUrl } from "./openUrl";
import { isPhoneApp } from "./phoneApp";
import { isWebMode } from "./webBridge";

/** Whether the browser can come back to this window's computer. */
export const canSignInInBrowser = () => !isWebMode() && !isPhoneApp();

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
