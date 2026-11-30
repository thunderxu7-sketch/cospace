import { z } from "zod";

export function emailConfig() {
  const apiKey = process.env.COSPACE_EMAIL_API_KEY;
  const from = process.env.COSPACE_EMAIL_FROM;
  const endpoint = new URL(
    process.env.COSPACE_EMAIL_API_URL || "https://api.resend.com/emails",
  );
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
  if (
    !apiKey ||
    !from ||
    (endpoint.protocol !== "https:" &&
      !(local && endpoint.protocol === "http:"))
  )
    throw new Error(
      "Pilot mode requires COSPACE_EMAIL_API_KEY, COSPACE_EMAIL_FROM and an HTTPS email endpoint.",
    );
  const namedSender =
    endpoint.origin === "https://api.mailersend.com" ||
    endpoint.origin === "https://api.brevo.com";
  const sender = namedSender
    ? { email: z.email().parse(from.trim()), name: "CoSpace" }
    : from;
  const testRecipientsOnly =
    endpoint.origin === "https://api.mailersend.com" &&
    typeof sender !== "string" &&
    /@(?:test|trial)-[a-z0-9-]+\.mlsender\.net$/i.test(sender.email) &&
    process.env.COSPACE_MAILERSEND_APPROVED !== "true";
  return { apiKey, sender, endpoint, testRecipientsOnly };
}

export function configuredEmail() {
  if (!process.env.COSPACE_EMAIL_API_KEY && !process.env.COSPACE_EMAIL_FROM)
    return null;
  return emailConfig();
}

type Message = { id: string; to: string; subject: string; text: string };

export async function deliverEmail(
  { apiKey, sender, endpoint }: ReturnType<typeof emailConfig>,
  { id, to, subject, text }: Message,
) {
  const headers = new Headers({ "Content-Type": "application/json" });
  let body;
  switch (endpoint.origin) {
    case "https://api.brevo.com":
      headers.set("api-key", apiKey);
      body = { sender, to: [{ email: to }], subject, textContent: text };
      break;
    case "https://api.mailersend.com":
      headers.set("Authorization", "Bearer " + apiKey);
      body = {
        from: sender,
        to: [{ email: to }],
        subject,
        text,
        settings: {
          track_clicks: false,
          track_opens: false,
          track_content: false,
        },
      };
      break;
    default:
      headers.set("Authorization", "Bearer " + apiKey);
      headers.set("Idempotency-Key", id);
      body = { from: sender, to: [to], subject, text };
  }
  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers,
    body: JSON.stringify(body),
  });
  if (!response.ok)
    throw new Error("Email provider did not accept the message for sending");
  if (endpoint.origin === "https://api.brevo.com") {
    const receipt = z
      .object({ messageId: z.string().trim().min(1) })
      .safeParse(await response.json().catch(() => null));
    if (!receipt.success) throw new Error("Brevo returned no message ID");
  }
  if (
    endpoint.origin === "https://api.mailersend.com" &&
    (!response.headers.get("x-message-id") ||
      response.headers.get("x-send-paused") === "true")
  )
    throw new Error("MailerSend did not queue the message");
}
