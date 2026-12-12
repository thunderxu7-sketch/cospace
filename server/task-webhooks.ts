import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { PoolClient } from "pg";
import { workspaceSql } from "./db";
import {
  taskWebhookDestinations,
  type Destination,
} from "./task-webhook-config";
import { databaseRetryDelayMs, nextScanDelayMs } from "./task-webhook-schedule";

const destinations = taskWebhookDestinations();
const deliveryTimeouts = { lockMs: 750, statementMs: 3000 };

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
    deliveryTimeouts,
  );
  if (!row) {
    const [next] = await workspaceSql<{ ms: number | null }>(
      workspaceId,
      `SELECT ceil(extract(epoch FROM min(next_attempt_at) - now()) * 1000)::double precision AS ms
       FROM task_webhook_outbox
       WHERE workspace_id=$1 AND destination_key=$2 AND delivered_at IS NULL`,
      [workspaceId, key],
      deliveryTimeouts,
    );
    return nextScanDelayMs(next.ms);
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
    deliveryTimeouts,
  );
  return 0;
}

export function startTaskWebhooks(onError: (workspaceId: string) => void) {
  const shutdown = new AbortController();
  const waits = new Map<string, AbortController>();
  async function send(destination: Destination) {
    let retryMs = 0;
    while (!shutdown.signal.aborted) {
      // Install before checking the queue so a concurrent commit cannot miss its wakeup.
      const wakeup = new AbortController();
      waits.set(destination.workspaceId, wakeup);
      let signal = wakeup.signal;
      let delay: number;
      try {
        delay = await deliverNext(destination);
        retryMs = 0;
      } catch {
        onError(destination.workspaceId);
        // The lease recovers a lost acknowledgement. Retry the queue, even if
        // new commits keep arriving, without letting them cancel error backoff.
        retryMs = databaseRetryDelayMs(retryMs);
        delay = retryMs;
        signal = shutdown.signal;
      }
      if (delay > 0) {
        await sleep(delay, undefined, { signal }).catch(() => {});
      }
    }
  }
  const workers = Promise.all(Array.from(destinations.values(), send));
  return {
    wake(workspaceId: string) {
      waits.get(workspaceId)?.abort();
    },
    async stop() {
      shutdown.abort();
      for (const wait of waits.values()) wait.abort();
      await workers;
    },
  };
}
