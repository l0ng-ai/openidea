import { call, commands, IpcError } from "./ipc";
import { ipcPath, isSameOrInside } from "./paths";
import { toBase64 } from "./base64";
import type { FacetConfigValid, FacetKind } from "./languageSettings";

export const FACET_LABELS: Record<FacetKind, string> = {
  groovy: "Groovy",
  hibernate: "Hibernate",
  jpa: "JPA",
  javaee: "JavaEE Application",
  kotlin: "Kotlin",
  spring: "Spring",
  web: "Web",
};

/** Absolute Web resource roots, resolved against each facet's module. */
export function webResourceRoots(
  root: string,
  facets: readonly { kind?: string; module?: string; webRoot?: string }[],
): string[] {
  const absolute = (path: string) => /^(?:[A-Za-z]:[\\/]|[\\/])/.test(path);
  const clean = (path: string) => {
    const value = ipcPath(path).replace(/\\/g, "/");
    const prefix = value.startsWith("//")
      ? `//${value.slice(2).split("/").slice(0, 2).join("/")}`
      : /^[A-Za-z]:\//.test(value)
        ? value.slice(0, 3)
        : value.startsWith("/")
          ? "/"
          : "";
    const remainder = prefix ? value.slice(prefix === "/" ? 1 : prefix.length).replace(/^\/+/, "") : value;
    const parts: string[] = [];
    for (const part of remainder.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (parts.length && parts.at(-1) !== "..") parts.pop();
        else if (!prefix) parts.push(part);
      } else parts.push(part);
    }
    const joined = parts.join("/");
    return prefix ? `${prefix}${prefix.endsWith("/") || !joined ? "" : "/"}${joined}` : joined;
  };
  return facets
    .filter((f) => f.kind === "web")
    .map((facet) => {
      const modulePath = facet.module?.trim() || ".";
      const module =
        modulePath === "." ? root : absolute(modulePath) ? modulePath : `${root.replace(/\/+$/, "")}/${modulePath}`;
      const web = facet.webRoot?.trim() || "src/main/webapp";
      return clean(absolute(web) ? web : `${module.replace(/\/+$/, "")}/${web.replace(/\\/g, "/")}`);
    });
}

export function newFacet(kind: FacetKind, module = "."): FacetConfigValid {
  const descriptors: Record<FacetKind, string> = {
    groovy: "",
    hibernate: "src/main/resources/hibernate.cfg.xml",
    jpa: "src/main/resources/META-INF/persistence.xml",
    javaee: "src/main/application/META-INF/application.xml",
    kotlin: "",
    spring: "src/main/resources/applicationContext.xml",
    web: "web/WEB-INF/web.xml",
  };
  return {
    kind,
    module,
    descriptor: descriptors[kind],
    webRoot: kind === "web" ? "web" : "",
    ...(kind === "web" ? { descriptorVersion: "6.1" } : {}),
  };
}

/** The namespace changed at Servlet 2.5, 3.1 and Jakarta Servlet 5.0. */
export function webDescriptor(version: string): string {
  const namespace =
    version === "2.4"
      ? "http://java.sun.com/xml/ns/j2ee"
      : ["2.5", "3.0"].includes(version)
        ? "http://java.sun.com/xml/ns/javaee"
        : ["3.1", "4.0"].includes(version)
          ? "http://xmlns.jcp.org/xml/ns/javaee"
          : "https://jakarta.ee/xml/ns/jakartaee";
  return `<?xml version="1.0" encoding="UTF-8"?>\n<web-app xmlns="${namespace}"\n         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"\n         xsi:schemaLocation="${namespace} ${namespace}/web-app_${version.replace(".", "_")}.xsd"\n         version="${version}">\n</web-app>\n`;
}

/** Apply creates only missing descriptors; an existing application's XML is never replaced. */
export async function createWebDescriptors(root: string, facets: readonly FacetConfigValid[]): Promise<void> {
  for (const facet of facets) {
    if (facet.kind !== "web" || !facet.descriptor || !facet.descriptorVersion) continue;
    const module = facet.module === "." ? "" : `${facet.module}/`;
    const descriptor = ipcPath(facet.descriptor);
    const path = /^(?:[A-Za-z]:\/|\/)/.test(descriptor) ? descriptor : `${root}/${module}${descriptor}`;
    if (!isSameOrInside(path, root) || path.split("/").some((s) => s === ".."))
      throw new Error("Create the deployment descriptor inside the opened project");
    try {
      // oxlint-disable-next-line no-await-in-loop -- never replace an existing descriptor
      await call(commands.fsReadText(path));
      continue;
    } catch (e) {
      if (!(e instanceof IpcError && e.kind === "notFound")) throw e;
    }
    // oxlint-disable-next-line no-await-in-loop -- create parent before the descriptor
    await call(commands.fsCreateDir(path.slice(0, path.lastIndexOf("/"))));
    const data = toBase64(new TextEncoder().encode(webDescriptor(facet.descriptorVersion)));
    // oxlint-disable-next-line no-await-in-loop -- exclusive creation preserves a concurrently created descriptor
    await call(commands.fsCreateFileBytes(path, data));
  }
}
