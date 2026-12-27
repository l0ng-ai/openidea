/// <reference types="vite/client" />

declare module "virtual:mdx-guest-bundle" {
  const bundleCode: string;
  export default bundleCode;
}

declare module "virtual:icons-core" {
  const icons: Record<string, string>;
  export default icons;
}

/** The non-core icons by folder (`expui/run`), each its own chunk. */
declare module "virtual:icons-rest" {
  const folders: Record<string, () => Promise<{ default: Record<string, string> }>>;
  export default folders;
}
