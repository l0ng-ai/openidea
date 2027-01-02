import { canSignInInBrowser, signInInBrowser } from "@/platform/browserSignIn";
import { tx } from "@/platform/i18n";
import { call, commands, type HttpSignIn, type HttpSignInAnswer } from "@/platform/ipc";

/** Signs the user in for the token of a request and tells the project's host what came of it. */
export async function answerSignIn(signIn: HttpSignIn, onPage: (url: string) => void, signal: AbortSignal) {
  let answer: HttpSignInAnswer;
  try {
    if (!canSignInInBrowser()) throw new Error(tx("To sign in, open this project in the OpenIDEA desktop app."));
    const page = (listening: string) => {
      const url = new URL(signIn.url);
      url.searchParams.set("redirect_uri", signIn.redirectUri ?? listening);
      return { url: url.href, state: signIn.state };
    };
    const { port, path } = signIn;
    answer = { type: "returned", ...(await signInInBrowser({ port, path, page, onPage, signal })) };
  } catch (e) {
    // Stopped: the host does not wait any more.
    if (signal.aborted) return;
    answer = { type: "failed", message: e instanceof Error ? e.message : String(e) };
  }
  // An error means that the request ended meanwhile, and says so itself.
  await call(commands.httpSignInAnswer(signIn.state, answer)).catch(() => {});
}
