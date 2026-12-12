import { describe, expect, it } from "vitest";
import { pilotTestEnvironment } from "../../scripts/pilot-test-env.mjs";

const stub = "http://127.0.0.1:60001";
const inherited = {
  COSPACE_GROQ_API_KEY: "placeholder",
  COSPACE_TASK_WEBHOOKS: "external subscriptions",
  COSPACE_EMAIL_API_URL: "https://example.invalid",
  COSPACE_EMAIL_API_KEY: "external mail",
  OLLAMA_URL: "https://example.invalid",
  OLLAMA_MODEL: "external",
};
describe("pilot test services", () => {
  it("overrides inherited credentials without touching the calling shell", () => {
    const isolated = pilotTestEnvironment(inherited, stub);
    expect(isolated).toMatchObject({
      COSPACE_GROQ_API_KEY: "",
      COSPACE_TASK_WEBHOOKS: "",
      COSPACE_EMAIL_API_URL: stub + "/emails",
      COSPACE_EMAIL_API_KEY: "local-test-mail",
      OLLAMA_URL: stub,
      OLLAMA_MODEL: "qwen3:14b",
    });
    expect(inherited.COSPACE_GROQ_API_KEY).toBe("placeholder");
  });
  it("keeps the explicit Ollama test override isolated from other providers", () => {
    const modelUrl = "http://127.0.0.1:11434";
    const env = pilotTestEnvironment(
      {
        ...inherited,
        COSPACE_PILOT_TEST_OLLAMA_URL: modelUrl,
        COSPACE_PILOT_TEST_OLLAMA_MODEL: "local",
      },
      stub,
    );
    expect(env).toMatchObject({
      OLLAMA_URL: modelUrl,
      OLLAMA_MODEL: "local",
      COSPACE_GROQ_API_KEY: "",
      COSPACE_TASK_WEBHOOKS: "",
    });
  });
});
