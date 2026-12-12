import {
  expect,
  type Browser,
  type Page,
  type APIRequestContext,
} from "@playwright/test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { newSession } from "../../server/session";
import type { Workspace } from "../../src/lib/types";

export const origin = process.env.COSPACE_PILOT_TEST_ORIGIN!;
export const mailOrigin = process.env.COSPACE_PILOT_TEST_MAIL_ORIGIN!;
export const https = new URL(origin).protocol === "https:";

export async function mailLink(inbox: string) {
  const response = await fetch(
    mailOrigin + "/test/mail/" + encodeURIComponent(inbox),
  );
  expect(response.ok).toBe(true);
  const link = (await response.text()).match(
    /https?:\/\/[^\s]+#(?:invite|login)=[A-Za-z0-9_-]+/,
  )?.[0];
  expect(link).toBeDefined();
  return link!;
}
export async function join(page: Page, link: string, name: string) {
  await page.goto(link);
  await page.getByLabel("显示名称").fill(name);
  await page.getByRole("button", { name: "确认加入" }).click();
}
export async function write(
  api: APIRequestContext,
  path: string,
  data?: unknown,
  method = "POST",
) {
  return api.fetch(origin + "/api" + path, {
    method,
    headers: { origin },
    ...(data === undefined ? {} : { data }),
  });
}
export async function workspace(page: Page): Promise<Workspace> {
  const response = await page.request.get(origin + "/api/workspace");
  expect(response.ok()).toBe(true);
  return response.json();
}
export async function createDoc(page: Page, title: string) {
  await page.getByRole("button", { name: "新建文档" }).click();
  await page.getByLabel("文档名称").fill(title);
  await page.getByRole("button", { name: "保存名称" }).click();
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await expect(page.getByText("已保存", { exact: true })).toBeVisible();
  return (await workspace(page)).documents.find((doc) => doc.title === title)!
    .id;
}

// New users and workspaces per case keep timing tests independent of the
// separate acceptance flow that exercises email delivery and redemption.
export async function team(browser: Browser) {
  const connectionString = process.env.COSPACE_PILOT_TEST_DATABASE_URL;
  if (!connectionString)
    throw new Error("A disposable pilot test database is required.");
  const db = new pg.Client({ connectionString });
  const workspaceId = randomUUID(),
    otherId = randomUUID(),
    owner = randomUUID(),
    editor = randomUUID();
  await db.connect();
  const tokens: string[] = [];
  try {
    await db.query(
      "INSERT INTO workspaces (id,name) VALUES ($1,'Review'),($2,'Other')",
      [workspaceId, otherId],
    );
    await db.query(
      "INSERT INTO users (id,name,email,color,role) VALUES ($1,'Owner',$2,'#327660','viewer'),($3,'Editor',$4,'#8773bf','viewer')",
      [owner, owner + "@example.test", editor, editor + "@example.test"],
    );
    await db.query(
      "INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'editor'),($4,$2,'owner')",
      [workspaceId, owner, editor, otherId],
    );
    for (const id of [owner, editor, owner])
      tokens.push(await newSession(db, id, workspaceId));
  } finally {
    await db.end();
  }
  const [a, b, c] = await Promise.all(
    tokens.map(async (value) => {
      const page = await browser.newPage({
        baseURL: origin,
        ignoreHTTPSErrors: https,
      });
      await page.context().addCookies([
        {
          url: origin,
          name: "cs_session",
          value,
          httpOnly: true,
          secure: https,
          sameSite: "Strict",
        },
      ]);
      return page;
    }),
  );
  return {
    a,
    b,
    c,
    workspaceId,
    otherId,
    close: async () => {
      await Promise.all([a, b, c].map((page) => page.close()));
    },
  };
}
