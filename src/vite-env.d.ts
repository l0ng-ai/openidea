/// <reference types="vite/client" />

declare module "virtual:mdx-guest-bundle" {
  const bundleCode: string;
  export default bundleCode;
}

declare module "virtual:icons-core" {
  const icons: Record<string, string>;
  export default icons;
}

declare module "virtual:icons-rest" {
  const icons: Record<string, string>;
  export default icons;
}
