export function pilotTestEnvironment(parent, providerOrigin) {
  return {
    ...parent,
    // Explicit empty values also prevent Node or Next from filling in
    // production credentials from a developer's .env.local.
    COSPACE_GROQ_API_KEY: "",
    COSPACE_GROQ_MODEL: "",
    COSPACE_TASK_WEBHOOKS: "",
    COSPACE_EMAIL_API_URL: providerOrigin + "/emails",
    COSPACE_EMAIL_API_KEY: "local-test-mail",
    COSPACE_EMAIL_FROM: "CoSpace <noreply@example.test>",
    OLLAMA_URL: parent.COSPACE_PILOT_TEST_OLLAMA_URL || providerOrigin,
    OLLAMA_MODEL: parent.COSPACE_PILOT_TEST_OLLAMA_MODEL || "qwen3:14b",
  };
}
