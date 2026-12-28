import { expect, it } from "vitest";
import { newService, parseNewApi, validEndpoint } from "./servicePresets";

it("imports only New API channel connections and adds the OpenAI prefix once", () => {
  const connection = { _type: "newapi_channel_conn", key: "example-only", url: "https://example.org/api/v1/" };
  expect(parseNewApi(JSON.stringify(connection))).toEqual({
    baseUrl: "https://example.org/api",
    apiKey: connection.key,
  });
  expect(parseNewApi(JSON.stringify({ ...connection, url: "http://192.168.1.100:3000/v1/" }))).toEqual({
    baseUrl: "http://192.168.1.100:3000",
    apiKey: connection.key,
  });
  expect(newService("newApi", "Team")).toMatchObject({
    openaiPath: "/v1",
    geminiPath: "",
    anthropicPath: "",
    models: [],
    apiKey: null,
  });
  for (const patch of [
    { _type: "other" },
    { key: "" },
    { url: "http://external.example" },
    { url: "https://name@example.org" },
  ]) {
    expect(parseNewApi(JSON.stringify({ ...connection, ...patch }))).toBeNull();
  }
  expect(parseNewApi("{")).toBeNull();
});

it("accepts plain HTTP for loopback and LAN hosts and rejects public or malformed HTTP hosts", () => {
  for (const url of [
    "https://api.openai.com/v1",
    "http://localhost:11434/v1",
    "http://LOCALHOST:11434/v1",
    "http://localhost.:11434/v1",
    "http://ollama.localhost:11434/v1",
    "http://127.0.0.1:8000/v1",
    "http://127.0.1.1:8000/v1",
    "http://10.0.0.5:8000/v1",
    "http://172.16.0.1:8000/v1",
    "http://172.31.255.254:8000/v1",
    "http://192.168.1.100:8000/v1",
    "http://100.64.0.1:8000/v1",
    "http://100.127.255.254:8000/v1",
    "http://[::1]:8000/v1",
    "http://[fc00::1]:8000/v1",
    "http://[fd12:3456::1]:8000/v1",
    "http://[::ffff:127.0.0.1]:8000/v1",
    "http://[::ffff:192.168.1.100]:8000/v1",
    "http://[::ffff:100.64.1.2]:8000/v1",
    "http://mac-studio.local:11434/v1",
    "http://mac-studio.local.:11434/v1",
    "http://host.docker.internal:11434/v1",
    "http://gpu.home.arpa:8000/v1",
    "http://gpu.lan:8000/v1",
    "http://server.localdomain:8000/v1",
    "http://ollama:11434/v1",
    "http://gpu-server:8000/v1",
  ]) {
    expect(validEndpoint(url), url).toBe(true);
  }
  for (const url of [
    "http://external.example",
    "http://localhost.example.com:8000/v1",
    "http://192.168.1.100.nip.io:8000/v1",
    "http://8.8.8.8:8000/v1",
    "http://0.0.0.0:8000/v1",
    "http://169.254.169.254/latest",
    "http://172.15.255.255:8000/v1",
    "http://172.32.0.1:8000/v1",
    "http://192.169.1.100:8000/v1",
    "http://100.63.255.255:8000/v1",
    "http://100.128.0.1:8000/v1",
    "http://[::]:8000/v1",
    "http://[fc::1]:8000/v1",
    "http://[fe80::1]:8000/v1",
    "http://[2001:db8::1]:8000/v1",
    "http://[::ffff:8.8.8.8]:8000/v1",
    "http://[::ffff:169.254.169.254]:8000/v1",
    "http://[::ffff:0.0.0.0]:8000/v1",
    "http://.:8000/v1",
    "http://..:8000/v1",
    "http://.local:8000/v1",
    "http://a..local:8000/v1",
    "http://com.:8000/v1",
    "http://user:pass@192.168.1.100:8000/v1",
    "http://192.168.1.100:8000/v1?x=1",
    "http://192.168.1.100:8000/v1#frag",
  ]) {
    expect(validEndpoint(url), url).toBe(false);
  }
});

it("starts TrustedRouter at its OpenAI-compatible address without a key", () => {
  const service = newService("trustedRouter", "TrustedRouter");
  expect(service).toMatchObject({
    preset: "trustedRouter",
    protocol: "chatCompletions",
    baseUrl: "https://api.trustedrouter.com/v1",
    models: [],
    apiKey: null,
  });
  expect(validEndpoint(service.baseUrl)).toBe(true);
});

it("starts local model services without a key", () => {
  for (const preset of ["ollama", "lmStudio", "vllm"]) {
    const service = newService(preset, "Local");
    expect(service.baseUrl).toMatch(/^http:\/\/localhost:\d+\/v1$/);
    expect(service.openaiPath).toBe("");
    expect(service.hasKey).toBe(false);
  }
});
