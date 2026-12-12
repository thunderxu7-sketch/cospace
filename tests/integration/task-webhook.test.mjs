import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { migrate } from "../../server/migrate.ts";
import {
  databaseRetryDelayMs,
  nextScanDelayMs,
} from "../../server/task-webhook-schedule.ts";

test("webhook scheduler pauses on skipped overdue rows without delaying future deadlines", () => {
  for (const due of [-60_000, -1, 0]) {
    const delay = nextScanDelayMs(due);
    assert.ok(delay >= 250 && delay <= 1000);
  }
  assert.equal(nextScanDelayMs(75), 75);
  assert.equal(nextScanDelayMs(15_000), 15_000);
  assert.equal(nextScanDelayMs(3_600_000), 600_000);
  assert.equal(nextScanDelayMs(null), 600_000);
});

test("webhook scheduler bounds consecutive database retries", () => {
  let delay = 0;
  const retries = Array.from({ length: 8 }, () => {
    delay = databaseRetryDelayMs(delay);
    return delay;
  });
  assert.deepEqual(retries, [250, 500, 1000, 2000, 4000, 5000, 5000, 5000]);
});

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function waitFor(check, description, timeout = 30_000) {
  const end = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await sleep(75);
  } while (Date.now() < end);
  assert.fail("Timed out waiting for " + description);
}

function validSignature(body, headers, secret) {
  const ts = headers["x-cospace-timestamp"];
  const signature = headers["x-cospace-signature"];
  if (
    !/^\d+$/.test(ts) ||
    Math.abs(Date.now() / 1000 - Number(ts)) > 300 ||
    !/^v1=[a-f0-9]{64}$/.test(signature)
  )
    return false;
  const expected = createHmac("sha256", secret)
    .update(ts + ".")
    .update(body)
    .digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex"));
}

