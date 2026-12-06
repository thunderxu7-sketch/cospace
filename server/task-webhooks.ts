import { createHash, createHmac, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { PoolClient } from "pg";
import { z } from "zod";
import { workspaceSql } from "./db";

const destinationSchema = z.array(
  z.object({
    workspaceId: z.string().min(1),
    url: z.url(),
    secret: z.string().min(32),
  }),
);
type Destination = z.infer<typeof destinationSchema>[number] & { key: string };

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

const destinations = loadDestinations();

export async function enqueueConfirmedTask(
  db: PoolClient,
  workspaceId: string,
  runId: string,
  task: {
    id: string;
    title: string;
    assignee: string | null;
    due_at: string | null;
  },
) {
  const destination = destinations.get(workspaceId);
  if (!destination) return;
  const id = randomUUID();
  const body = JSON.stringify({
    id,
    type: "task.confirmed",
    workspaceId,
    runId,
    task,
  });
  await db.query(
    `INSERT INTO task_webhook_outbox(event_id,workspace_id,task_id,destination_key,body)
     VALUES ($1,$2,$3,$4,$5)`,
    [id, workspaceId, task.id, destination.key, body],
  );
}

async function deliverNext(destination: Destination) {
  const { workspaceId, key } = destination;
  // Commit the claim before the HTTP request. An interrupted sender leaves a 15s lease.
  const [row] = await workspaceSql<{
    event_id: string;
    body: string;
    attempts: number;
  }>(
    workspaceId,
    `WITH due AS (
       SELECT event_id FROM task_webhook_outbox
       WHERE workspace_id=$1 AND destination_key=$2 AND delivered_at IS NULL AND next_attempt_at<=now()
       ORDER BY next_attempt_at,event_id LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE task_webhook_outbox o SET attempts=o.attempts+1, next_attempt_at=now()+interval '15 seconds'
     FROM due WHERE o.event_id=due.event_id RETURNING o.event_id,o.body,o.attempts`,
    [workspaceId, key],
  );
  if (!row) {
    const [next] = await workspaceSql<{ ms: number | null }>(
      workspaceId,
      `SELECT ceil(extract(epoch FROM min(next_attempt_at) - now()) * 1000)::double precision AS ms
       FROM task_webhook_outbox
       WHERE workspace_id=$1 AND destination_key=$2 AND delivered_at IS NULL`,
      [workspaceId, key],
    );
    // Rescan occasionally for commits made by another instance during deployment.
    return Math.max(0, Math.min(next.ms ?? 600_000, 600_000));
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", destination.secret)
    .update(timestamp + ".")
    .update(row.body)
    .digest("hex");
  let status: number | null = null;
  let retryAfterSeconds = 0;
  try {
    const response = await fetch(destination.url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        "Content-Type": "application/json",
        "X-CoSpace-Timestamp": timestamp,
        "X-CoSpace-Signature": "v1=" + signature,
      },
      body: row.body,
    });
    status = response.status;
    const hint = response.headers.get("retry-after");
    if (hint && (status === 429 || status === 503)) {
      const seconds = /^\d+$/.test(hint)
        ? Number(hint)
        : (Date.parse(hint) - Date.now()) / 1000;
      if (Number.isFinite(seconds)) retryAfterSeconds = Math.ceil(seconds);
    }
    await response.body?.cancel();
  } catch {
    // The receiver may already have committed the event when its response is lost.
  }
  const delivered = status !== null && status >= 200 && status < 300;
  const delaySeconds = Math.min(
    3600,
    Math.max(retryAfterSeconds, 2 ** Math.min(12, row.attempts)),
  );
  await workspaceSql(
    workspaceId,
    `UPDATE task_webhook_outbox SET last_http_status=$3,
       delivered_at=CASE WHEN $4 THEN now() END, next_attempt_at=now()+$5*interval '1 second'
     WHERE event_id=$1 AND attempts=$2 AND delivered_at IS NULL`,
    [row.event_id, row.attempts, status, delivered, delaySeconds],
  );
  return 0;
}

export function startTaskWebhooks(onError: (workspaceId: string) => void) {
  let stopping = false;
  const waits = new Map<string, AbortController>();
  async function send(destination: Destination) {
    while (!stopping) {
      // Install before checking the queue so a concurrent commit cannot miss its wakeup.
      const wakeup = new AbortController();
      waits.set(destination.workspaceId, wakeup);
      let delay = 5000;
      try {
        delay = await deliverNext(destination);
      } catch {
        onError(destination.workspaceId);
      }
      if (delay > 0) {
        await sleep(delay, undefined, { signal: wakeup.signal }).catch(
          () => {},
        );
      }
    }
  }
  const workers = Promise.all(Array.from(destinations.values(), send));
  return {
    wake(workspaceId: string) {
      waits.get(workspaceId)?.abort();
    },
    async stop() {
      stopping = true;
      for (const wait of waits.values()) wait.abort();
      await workers;
    },
  };
}
