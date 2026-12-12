import pg from "pg";
import { randomBytes, scryptSync } from "node:crypto";
import { configuredEmail } from "./email-delivery";
import { migrate } from "./migrate";
import { taskWebhookDestinations } from "./task-webhook-config";

export const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ||
    "postgres://cospace:cospace_local_only@127.0.0.1:55437/cospace",
});
// pg-pool has already evicted the idle client. The raw error includes that client.
pool.on("error", (error) => {
  const code = error instanceof pg.DatabaseError ? error.code : undefined;
  console.error("Idle PostgreSQL connection discarded", {
    sqlState: code && /^[0-9A-Z]{5}$/.test(code) ? code : "unknown",
  });
});

export const sql = async (query: string, args: unknown[] = []) =>
  (await pool.query(query, args)).rows;
// The transaction owns the workspace setting, even when the pool reuses a connection.
export async function beginWorkspace(
  client: pg.PoolClient,
  workspaceId: string,
) {
  await client.query("BEGIN");
  await client.query("SELECT set_config('cospace.workspace_id', $1, true)", [
    workspaceId,
  ]);
}

export async function workspaceSql<
  Row extends pg.QueryResultRow = pg.QueryResultRow,
>(
  workspaceId: string,
  query: string,
  args: unknown[] = [],
  timeouts?: { lockMs: number; statementMs: number },
): Promise<Row[]> {
  const client = await pool.connect();
  let discard = false;
  try {
    await beginWorkspace(client, workspaceId);
    if (timeouts) {
      await client.query(
        "SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)",
        [`${timeouts.lockMs}ms`, `${timeouts.statementMs}ms`],
      );
    }
    const result = await client.query<Row>(query, args);
    await client.query("COMMIT");
    return result.rows;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function checkRuntimeRls() {
  const [role] = await sql(`
    SELECT current_user AS name,
           bool_and(relforcerowsecurity AND row_security_active(oid) AND NOT pg_has_role(relowner, 'MEMBER')) AS enforced
    FROM pg_class WHERE oid IN ('public.documents'::regclass, 'public.tasks'::regclass, 'public.sheets'::regclass, 'public.task_webhook_outbox'::regclass)
  `);
  if (!role.enforced)
    throw new Error(
      "Pilot DATABASE_URL must use a non-owner login subject to workspace RLS.",
    );
  // Check individual API operations. A comma-separated list in has_table_privilege
  // succeeds if *any* of its privileges is granted. FOR UPDATE also needs UPDATE.
  const missing = await sql(
    `SELECT relation, permission
     FROM (VALUES
       ('public.workspaces', ARRAY['SELECT','UPDATE']),
       ('public.workspace_members', ARRAY['SELECT','INSERT','UPDATE']),
       ('public.users', ARRAY['SELECT','INSERT','UPDATE']),
       ('public.sessions', ARRAY['SELECT','INSERT','DELETE']),
       ('public.tickets', ARRAY['SELECT','INSERT','DELETE']),
       ('public.email_links', ARRAY['SELECT','UPDATE']),
       ('public.email_links', CASE WHEN $1 THEN ARRAY['INSERT'] END),
       ('public.documents', ARRAY['SELECT','INSERT','UPDATE']),
       ('public.tasks', ARRAY['SELECT','INSERT','UPDATE','DELETE']),
       ('public.events', ARRAY['SELECT','INSERT','DELETE']),
       ('public.runs', ARRAY['SELECT','INSERT','UPDATE']),
       ('public.mutations', ARRAY['SELECT','INSERT']),
       ('public.sheets', ARRAY['SELECT','INSERT','UPDATE']),
       ('public.task_webhook_outbox', CASE WHEN $2 THEN ARRAY['SELECT','INSERT','UPDATE'] END)
     ) AS required(relation, permissions)
     CROSS JOIN LATERAL unnest(permissions) AS p(permission)
     WHERE NOT has_table_privilege(relation, permission)
     UNION ALL
     SELECT 'public.events_id_seq', 'USAGE'
     WHERE NOT has_sequence_privilege('public.events_id_seq', 'USAGE')
       AND NOT has_sequence_privilege('public.events_id_seq', 'UPDATE')`,
    [!!configuredEmail(), taskWebhookDestinations().size > 0],
  );
  if (missing.length)
    throw new Error(
      `Missing pilot database privileges: ${missing
        .map(({ relation, permission }) => `${relation} ${permission}`)
        .join(", ")}. Re-run deploy/grant-runtime.sql for the runtime role.`,
    );
  return role.name;
}

export const members = [
  { id: "lin", name: "林知夏", color: "#327660", role: "editor" },
  { id: "chen", name: "陈屿", color: "#8773bf", role: "editor" },
  { id: "guest", name: "观察者", color: "#8a7865", role: "viewer" },
];
export async function initDb() {
  await migrate(pool);
  await sql("DELETE FROM mobile_pairings WHERE expires_at<=now()");
  await sql("DELETE FROM mobile_sessions WHERE expires_at<=now()");
  for (const m of members) {
    const salt = randomBytes(16).toString("hex");
    const password =
      salt + ":" + scryptSync("cospace-demo-2026", salt, 32).toString("hex");
    await sql(
      "INSERT INTO users(id,name,color,role,password) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
      [m.id, m.name, m.color, m.role, password],
    );
    await sql(
      "INSERT INTO workspace_members(workspace_id,user_id,role) VALUES('demo',$1,$2) ON CONFLICT DO NOTHING",
      [m.id, m.role],
    );
  }
  await workspaceSql(
    "demo",
    "INSERT INTO documents(id,title) VALUES('launch','CoSpace 1.0 发布方案'),('notes','团队随手记') ON CONFLICT DO NOTHING",
  );
  const seedMessages = [
    [
      "11111111-1111-4111-8111-111111111111",
      "lin",
      "欢迎来到 CoSpace 发布空间 👋\n这一轮我们把协作文档、任务和日历连起来，让团队讨论可以直接变成下一步行动。",
    ],
    [
      "11111111-1111-4111-8111-111111111112",
      "chen",
      "我来负责协同编辑和断线重连。周四之前交付双人同时编辑的可验证版本。",
    ],
    [
      "11111111-1111-4111-8111-111111111113",
      "lin",
      "我负责发布页面和体验走查，周五前完成。预算先按设计 16 小时、开发 32 小时、验证 12 小时估算。",
    ],
    [
      "11111111-1111-4111-8111-111111111114",
      "chen",
      "建议把性能验收也放进计划：长消息列表、万行任务表格，以及输入法和键盘操作。可以先用右上角 AI 整理讨论，再确认写入文档。",
    ],
  ];
  for (let i = 0; i < seedMessages.length; i++) {
    const [id, user, body] = seedMessages[i];
    await sql(
      "INSERT INTO messages(id,body,user_id,client_id,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
      [
        id,
        body,
        user,
        "seed-" + i,
        new Date(Date.UTC(2026, 10, 17, 1, 30 + i * 5)),
      ],
    );
  }
  const seedTasks = [
    [
      "22222222-2222-4222-8222-222222222221",
      "梳理发布方案与验收清单",
      "lin",
      "doing",
      "high",
      "2026-11-18T02:00:00Z",
      "2026-11-18T03:00:00Z",
    ],
    [
      "22222222-2222-4222-8222-222222222222",
      "完成文档协作与断线恢复",
      "chen",
      "doing",
      "high",
      "2026-11-19T02:00:00Z",
      "2026-11-19T04:00:00Z",
    ],
    [
      "22222222-2222-4222-8222-222222222223",
      "发布页面视觉与移动端适配",
      "lin",
      "todo",
      "medium",
      "2026-11-19T06:00:00Z",
      "2026-11-19T08:00:00Z",
    ],
    [
      "22222222-2222-4222-8222-222222222224",
      "任务表格性能与键盘走查",
      "chen",
      "todo",
      "medium",
      "2026-11-20T02:00:00Z",
      "2026-11-20T03:30:00Z",
    ],
    [
      "22222222-2222-4222-8222-222222222225",
      "准备产品演示与体验反馈",
      "lin",
      "todo",
      "low",
      null,
      null,
    ],
    [
      "22222222-2222-4222-8222-222222222226",
      "确定工作区信息结构",
      "lin",
      "done",
      "medium",
      null,
      null,
    ],
  ];
  for (const [id, title, assignee, status, priority, start, end] of seedTasks)
    await workspaceSql(
      "demo",
      "INSERT INTO tasks(id,title,assignee,status,priority,start_at,end_at,due_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING",
      [
        id,
        title,
        assignee,
        status,
        priority,
        start,
        end,
        "2026-11-20T10:00:00Z",
      ],
    );
}
