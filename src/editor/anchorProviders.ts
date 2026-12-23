/**
 * What a link's `#anchor` names in a file, for file kinds whose anchors are not written in the text
 * (a Markdown heading). Features register providers; following a link asks them.
 */

/** The 0-based line `anchor` names in `text`, the content of `path`; null when the provider knows none. */
type Provider = (path: string, text: string, anchor: string) => Promise<number | null>;
const providers = new Set<Provider>();

export function registerAnchorProvider(provider: Provider): () => void {
  providers.add(provider);
  return () => {
    providers.delete(provider);
  };
}

/** The first line a provider finds; a failing provider finds nothing. */
export async function anchorLine(path: string, text: string, anchor: string): Promise<number | null> {
  const lines = await Promise.all([...providers].map((p) => p(path, text, anchor).catch(() => null)));
  return lines.find((line) => line !== null) ?? null;
}
