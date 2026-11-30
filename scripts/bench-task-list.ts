// The benchmark creates only session-local objects and rolls back its fixtures.
import assert from "node:assert/strict";
import { pool, checkRuntimeRls } from "../server/db";
import { taskListQuery } from "../server/task-list-query";

if (!process.env.DATABASE_URL)
  throw new Error("Set the application DATABASE_URL.");
try {
  const login = await checkRuntimeRls();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "CREATE TEMP TABLE tasks (LIKE public.tasks INCLUDING DEFAULTS) ON COMMIT DROP",
    );
    await client.query(`INSERT INTO pg_temp.tasks(id,title,workspace_id,assignee,created_at)
      SELECT md5(n::text)::uuid, 'Example task '||n, 'ws-'||(n%32), 'user-'||(n/32%64),
             timestamptz '2026-01-01 00:00:00+00' + n * interval '1 second'
      FROM generate_series(0,131071) AS n`);
    const { rows: indexes } = await client.query<{
      indexname: string;
      indexdef: string;
    }>(
      "SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='public' AND tablename='tasks' ORDER BY indexname",
    );
    const newIndex = "tasks_workspace_assignee_page_idx";
    assert(indexes.some((index) => index.indexname === newIndex));
    const createIndex = (definition: string) => {
      assert(definition.includes(" ON public.tasks "));
      return client.query(
        definition.replace(" ON public.tasks ", " ON pg_temp.tasks "),
      );
    };
    for (const index of indexes.filter((index) => index.indexname !== newIndex))
      await createIndex(index.indexdef);
    const {
      rows: [policy],
    } = await client.query(
      "SELECT qual,with_check FROM pg_policies WHERE schemaname='public' AND tablename='tasks' AND policyname='tasks_current_workspace'",
    );
    await client.query(`ALTER TABLE pg_temp.tasks ENABLE ROW LEVEL SECURITY; ALTER TABLE pg_temp.tasks FORCE ROW LEVEL SECURITY;
      CREATE POLICY benchmark_scope ON pg_temp.tasks USING (${policy.qual}) WITH CHECK (${policy.with_check});
      ANALYZE pg_temp.tasks`);
    await client.query(
      "SELECT set_config('cospace.workspace_id','ws-13',true)",
    );
    assert.equal(
      (
        await client.query(
          "SELECT row_security_active('pg_temp.tasks') AS enforced",
        )
      ).rows[0].enforced,
      true,
    );
    const params = ["user-19", null, null, 31, "ws-13"];
    async function measure() {
      const explain = () =>
        client.query(
          "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + taskListQuery,
          params,
        );
      await explain();
      const samples = [];
      for (let i = 0; i < 5; i++)
        samples.push((await explain()).rows[0]["QUERY PLAN"][0]);
      samples.sort((a, b) => a["Execution Time"] - b["Execution Time"]);
      return {
        timesMs: samples.map((s) => s["Execution Time"]),
        medianPlan: samples[2],
      };
    }
    const ids = async () =>
      (await client.query(taskListQuery, params)).rows.map((row) => row.id);
    const beforeIds = await ids();
    assert.equal(beforeIds.length, 31);
    const before = await measure();
    await createIndex(
      indexes.find((index) => index.indexname === newIndex)!.indexdef,
    );
    const after = await measure();
    assert.deepEqual(await ids(), beforeIds);
    console.log(
      JSON.stringify(
        {
          login,
          server: (await client.query("SHOW server_version")).rows[0]
            .server_version,
          rows: 131072,
          sameOrderedIds: 31,
          before,
          after,
        },
        null,
        2,
      ),
    );
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
} finally {
  await pool.end();
}
