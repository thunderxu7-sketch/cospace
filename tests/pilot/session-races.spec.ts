import { expect, test as base, type Page } from "@playwright/test";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { digest } from "../../server/domain";
import { redeemEmailLink } from "../../server/email-auth";
import { mailLink, origin, team, workspace, write } from "./fixture";

type Group = Omit<Awaited<ReturnType<typeof team>>, "close"> & { db: pg.Pool };

const test = base.extend<{ group: Group }>({
  group: async ({ browser }, use) => {
    const connectionString = process.env.COSPACE_PILOT_TEST_DATABASE_URL;
    if (!connectionString)
      throw new Error("A disposable pilot test database is required.");
    const { close, ...members } = await team(browser);
    const db = new pg.Pool({ connectionString });
    try {
      await members.a.goto("/");
      await use({ ...members, db });
    } finally {
      await Promise.all([close(), db.end()]);
    }
  },
});

async function sessionCookie(page: Page) {
  const cookie = (await page.context().cookies(origin)).find(
    (item) => item.name === "cs_session",
  );
  if (!cookie) throw new Error("Missing session cookie");
  return cookie;
}

async function withRowLock<T>(
  db: pg.Pool,
  query: string,
  id: string,
  use: (lock: pg.PoolClient) => Promise<T>,
) {
  const lock = await db.connect();
  try {
    await lock.query("BEGIN");
    expect((await lock.query(query, [id])).rowCount).toBe(1);
    return await use(lock);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
}

// Wait for a real dependency on this test's lock, without relying on timing
// or access to the runtime role's query text.
async function waitingPid(lock: pg.PoolClient, blocker?: number) {
  let pid: number | undefined;
  await expect
    .poll(async () => {
      const { rows } = await lock.query<{ pid: number }>(
        `SELECT pid FROM pg_locks WHERE NOT granted
       AND COALESCE($1::int,pg_backend_pid())=ANY(pg_blocking_pids(pid))`,
        [blocker],
      );
      pid = rows[0]?.pid;
      return pid;
    })
    .toBeDefined();
  return pid!;
}

const lockMember =
  "SELECT 1 FROM workspace_members WHERE workspace_id=$1 FOR UPDATE";
const lockWorkspace = "SELECT 1 FROM workspaces WHERE id=$1 FOR UPDATE";

for (const cause of ["logout", "expiry"] as const) {
  test(`${cause} during a blocked switch prevents a new session and cookie`, async ({
    group,
  }) => {
    const { a, c, db, workspaceId, otherId } = group;
    const original = await sessionCookie(a);
    const { switching } = await withRowLock(
      db,
      lockMember,
      otherId,
      async (lock) => {
        const switching = write(a.request, `/workspaces/${otherId}/switch`);
        await waitingPid(lock);
        if (cause === "logout") {
          expect((await write(a.request, "/logout")).status()).toBe(200);
        } else {
          // This instant is later than the switch transaction's now().
          await db.query(
            "UPDATE sessions SET expires_at=clock_timestamp() WHERE token=$1",
            [digest(original.value)],
          );
        }
        expect((await a.request.get(origin + "/api/workspace")).status()).toBe(
          401,
        );
        return { switching };
      },
    );

    const response = await switching;
    expect(response.status()).toBe(401);
    expect(response.headers()["set-cookie"]).toBeUndefined();
    expect((await a.request.get(origin + "/api/workspace")).status()).toBe(401);
    expect(
      (
        await db.query("SELECT 1 FROM sessions WHERE workspace_id=$1", [
          otherId,
        ])
      ).rowCount,
    ).toBe(0);
    expect((await workspace(c)).workspace.id).toBe(workspaceId);
  });
}

test("switch commits first, then logout must use the rotated cookie to end that session", async ({
  group,
}) => {
  const { a, b, db, otherId } = group;
  // Separate cookie jars let us inspect both responses to the same credential
  // independently of the order in which HTTP responses arrive.
  const original = await sessionCookie(a);
  await b.context().addCookies([original]);
  const { switching, logout } = await withRowLock(
    db,
    lockWorkspace,
    otherId,
    async (lock) => {
      // The new session's workspace FK blocks INSERT after DELETE claimed the old row.
      const switching = write(a.request, `/workspaces/${otherId}/switch`);
      const switchPid = await waitingPid(lock);
      const logout = write(b.request, "/logout");
      await waitingPid(lock, switchPid);
      return { switching, logout };
    },
  );

  expect((await switching).status()).toBe(200);
  const staleLogout = await logout;
  expect(staleLogout.status()).toBe(409);
  expect(staleLogout.headers()["set-cookie"]).toBeUndefined();
  expect((await sessionCookie(a)).value).not.toBe(original.value);
  expect((await workspace(a)).workspace.id).toBe(otherId);
  expect((await write(a.request, "/logout")).status()).toBe(200);
  expect((await a.request.get(origin + "/api/workspace")).status()).toBe(401);
  expect(
    (
      await db.query(
        "SELECT 1 FROM sessions WHERE token=$1 OR workspace_id=$2",
        [digest(original.value), otherId],
      )
    ).rowCount,
  ).toBe(0);
});

async function pending(page: Page) {
  const response = await page.request.get(origin + "/api/invitations");
  expect(response.status()).toBe(200);
  return response.json();
}

async function inviteToken(email: string) {
  const url = new URL(await mailLink(email));
  return new URLSearchParams(url.hash.slice(1)).get("invite")!;
}

// Use the route's transaction directly so these cases do not share the
// anonymous redemption rate limit with the browser acceptance flow.
function redeem(db: pg.Pool, token: string) {
  return redeemEmailLink(db, { purpose: "invite", token, name: "Invitee" });
}

test("concurrent invitations conflict until revoked and a resend replaces the old role", async ({
  group,
}) => {
  const { a, c, db, workspaceId, otherId } = group;
  const email = randomUUID() + "@example.test";
  const [editor, viewer] = await Promise.all([
    write(a.request, "/invitations", { email, role: "editor" }),
    write(c.request, "/invitations", {
      email: ` ${email.toUpperCase()} `,
      role: "viewer",
    }),
  ]);
  const [sent, conflict, role] = editor.ok()
    ? ([editor, viewer, "editor"] as const)
    : ([viewer, editor, "viewer"] as const);
  expect(sent.status()).toBe(201);
  expect(conflict.status()).toBe(409);
  expect((await conflict.json()).error).toContain("先撤销");
  const { id } = await sent.json();
  expect(await pending(a)).toMatchObject([{ id, email, role }]);
  const original = await inviteToken(email);
  expect(
    (await write(a.request, "/invitations", { email, role })).status(),
  ).toBe(409);
  expect(await inviteToken(email)).toBe(original);

  expect(
    (await write(c.request, `/workspaces/${otherId}/switch`)).status(),
  ).toBe(200);
  expect((await write(c.request, "/invitations", { email })).status()).toBe(
    201,
  );
  const otherToken = await inviteToken(email);
  expect(
    (
      await write(a.request, `/invitations/${id}`, undefined, "DELETE")
    ).status(),
  ).toBe(200);
  const replacement = role === "editor" ? "viewer" : "editor";
  expect(
    (
      await write(a.request, "/invitations", { email, role: replacement })
    ).status(),
  ).toBe(201);
  const fresh = await inviteToken(email);
  await expect(redeem(db, original)).rejects.toMatchObject({ statusCode: 401 });
  await redeem(db, fresh);
  await redeem(db, otherToken);
  expect(await pending(a)).toEqual([]);
  const { rows } = await db.query(
    `SELECT m.workspace_id,m.role FROM workspace_members m JOIN users u ON u.id=m.user_id
     WHERE u.email=$1 AND m.revoked_at IS NULL`,
    [email],
  );
  expect(rows).toEqual(
    expect.arrayContaining([
      { workspace_id: workspaceId, role: replacement },
      { workspace_id: otherId, role: "editor" },
    ]),
  );
});

for (const order of ["older first", "newer first", "concurrent"] as const) {
  test(`only the latest legacy invitation works (${order})`, async ({
    group,
  }) => {
    const { a, b, db, workspaceId } = group;
    const email = randomUUID() + "@example.test";
    const older = randomBytes(32).toString("base64url");
    const newer = randomBytes(32).toString("base64url");
    await db.query(
      `INSERT INTO email_links(id,workspace_id,email,token_hash,purpose,role,created_at,expires_at)
       VALUES ($1,$2,$3,$4,'invite','editor',now()-interval '1 hour',now()+interval '1 day'),
              ($5,$2,$3,$6,'invite','viewer',now(),now()+interval '2 days')`,
      [
        randomUUID(),
        workspaceId,
        email,
        digest(older),
        randomUUID(),
        digest(newer),
      ],
    );
    expect(await pending(a)).toMatchObject([{ email, role: "viewer" }]);
    const rejectOlder = () =>
      expect(redeem(db, older)).rejects.toMatchObject({ statusCode: 401 });
    let token: string;
    if (order === "concurrent") {
      const { latest, stale } = await withRowLock(
        db,
        lockWorkspace,
        workspaceId,
        async (lock) => {
          const stale = rejectOlder();
          const pid = await waitingPid(lock);
          const latest = redeem(db, newer);
          await waitingPid(lock, pid);
          return { latest, stale };
        },
      );
      [token] = await Promise.all([latest, stale]);
    } else {
      if (order === "older first") await rejectOlder();
      token = await redeem(db, newer);
      if (order === "newer first") await rejectOlder();
    }
    await b
      .context()
      .addCookies([{ ...(await sessionCookie(b)), value: token }]);
    await b.goto("/");
    expect((await workspace(b)).user.role).toBe("viewer");
    expect(
      (
        await write(b.request, "/tasks", {
          title: "Read-only",
          clientId: randomUUID(),
        })
      ).status(),
    ).toBe(403);
    expect(await pending(a)).toEqual([]);
  });
}
