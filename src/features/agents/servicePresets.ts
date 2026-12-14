import type { AiProtocol, AiService } from "@/bindings";

type Preset = { brand: string; protocol: AiProtocol; url: string; openaiPath?: string };
export const presets: Record<string, Preset> = {
  newApi: { brand: "New API", protocol: "chatCompletions", url: "", openaiPath: "/v1" },
  openai: { brand: "OpenAI", protocol: "responses", url: "https://api.openai.com/v1" },
  anthropic: { brand: "Anthropic", protocol: "anthropic", url: "https://api.anthropic.com" },
  gemini: { brand: "Google Gemini", protocol: "gemini", url: "https://generativelanguage.googleapis.com" },
  deepseek: { brand: "DeepSeek", protocol: "chatCompletions", url: "https://api.deepseek.com/v1" },
  openRouter: { brand: "OpenRouter", protocol: "chatCompletions", url: "https://openrouter.ai/api/v1" },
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
export function validEndpoint(value: string) {
  try {
    const url = new URL(value);
    return (
      /^https?:\/\//.test(value) &&
      !/[{}\\\s?#]/.test(value) &&
      !url.username &&
      !url.password &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}
