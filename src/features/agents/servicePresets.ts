import type { AiProtocol, AiService } from "@/bindings";

type Preset = { brand: string; protocol: AiProtocol; url: string; openaiPath?: string };
export const presets: Record<string, Preset> = {
  newApi: { brand: "New API", protocol: "chatCompletions", url: "", openaiPath: "/v1" },
  openai: { brand: "OpenAI", protocol: "responses", url: "https://api.openai.com/v1" },
  anthropic: { brand: "Anthropic", protocol: "anthropic", url: "https://api.anthropic.com" },
  gemini: { brand: "Google Gemini", protocol: "gemini", url: "https://generativelanguage.googleapis.com" },
  deepseek: { brand: "DeepSeek", protocol: "chatCompletions", url: "https://api.deepseek.com/v1" },
  openRouter: { brand: "OpenRouter", protocol: "chatCompletions", url: "https://openrouter.ai/api/v1" },
  trustedRouter: { brand: "TrustedRouter", protocol: "chatCompletions", url: "https://api.trustedrouter.com/v1" },
  ollama: { brand: "Ollama", protocol: "chatCompletions", url: "http://localhost:11434/v1" },
  lmStudio: { brand: "LM Studio", protocol: "chatCompletions", url: "http://localhost:1234/v1" },
  vllm: { brand: "vLLM", protocol: "chatCompletions", url: "http://localhost:8000/v1" },
  custom: { brand: "Custom", protocol: "chatCompletions", url: "" },
};

export function parseNewApi(text: string) {
  try {
    const { key, url, _type } = JSON.parse(text);
    if (_type !== "newapi_channel_conn" || typeof url !== "string" || typeof key !== "string" || !key.trim())
      return null;
    const root = url.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
    return validEndpoint(root) ? { baseUrl: root, apiKey: key.trim() } : null;
  } catch {
    return null;
  }
}

export function newService(preset: string, name: string): AiService {
  const { protocol, url, openaiPath } = presets[preset]!;
  return {
    id: crypto.randomUUID(),
    preset,
    name,
    protocol,
    baseUrl: url,
    openaiPath: openaiPath ?? "",
    anthropicPath: "",
    geminiPath: "",
    timeoutSeconds: 12,
    models: [],
    hasKey: false,
    apiKey: null,
  };
}
const localSuffixes = [".localhost", ".local", ".home.arpa", ".internal", ".lan", ".localdomain"];

function isLocalIpv4(a: number, b: number) {
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isLocalIpv6(host: string) {
  if (host === "[::1]" || /^\[f[cd][0-9a-f]{2}:/.test(host)) return true;
  const mappedHex = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(host);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    return isLocalIpv4(hi >> 8, hi & 0xff);
  }
  const mappedQuad = /^\[::ffff:(\d+)\.(\d+)\.\d+\.\d+\]$/.exec(host);
  return !!mappedQuad && isLocalIpv4(Number(mappedQuad[1]), Number(mappedQuad[2]));
}

function isLocalHttpHost(host: string) {
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4) return isLocalIpv4(Number(v4[1]), Number(v4[2]));
  if (host.startsWith("[")) return isLocalIpv6(host);
  if (!host || host.startsWith(".") || host.includes("..")) return false;
  if (!host.includes(".")) return true;
  const fqdn = host.endsWith(".") ? host.slice(0, -1) : host;
  return !fqdn.endsWith(".") && (fqdn === "localhost" || localSuffixes.some((s) => fqdn.endsWith(s)));
}

export function validEndpoint(value: string) {
  try {
    const url = new URL(value);
    return (
      /^https?:\/\//.test(value) &&
      !/[{}\\\s?#]/.test(value) &&
      !url.username &&
      !url.password &&
      (url.protocol === "https:" || (url.protocol === "http:" && isLocalHttpHost(url.hostname)))
    );
  } catch {
    return false;
  }
}
