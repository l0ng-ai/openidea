import type { ComposeOverride, RunConfig } from "@/bindings";
import { withRunTarget } from "@/platform/runTargetSelection";
import { COMPOUND, typeForConfig } from "./types";

function portRange(text: string) {
  const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(text);
  if (!match) return null;
  const first = Number(match[1]);
  const last = Number(match[2] ?? match[1]);
  return first > 0 && last >= first && last <= 65535 ? { first, last } : null;
}

function bindAddress(host: string) {
  if (!host) return "";
  const ip = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  // URL normalizes equivalent IPv6 spellings. Do not accept its IPv4 shorthand, octal forms or hostnames.
  const ipv6 = ip.includes(":");
  if (ipv6 ? !/^[a-f\d:.]+$/i.test(ip) : !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return null;
  try {
    const literal = ipv6 ? `[${ip}]` : ip;
    const address = new URL(`http://${literal}`).hostname;
    // URL serializes IPv4-mapped IPv6 as [::ffff:hhhh:llll]; Compose binds it as IPv4.
    const mapped = /^\[::ffff:([a-f\d]+):([a-f\d]+)\]$/.exec(address);
    if (mapped) {
      const high = parseInt(mapped[1]!, 16);
      const low = parseInt(mapped[2]!, 16);
      return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
    }
    return ipv6 || address === ip ? address : null;
  } catch {
    return null;
  }
}

/** Read the two port fields from the right so IPv6 addresses may contain colons. */
function fixedPublication(text: string) {
  const [binding, suffix, ...extra] = text.trim().split("/");
  const protocol = suffix || "tcp";
  if (extra.length || !/^(tcp|udp|sctp)$/i.test(protocol)) return null;
  const fields = binding!.split(":");
  const container = portRange(fields.pop()!);
  const host = portRange(fields.pop() ?? "");
  // A range of host ports for a single container port is an allocation pool, not a fixed publication.
  if (!host || !container || host.last - host.first !== container.last - container.first) return null;
  const address = bindAddress(fields.join(":"));
  return address === null ? null : { ...host, address, protocol: protocol.toUpperCase() };
}

function addressesOverlap(a: string, b: string) {
  if (!a || !b || a === b) return true;
  if (a.startsWith("[") !== b.startsWith("[")) return false;
  return a === "0.0.0.0" || b === "0.0.0.0" || a === "[::]" || b === "[::]";
}

export function composePortOverlaps(
  config: RunConfig,
  all: readonly RunConfig[],
  target: ComposeOverride & { id: string },
) {
  const published = (c: RunConfig) =>
    (c.composeOverride ?? target).ports.map(fixedPublication).filter((n) => n !== null);
  const ports = published(config);
  const rows = new Map<string, Set<string>>();
  if (!ports.length) return rows;
  for (const peer of all) {
    if (
      peer.id === config.id ||
      peer.id.startsWith("template:") ||
      peer.kind === COMPOUND ||
      typeForConfig(peer)?.debugOnly ||
      withRunTarget(peer).target !== target.id
    )
      continue;
    for (const other of published(peer)) {
      for (const port of ports) {
        if (other.protocol !== port.protocol || !addressesOverlap(port.address, other.address)) continue;
        const first = Math.max(port.first, other.first);
        const last = Math.min(port.last, other.last);
        if (first > last) continue;
        const label = `${first === last ? first : `${first}-${last}`}/${port.protocol}`;
        const names = rows.get(label) ?? new Set<string>();
        names.add(peer.name);
        rows.set(label, names);
      }
    }
  }
  return rows;
}
