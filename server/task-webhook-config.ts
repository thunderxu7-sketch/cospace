import { createHash } from "node:crypto";
import { z } from "zod";

const destinationSchema = z.array(
  z.object({
    workspaceId: z.string().min(1),
    url: z.url(),
    secret: z.string().min(32),
  }),
);
export type Destination = z.infer<typeof destinationSchema>[number] & {
  key: string;
};

function loadDestinations() {
  const destinations = new Map<string, Destination>();
  const config = process.env.COSPACE_TASK_WEBHOOKS;
  if (!config) return destinations;
  try {
    for (const item of destinationSchema.parse(JSON.parse(config))) {
      const url = new URL(item.url);
      const localHttp =
        url.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
      if (
        (!localHttp && url.protocol !== "https:") ||
        url.username ||
        url.password ||
        url.hash ||
        destinations.has(item.workspaceId)
      )
        throw new Error();
      destinations.set(item.workspaceId, {
        ...item,
        url: url.href,
        key: createHash("sha256").update(url.href).digest("hex"),
      });
    }
  } catch {
    throw new Error("Invalid COSPACE_TASK_WEBHOOKS configuration.");
  }
  return destinations;
}

// Startup checks and delivery must agree, without loading secrets in migration scripts.
let configured: ReadonlyMap<string, Destination> | undefined;
export function taskWebhookDestinations() {
  return (configured ??= loadDestinations());
}