test(
  "confirmed tasks survive sender restarts and receiver redelivery within their workspace",
  { timeout: 100_000 },
  async (t) => {
    const connectionString = process.env.COSPACE_PILOT_TEST_DATABASE_URL;
    assert.ok(
      connectionString,
      "Set COSPACE_PILOT_TEST_DATABASE_URL to an empty disposable database",
    );
    const db = new pg.Pool({ connectionString });
    t.after(() => db.end());
    const empty = await db.query(
      "SELECT NOT EXISTS (SELECT FROM pg_tables WHERE schemaname='public') AS ok",
    );
    assert.equal(
      empty.rows[0].ok,
      true,
      "Webhook acceptance requires an empty database",
    );
    await migrate(db);
    const role = "hook_test_" + randomBytes(8).toString("hex");
    const password = randomBytes(32).toString("hex");
    await db.query(
      `CREATE ROLE ${role} LOGIN NOINHERIT PASSWORD '${password}'`,
    );
    const grants = await readFile(
      new URL("../../deploy/grant-runtime.sql", import.meta.url),
      "utf8",
    );
    const grantRuntime = () =>
      db.query(grants.replaceAll(':"runtime_role"', role));
    await grantRuntime();
    const runtime = new URL(connectionString);
    runtime.username = role;
    runtime.password = password;

    const teams = ["A", "B"].map((name) => ({
      name,
      workspaceId: randomUUID(),
      owner: randomUUID(),
      doc: randomUUID(),
      run: randomUUID(),
      token: randomBytes(32).toString("base64url"),
      secret: randomBytes(32).toString("hex"),
    }));
    const [alpha, beta] = teams;
    await db.query(
      "CREATE TABLE receiver_tasks (receiver text, event_id uuid, task_id uuid NOT NULL, title text NOT NULL, PRIMARY KEY(receiver,event_id))",
    );
    for (const team of teams) {
      await db.query("INSERT INTO workspaces(id,name) VALUES($1,$2)", [
        team.workspaceId,
        team.name,
      ]);
      await db.query(
        "INSERT INTO users(id,name,color,role) VALUES($1,$2,'green','editor')",
        [team.owner, team.name],
      );
      await db.query(
        "INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'owner')",
        [team.workspaceId, team.owner],
      );
      await db.query(
        "INSERT INTO sessions(token,user_id,workspace_id,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [
          createHash("sha256").update(team.token).digest("hex"),
          team.owner,
          team.workspaceId,
        ],
      );
      await db.query(
        "INSERT INTO documents(id,workspace_id,title,revision) VALUES($1,$2,'Meeting',1)",
        [team.doc, team.workspaceId],
      );
      const proposal = {
        type: "create_tasks",
        documentId: team.doc,
        documentRevision: 1,
        tasks: [
          {
            title: "Draft",
            evidence: "Review the release",
            assignee: null,
            due_at: null,
          },
        ],
      };
      await db.query(
        "INSERT INTO runs(id,user_id,workspace_id,mode,status,proposal) VALUES($1,$2,$3,'tasks','ready',$4)",
        [team.run, team.owner, team.workspaceId, proposal],
      );
    }
    const calls = { A: [], B: [] };
    const secondFailure = Promise.withResolvers();
    const retryAfter = 7;
    const firstBetaAck = Promise.withResolvers();
    const receiver = createServer(async (req, res) => {
      try {
        const team = teams.find((team) => req.url === "/" + team.name);
        assert.ok(team);
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const call = { body, headers: req.headers, status: null };
        calls[team.name].push(call);
        if (!validSignature(body, req.headers, team.secret)) {
          call.status = 401;
          res.writeHead(401).end();
          return;
        }
        const event = JSON.parse(body);
        assert.equal(event.workspaceId, team.workspaceId);
        assert.equal(event.type, "task.confirmed");
        if (team === alpha && calls.A.length <= 2) {
          if (calls.A.length === 2) {
            await secondFailure.promise;
            res.setHeader("Retry-After", String(retryAfter));
          }
          call.status = 503;
          res.writeHead(503).end();
          return;
        }
        const { rowCount } = await db.query(
          "INSERT INTO receiver_tasks(receiver,event_id,task_id,title) VALUES($1,$2,$3,$4) ON CONFLICT (receiver,event_id) DO NOTHING",
          [team.name, event.id, event.task.id, event.task.title],
        );
        call.inserted = rowCount;
        // Keep the third response open until the test kills the sender after this commit.
        if (team === alpha && calls.A.length === 3) return;
        if (team === beta && calls.B.length === 1) await firstBetaAck.promise;
        call.status = 204;
        res.writeHead(204).end();
      } catch (error) {
        res.writeHead(500).end();
        t.diagnostic(String(error));
      }
    });
    const receiverOrigin = "http://127.0.0.1:" + (await listen(receiver));
    const ports = [createServer(), createServer()];
    const [api, collab] = await Promise.all(ports.map(listen));
    await Promise.all(
      ports.map((s) => new Promise((resolve) => s.close(resolve))),
    );
    const origin = "http://127.0.0.1:" + api;
    const env = {
      PATH: process.env.PATH,
      DATABASE_URL: runtime.href,
      COSPACE_MODE: "pilot",
      APP_ORIGIN: origin,
      COSPACE_API_PORT: String(api),
      COSPACE_COLLAB_PORT: String(collab),
      COSPACE_TASK_WEBHOOKS: JSON.stringify(
        teams.map(({ name, workspaceId, secret }) => ({
          workspaceId,
          secret,
          url: receiverOrigin + "/" + name,
        })),
      ),
    };
    let child;
    let exited;
    let stderr;
    function launch(overrides) {
      stderr = "";
      child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
        env: { ...env, ...overrides },
        stdio: ["ignore", "ignore", "pipe"],
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
      exited = once(child, "close");
    }
    async function start(overrides) {
      launch(overrides);
      await waitFor(async () => {
        assert.equal(child.exitCode, null, "API exited during startup");
        return fetch(origin + "/api/ready")
          .then((r) => r.ok)
          .catch(() => false);
      }, "pilot API");
      return child.pid;
    }
    async function expectMissingGrants(permissions) {
      launch();
      await waitFor(
        () => child.exitCode !== null,
        "pilot startup rejection for missing grants",
        10_000,
      );
      const [code] = await exited;
      assert.equal(code, 1);
      const missing = Array.from(
        stderr.matchAll(/public\.task_webhook_outbox ([A-Z]+)/g),
        (match) => match[1],
      );
      assert.deepEqual(missing.sort(), permissions.toSorted());
      assert.match(stderr, /deploy\/grant-runtime\.sql/);
      assert.ok(!stderr.includes(password) && !stderr.includes(alpha.secret));
    }
    async function stop(signal) {
      if (child && child.exitCode === null && child.signalCode === null)
        child.kill(signal);
      if (exited) await exited;
    }
    const apply = (team, run = team.run, title = "Approved " + team.name) =>
      fetch(origin + "/api/runs/" + run + "/apply", {
        method: "POST",
        headers: {
          origin,
          cookie: "cs_session=" + team.token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          tasks: [{ index: 0, title, assignee: team.owner, due_at: null }],
        }),
      });
    async function outbox(team) {
      return (
        await db.query(
          "SELECT *, now() AS observed_at FROM task_webhook_outbox WHERE workspace_id=$1",
          [team.workspaceId],
        )
      ).rows;
    }

    try {
      // Migration 006 is present but the runtime login still has its old grants.
      await db.query(`REVOKE ALL ON task_webhook_outbox FROM ${role}`);
      // Bootstrap, outbound email and document deletion are not used by this API.
      await db.query(`REVOKE INSERT ON workspaces, email_links FROM ${role}`);
      await db.query(`REVOKE DELETE ON documents FROM ${role}`);
      for (const config of [undefined, "[]"]) {
        await start({ COSPACE_TASK_WEBHOOKS: config });
        await stop("SIGTERM");
      }
      await expectMissingGrants(["SELECT", "INSERT", "UPDATE"]);
      await db.query(`GRANT SELECT, INSERT ON task_webhook_outbox TO ${role}`);
      await expectMissingGrants(["UPDATE"]);
      await grantRuntime();

      // Limit server-side eviction to this sender's disposable connections.
      const idleRuntime = new URL(runtime);
      idleRuntime.searchParams.set("options", "-c idle_session_timeout=750ms");
      const firstPid = await start({ DATABASE_URL: idleRuntime.href });
      assert.equal((await apply(beta, alpha.run)).status, 404);
      // Force just the outbox insert to fail after the task insert, then retry the same run.
      await db.query(
        "ALTER TABLE task_webhook_outbox ADD CHECK ((body::jsonb #>> '{task,title}') <> 'Test rollback')",
      );
      assert.equal(
        (await apply(alpha, alpha.run, "Test rollback")).status,
        500,
      );
      assert.equal(
        (await db.query("SELECT id FROM tasks WHERE source=$1", [alpha.run]))
          .rowCount,
        0,
      );
      assert.equal((await outbox(alpha)).length, 0);
      const responses = await Promise.all([apply(alpha), apply(alpha)]);
      const receipts = [];
      for (const response of responses) {
        assert.equal(response.status, 200);
        receipts.push(await response.json());
      }
      assert.deepEqual(receipts[0], receipts[1]);
      assert.equal(receipts[0].result.taskIds.length, 1);
      const taskId = receipts[0].result.taskIds[0];
      await waitFor(() => {
        assert.equal(child.exitCode, null, "idle disconnect killed the API");
        return calls.A[1];
      }, "second attempt waiting at receiver");
      // The sender has committed its lease and returned the connection. Let
      // PostgreSQL close every idle connection while this response is on hold.
      await waitFor(
        async () => {
          assert.equal(child.exitCode, null, "idle disconnect killed the API");
          const sessions = await db.query(
            "SELECT 1 FROM pg_stat_activity WHERE usename=$1",
            [role],
          );
          return sessions.rowCount === 0 && stderr.includes("57P05");
        },
        "server-side idle disconnect during delivery",
        3000,
      );
      assert.ok(!stderr.includes(password) && !stderr.includes(alpha.secret));
      assert.equal((await fetch(origin + "/api/ready")).status, 200);
      assert.equal(child.pid, firstPid);

      const [pending] = await outbox(alpha);
      assert.equal(calls.A[1].status, null);
      assert.equal(pending.attempts, 2);
      assert.equal(pending.last_http_status, 503); // Left over from attempt one.
      assert.equal(pending.delivered_at, null);
      // Use the database clock on both sides of the response. The second
      // Retry-After must replace the lease, not just retain the first status.
      async function persistedSecondFailure() {
        const [row] = await outbox(alpha);
        return (
          row?.event_id === pending.event_id &&
          row.attempts === 2 &&
          row.last_http_status === 503 &&
          !row.delivered_at &&
          row.next_attempt_at < pending.next_attempt_at &&
          row.next_attempt_at.getTime() >=
            pending.observed_at.getTime() + retryAfter * 1000 &&
          row.next_attempt_at.getTime() <=
            row.observed_at.getTime() + retryAfter * 1000 &&
          row
        );
      }
      assert.equal(await persistedSecondFailure(), false);
      secondFailure.resolve();
      const failed = await waitFor(
        persistedSecondFailure,
        "second 503 and its Retry-After replacing the lease",
      );
      assert.deepEqual(
        calls.A.map((c) => c.status),
        [503, 503],
      );
      await stop("SIGKILL");
      const secondPid = await start();
      assert.notEqual(firstPid, secondPid);
      await waitFor(
        () => calls.A[2]?.inserted === 1,
        "receiver commit before acknowledgement",
      );
      await stop("SIGKILL");
      const thirdPid = await start();
      assert.notEqual(secondPid, thirdPid);
      const [done] = await waitFor(async () => {
        const rows = await outbox(alpha);
        return rows[0]?.delivered_at && rows;
      }, "lease recovery and acknowledgement");
      assert.equal(done.attempts, 4);
      assert.equal(done.last_http_status, 204);
      assert.equal(done.event_id, failed.event_id);
      assert.deepEqual(
        calls.A.map((c) => c.status),
        [503, 503, null, 204],
      );
      assert.deepEqual(
        calls.A.slice(2).map((c) => c.inserted),
        [1, 0],
      );
      assert.equal(new Set(calls.A.map((c) => c.body.toString())).size, 1);
      assert.ok(
        calls.A.every((c) => validSignature(c.body, c.headers, alpha.secret)),
      );
      const wire = JSON.parse(calls.A[0].body);
      assert.equal(wire.id, done.event_id);
      assert.equal(wire.runId, alpha.run);
      assert.deepEqual(wire.task, {
        id: taskId,
        title: "Approved A",
        assignee: alpha.owner,
        due_at: null,
      });
      assert.equal((await outbox(alpha)).length, 1);
      assert.equal(
        (await db.query("SELECT id FROM tasks WHERE source=$1", [alpha.run]))
          .rowCount,
        1,
      );
      assert.equal(
        (
          await db.query(
            "SELECT * FROM receiver_tasks WHERE receiver='A' AND event_id=$1 AND task_id=$2",
            [wire.id, taskId],
          )
        ).rowCount,
        1,
      );
      assert.equal(calls.B.length, 0);
      assert.equal((await outbox(beta)).length, 0);
      // Hold B's first row after the receiver committed but before the 204.
      // A second run in the SAME workspace must progress behind this lock.
      assert.equal((await apply(beta)).status, 200);
      await waitFor(
        () => calls.B[0]?.inserted === 1,
        "B's first receiver commit",
      );
      const locked = JSON.parse(calls.B[0].body);
      assert.equal(locked.runId, beta.run);
      const followup = randomUUID();
      const blocker = await db.connect();
      try {
        await blocker.query("BEGIN");
        const {
          rows: [claim],
        } = await blocker.query(
          "SELECT attempts, delivered_at, pg_backend_pid() AS locker FROM task_webhook_outbox WHERE event_id=$1 FOR UPDATE",
          [locked.id],
        );
        assert.equal(claim.attempts, 1);
        assert.equal(claim.delivered_at, null);
        assert.equal(calls.B[0].status, null);
        firstBetaAck.resolve();
        await waitFor(
          async () => {
            const { rowCount } = await db.query(
              "SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND $2=ANY(pg_blocking_pids(pid))",
              [role, claim.locker],
            );
            return rowCount === 1;
          },
          "first acknowledgement waiting for the test row lock",
          3000,
        );
        await db.query(
          `INSERT INTO runs(id,user_id,workspace_id,mode,status,proposal)
           SELECT $1,user_id,workspace_id,mode,'ready',proposal FROM runs WHERE id=$2`,
          [followup, beta.run],
        );
        const response = await apply(beta, followup, "Follow-up");
        assert.equal(response.status, 200);
        const [followupTask] = (await response.json()).result.taskIds;
        const later = await waitFor(
          async () =>
            (await outbox(beta)).find(
              (row) => row.task_id === followupTask && row.delivered_at,
            ),
          "same-workspace acknowledgement while the first row remains locked",
          8000,
        );
        assert.equal(later.attempts, 1);
        assert.equal(later.last_http_status, 204);
        assert.equal(JSON.parse(calls.B[1].body).runId, followup);
        // Let the lease expire under the lock. SKIP LOCKED must not lose the
        // overdue event when the only remaining pending row cannot be claimed.
        await waitFor(
          async () =>
            (await outbox(beta)).some(
              (row) =>
                row.event_id === locked.id &&
                row.next_attempt_at <= row.observed_at,
            ),
          "locked lease to expire",
          20_000,
        );
        assert.equal(calls.B.length, 2);
      } finally {
        await blocker.query("ROLLBACK");
        blocker.release();
      }
      const recovered = await waitFor(
        async () =>
          (await outbox(beta)).find(
            (row) => row.event_id === locked.id && row.delivered_at,
          ),
        "automatic redelivery after releasing the acknowledgement lock",
        5000,
      );
      assert.equal(recovered.attempts, 2);
      assert.equal(recovered.last_http_status, 204);
      assert.deepEqual(
        calls.B.map((call) => call.inserted),
        [1, 1, 0],
      );
      assert.deepEqual(calls.B[2].body, calls.B[0].body);
      assert.equal(
        (
          await db.query(
            "SELECT * FROM receiver_tasks WHERE receiver='B' AND event_id=$1",
            [wire.id],
          )
        ).rowCount,
        0,
      );
      const bad = await fetch(receiverOrigin + "/A", {
        method: "POST",
        headers: {
          "X-CoSpace-Timestamp": calls.A[0].headers["x-cospace-timestamp"],
          "X-CoSpace-Signature": calls.A[0].headers["x-cospace-signature"],
        },
        body: Buffer.concat([calls.A[0].body, Buffer.from(" ")]),
      });
      assert.equal(bad.status, 401);
      t.diagnostic(
        JSON.stringify({
          senderPids: [firstPid, secondPid, thirdPid],
          eventId: wire.id,
          taskId,
          delivery: [503, 503, "committed without acknowledgement", 204],
          validSignatures: 4,
          receiverInserts: [1, 0],
          alphaEventsAtBeta: 0,
          betaControl: 204,
          betaReceiverInserts: calls.B.map((call) => call.inserted),
          modifiedBody: bad.status,
        }),
      );
    } finally {
      secondFailure.resolve();
      firstBetaAck.resolve();
      await stop("SIGTERM");
      receiver.closeAllConnections();
      await new Promise((resolve) => receiver.close(resolve));
      await db.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    }
  },
);
