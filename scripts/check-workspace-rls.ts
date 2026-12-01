import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool, checkRuntimeRls, beginWorkspace } from "../server/db";

if (!process.env.DATABASE_URL)
  throw new Error("Set the application DATABASE_URL.");
try {
  const role = await checkRuntimeRls();
  const client = await pool.connect();
  try {
    const {
      rows: [identity],
    } = await client.query(
      "SELECT current_user, session_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user",
    );
    assert.equal(identity.session_user, role);
    assert.equal(identity.current_user, role);
    assert.equal(identity.rolsuper, false);
    assert.equal(identity.rolbypassrls, false);
    const { rows: workspaces } = await client.query(
      "SELECT id FROM workspaces WHERE id <> 'demo' ORDER BY id LIMIT 2",
    );
    assert.equal(workspaces.length, 2, "Two pilot workspaces are required");
    const [a, b] = workspaces.map((w) => w.id as string);
    const tables = ["documents", "tasks", "sheets"] as const;
    function insertFixture(table: (typeof tables)[number], workspace: string) {
      const columns =
        table === "sheets"
          ? "(id,workspace_id) VALUES($1,$2)"
          : "(id,workspace_id,title) VALUES($1,$2,'RLS acceptance fixture')";
      return client.query(`INSERT INTO public.${table} ${columns}`, [
        randomUUID(),
        workspace,
      ]);
    }
    async function checkVisible(expected?: string) {
      for (const table of tables) {
        const { rows } = await client.query(
          `SELECT workspace_id, count(*) FROM public.${table} GROUP BY workspace_id`,
        );
        assert.deepEqual(
          rows.map((row) => row.workspace_id),
          expected ? [expected] : [],
        );
      }
    }
    await checkVisible();
    await beginWorkspace(client, a);
    for (const workspace of [a, b]) {
      await client.query("SELECT set_config('cospace.workspace_id',$1,true)", [
        workspace,
      ]);
      for (const table of tables) await insertFixture(table, workspace);
    }
    for (const [own, other] of [
      [a, b],
      [b, a],
    ]) {
      await client.query("SELECT set_config('cospace.workspace_id',$1,true)", [
        own,
      ]);
      await checkVisible(own);
      for (const table of tables) {
        await client.query("SAVEPOINT write_probe");
        await assert.rejects(insertFixture(table, other), { code: "42501" });
        await client.query("ROLLBACK TO SAVEPOINT write_probe");
        await client.query("RELEASE SAVEPOINT write_probe");
      }
    }
    await client.query("ROLLBACK");
    await checkVisible();
    await beginWorkspace(client, b);
    await client.query("COMMIT");
    await checkVisible();
    console.log(
      `RLS PASS: login=${role}; documents, tasks and sheets scoped in both workspaces; unscoped reads empty before and after transaction reuse; cross-workspace writes rejected; fixtures rolled back.`,
    );
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
} finally {
  await pool.end();
}
