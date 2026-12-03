import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import pg from "pg";
import { migrate, requireMigrations } from "../../server/migrate.ts";
import { readMetrics, toPrometheusMetrics } from "../../server/ai-telemetry.ts";

test("upgrade from 004 preserves existing runs and scopes metrics by workspace and date", async () => {
  const connectionString = process.env.COSPACE_TEST_DATABASE_URL;
  assert.ok(
    connectionString,
    "Set COSPACE_TEST_DATABASE_URL to a test database",
  );
  const schema = "ai_review_" + randomBytes(8).toString("hex");
  const admin = new pg.Pool({ connectionString });
  const db = new pg.Pool({
    connectionString,
    options: "-c search_path=" + schema,
  });
  try {
    await admin.query("CREATE SCHEMA " + schema);
    await db.query("CREATE TABLE schema_migrations(version text PRIMARY KEY)");
    for (const version of [
      "001-demo-schema.sql",
      "002-workspaces.sql",
      "003-workspace-rls.sql",
      "004-workspace-budgets.sql",
    ]) {
      await db.query(
        await readFile(
          new URL("../../server/migrations/" + version, import.meta.url),
          "utf8",
        ),
      );
      await db.query("INSERT INTO schema_migrations VALUES ($1)", [version]);
    }
    const oldId = randomUUID();
    await db.query(
      "INSERT INTO runs(id,mode,status,output) VALUES($1,'tasks','applied','original')",
      [oldId],
    );
    await assert.rejects(requireMigrations(db), /out of date/);
    await Promise.all([migrate(db), migrate(db)]);
    await requireMigrations(db);
    assert.equal(
      (
        await db.query(
          "SELECT version FROM schema_migrations WHERE version='005-ai-telemetry.sql'",
        )
      ).rowCount,
      1,
    );
    assert.ok(
      (
        await db.query(
          "SELECT to_regclass('runs_workspace_created_at_idx') AS idx",
        )
      ).rows[0].idx,
    );
    const legacy = (await db.query("SELECT * FROM runs WHERE id=$1", [oldId]))
      .rows[0];
    assert.equal(legacy.output, "original");
    for (const field of [
      "provider",
      "model",
      "ttft_ms",
      "latency_ms",
      "prompt_tokens",
      "completion_tokens",
      "estimated_cost_usd",
      "retry_count",
    ])
      assert.equal(legacy[field], null, field);
    await db.query("INSERT INTO workspaces(id,name) VALUES('other','Other')");
    await db.query(`INSERT INTO runs(id,workspace_id,mode,status,provider,latency_ms,ttft_ms,prompt_tokens,completion_tokens,estimated_cost_usd,retry_count,created_at) VALUES
      (gen_random_uuid(),'demo','tasks','undone','Groq',900,NULL,70,30,0.00002,2,now()),
      (gen_random_uuid(),'demo','tasks','rejected','Ollama',1500,100,12,8,0,0,now()),
      (gen_random_uuid(),'demo','summary','failed','Groq',3000,NULL,10,0,0.0000017,1,now()),
      (gen_random_uuid(),'other','tasks','ready','Ollama',30,8,18,10,0,0,now()),
      (gen_random_uuid(),'demo','tasks','failed','Groq',600,NULL,10,0,0.0000017,1,now()-interval '8 days')`);
    const metrics = await readMetrics(db, "demo", 7);
    const { summary, byProvider, byMode } = metrics;
    assert.equal(summary.totalRuns, 4);
    assert.equal(summary.acceptRate, 0.6667);
    assert.equal(summary.undoRate, 0.5);
    assert.equal(summary.errorRate, 0.25);
    assert.equal(summary.totalEstimatedCostUsd, null);
    assert.equal(summary.costedRuns, 3);
    assert.ok(Math.abs(summary.knownEstimatedCostUsd - 0.0000217) < 1e-12);
    assert.equal(summary.totalRetries, null);
    assert.equal(byProvider.Groq.totalRetries, 3);
    assert.equal(byProvider.Groq.totalPromptTokens, 80);
    assert.equal(byProvider.Groq.totalCompletionTokens, 30);
    assert.equal(byProvider.unknown.totalRuns, 1);
    assert.equal(byMode.tasks.p50LatencyMs, 900);
    assert.equal(byMode.tasks.p95LatencyMs, 1500);
    assert.equal(byMode.tasks.p50TtftMs, 100);
    const prom = toPrometheusMetrics(metrics);
    assert.match(prom, /# TYPE cospace_ai_runs gauge/);
    assert.match(prom, /cospace_ai_runs\{mode="tasks"\} 3/);
    assert.doesNotMatch(prom, /cospace_ai_estimated_cost_usd\{mode="tasks"/);
    assert.equal((await readMetrics(db, "other", 7)).summary.totalRuns, 1);
    assert.equal((await readMetrics(db, "demo", 9)).summary.totalRuns, 5);
    assert.equal(
      (await readMetrics(db, "empty", 7)).summary.totalEstimatedCostUsd,
      0,
    );
  } finally {
    await db.end();
    try {
      await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    } finally {
      await admin.end();
    }
  }
});
