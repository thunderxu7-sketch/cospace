import { afterEach, expect, it, vi } from "vitest";
import {
  configuredEmail,
  deliverEmail,
  emailConfig,
} from "../../server/email-delivery";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const message = {
  id: "test-id",
  to: "member@example.org",
  subject: "登录 CoSpace",
  text: "https://pilot.example.org/#login=example",
};
function configure(endpoint: string, headers: Record<string, string> = {}) {
  vi.stubEnv("COSPACE_EMAIL_API_URL", endpoint);
  vi.stubEnv("COSPACE_EMAIL_FROM", "pilot@example.org");
  vi.stubEnv("COSPACE_EMAIL_API_KEY", "test-key");
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(null, { status: 202, headers }));
  vi.stubGlobal("fetch", send);
  return send;
}

it("sends plain authentication links with MailerSend tracking disabled", async () => {
  const send = configure("https://api.mailersend.com/v1/email", {
    "x-message-id": "queued",
  });
  await deliverEmail(emailConfig(), message);
  const options = send.mock.calls[0][1]!;
  expect(JSON.parse(String(options.body))).toEqual({
    from: { email: "pilot@example.org", name: "CoSpace" },
    to: [{ email: message.to }],
    subject: message.subject,
    text: message.text,
    settings: { track_clicks: false, track_opens: false, track_content: false },
  });
});
it.each([{}, { "x-send-paused": "true", "x-message-id": "queued" }])(
  "reports suppressed or paused MailerSend messages",
  async (headers) => {
    configure(
      "https://api.mailersend.com/v1/email",
      headers as Record<string, string>,
    );
    await expect(deliverEmail(emailConfig(), message)).rejects.toThrow();
  },
);
it("sends a plain authentication link using Brevo's transactional API", async () => {
  const send = configure("https://api.brevo.com/v3/smtp/email");
  send.mockResolvedValueOnce(
    Response.json({ messageId: "<queued@example.org>" }, { status: 201 }),
  );
  await deliverEmail(emailConfig(), message);
  const [url, options] = send.mock.calls[0];
  expect(String(url)).toBe("https://api.brevo.com/v3/smtp/email");
  const headers = new Headers(options?.headers);
  expect(headers.get("api-key")).toBe("test-key");
  expect(headers.has("Authorization")).toBe(false);
  expect(JSON.parse(String(options?.body))).toEqual({
    sender: { email: "pilot@example.org", name: "CoSpace" },
    to: [{ email: message.to }],
    subject: message.subject,
    textContent: message.text,
  });
});

it.each([
  [201, '{"messageId":""}'],
  [201, "{}"],
  [201, "invalid JSON"],
  [403, '{"message":"sender not authorized"}'],
])(
  "rejects Brevo responses without acceptance (%i, %s)",
  async (status, body) => {
    const send = configure("https://api.brevo.com/v3/smtp/email");
    send.mockResolvedValueOnce(new Response(body, { status }));
    await expect(deliverEmail(emailConfig(), message)).rejects.toThrow();
  },
);

it("preserves Resend recipients and idempotency", async () => {
  const send = configure("https://api.resend.com/emails");
  await deliverEmail(emailConfig(), message);
  const options = send.mock.calls[0][1]!;
  expect(new Headers(options.headers).get("Idempotency-Key")).toBe(message.id);
  expect(JSON.parse(String(options.body))).toEqual({
    from: "pilot@example.org",
    to: [message.to],
    subject: message.subject,
    text: message.text,
  });
});

it("shows the recipient limit only for an unapproved MailerSend trial sender", () => {
  configure("https://api.mailersend.com/v1/email");
  expect(emailConfig().testRecipientsOnly).toBe(false);
  vi.stubEnv("COSPACE_EMAIL_FROM", "pilot@test-example.mlsender.net");
  vi.stubEnv("COSPACE_MAILERSEND_APPROVED", "");
  expect(emailConfig().testRecipientsOnly).toBe(true);
  vi.stubEnv("COSPACE_MAILERSEND_APPROVED", "true");
  expect(emailConfig().testRecipientsOnly).toBe(false);
  vi.stubEnv("COSPACE_MAILERSEND_APPROVED", "");
  vi.stubEnv("COSPACE_EMAIL_API_URL", "https://api.brevo.com/v3/smtp/email");
  expect(emailConfig().testRecipientsOnly).toBe(false);
});

it("allows provisioning without mail but rejects an incomplete sender configuration", () => {
  vi.stubEnv("COSPACE_EMAIL_FROM", "");
  vi.stubEnv("COSPACE_EMAIL_API_KEY", "");
  expect(configuredEmail()).toBeNull();
  expect(() => emailConfig()).toThrow();
  vi.stubEnv("COSPACE_EMAIL_API_KEY", "test-key");
  expect(() => configuredEmail()).toThrow();
  vi.stubEnv("COSPACE_EMAIL_FROM", "pilot@example.org");
  expect(configuredEmail()).toEqual(emailConfig());
});
