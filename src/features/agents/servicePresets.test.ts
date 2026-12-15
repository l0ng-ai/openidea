import { expect, it } from "vitest";
import { newService, parseNewApi } from "./servicePresets";

it("imports only New API channel connections and adds the OpenAI prefix once", () => {
  const connection = { _type: "newapi_channel_conn", key: "example-only", url: "https://example.org/api/v1/" };
  expect(parseNewApi(JSON.stringify(connection))).toEqual({
    baseUrl: "https://example.org/api",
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

it("starts local model services without a key", () => {
  for (const preset of ["ollama", "lmStudio", "vllm"]) {
    const service = newService(preset, "Local");
    expect(service.baseUrl).toMatch(/^http:\/\/localhost:\d+\/v1$/);
    expect(service.openaiPath).toBe("");
    expect(service.hasKey).toBe(false);
  }
});
