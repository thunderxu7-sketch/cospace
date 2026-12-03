import {
  expect,
  test,
  type Page,
  type APIRequestContext,
} from "@playwright/test";
import { readFile } from "node:fs/promises";

const origin = process.env.COSPACE_PILOT_TEST_ORIGIN!;
const mailOrigin = process.env.COSPACE_PILOT_TEST_MAIL_ORIGIN!;
const https = new URL(origin).protocol === "https:";
const owner = "owner@example.test";
const member = "member@example.test";

async function mailLink(inbox: string) {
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
async function join(page: Page, link: string, name: string) {
  await page.goto(link);
  await page.getByLabel("显示名称").fill(name);
  await page.getByRole("button", { name: "确认加入" }).click();
}
async function write(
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
async function workspace(page: Page) {
  const response = await page.request.get(origin + "/api/workspace");
  expect(response.ok()).toBe(true);
  return response.json();
}
async function createDoc(page: Page, title: string) {
  await page.getByRole("button", { name: "新建文档" }).click();
  await page.getByLabel("文档名称").fill(title);
  await page.getByRole("button", { name: "保存名称" }).click();
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await expect(page.getByText("已保存", { exact: true })).toBeVisible();
  return (await workspace(page)).documents.find(
    (doc: { title: string }) => doc.title === title,
  ).id as string;
}
async function generate(page: Page) {
  await page.getByRole("button", { name: "提取行动项", exact: true }).click();
  await page.getByRole("button", { name: "生成提取行动项" }).click();
  await expect(
    page.getByRole("textbox", { name: "行动项名称 1", exact: true }),
  ).toBeVisible({ timeout: 120_000 });
}
async function invite(page: Page, role = "editor") {
  await page.getByRole("button", { name: "成员", exact: true }).click();
  await page.getByLabel("邀请邮箱").fill(member);
  await page.getByLabel("角色", { exact: true }).selectOption(role);
  await page.getByRole("button", { name: "发送邀请" }).click();
  await expect(page.getByText("邀请邮件已发出。")).toBeVisible();
  return mailLink(member);
}

test("two email accounts and workspaces complete the reviewed action-item flow", async ({
  browser,
}) => {
  const contextOptions = { ignoreHTTPSErrors: https };
  const alphaOwner = await browser.newContext(contextOptions);
  const alphaEditor = await browser.newContext(contextOptions);
  const a = await alphaOwner.newPage();
  const b = await alphaEditor.newPage();
  const connections = new Set<string>();
  a.on("websocket", (socket) => connections.add(socket.url()));

  if (https) {
    const ready = await a.request.get(origin + "/api/ready");
    expect(ready.ok()).toBe(true);
    expect(ready.headers()["x-content-type-options"]).toBe("nosniff");
  }

  expect((await a.request.get(origin + "/api/metrics")).status()).toBe(401);
  const betaLink = await mailLink(owner);
  await join(a, await mailLink("alpha-owner"), "林试用");
  await expect(
    a.getByRole("heading", { name: "Alpha", exact: true }),
  ).toBeVisible();
  const alpha = await workspace(a);
  expect(await alphaOwner.cookies(origin)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "cs_session",
        httpOnly: true,
        sameSite: "Strict",
        secure: https,
      }),
    ]),
  );
  expect(alpha.members).toHaveLength(1);
  expect(alpha.documents).toHaveLength(0);
  expect(alpha.user.role).toBe("owner");
  await expect(
    a.getByRole("heading", { name: "从第一份会议纪要开始" }),
  ).toBeVisible();
  const iconUrl = await a
    .locator('head link[rel~="icon"]')
    .first()
    .getAttribute("href");
  expect(iconUrl).toContain("/favicon.ico");
  const favicon = await a.request.get(new URL(iconUrl!, origin).href);
  expect(favicon.ok()).toBe(true);
  expect((await favicon.body()).readUInt16LE(2)).toBe(1);

  const wideViewport = a.viewportSize()!;
  await a.setViewportSize({ width: 360, height: 740 });
  const sidebar = (await a.locator(".pilot-sidebar").boundingBox())!;
  const main = (await a.getByRole("main").boundingBox())!;
  expect(sidebar.y + sidebar.height).toBeLessThanOrEqual(main.y + 1);
  await a.getByRole("button", { name: "新建文档", exact: true }).click();
  await expect(a.getByLabel("文档名称")).toBeFocused();
  await a.getByRole("button", { name: "取消", exact: true }).click();
  await a.getByRole("button", { name: "任务", exact: true }).click();
  await expect(
    a.getByRole("heading", { name: "还没有团队任务" }),
  ).toBeVisible();
  await expect(a.getByText("没有匹配的任务")).toHaveCount(0);
  await a.getByRole("button", { name: "新建任务", exact: true }).click();
  await expect(a.getByRole("dialog", { name: "新建任务" })).toBeVisible();
  await a.getByRole("button", { name: "关闭新建任务" }).click();
  await a.getByRole("button", { name: "去写文档" }).click();
  await expect(a.getByLabel("文档名称")).toBeFocused();
  await a.getByRole("button", { name: "取消", exact: true }).click();
  await a.getByRole("button", { name: "邀请成员" }).click();
  await expect(a.getByLabel("邀请邮箱")).toBeFocused();
  await a.setViewportSize(wideViewport);

  const revoked = await invite(a);
  await a.getByRole("button", { name: `撤销 ${member} 的邀请` }).click();
  await join(b, revoked, "陈试用");
  await expect(b.getByText("此链接无效、已使用或已过期。")).toBeVisible();
  await join(b, await invite(a, "viewer"), "陈试用");
  await expect(
    b.getByRole("heading", { name: "等待团队共享第一份文档" }),
  ).toBeVisible();
  await expect(b.getByRole("button", { name: "新建文档" })).toHaveCount(0);
  await expect(b.getByRole("button", { name: "邀请成员" })).toHaveCount(0);
  await b.getByRole("button", { name: "查看任务" }).click();
  await expect(
    b.getByRole("heading", { name: "还没有团队任务" }),
  ).toBeVisible();
  await expect(b.getByRole("button", { name: "新建任务" })).toHaveCount(0);
  await a.getByRole("button", { name: "移除 陈试用" }).click();
  await expect(b.getByRole("heading", { name: "登录 CoSpace" })).toBeVisible();
  const memberLink = await invite(a);
  await join(b, memberLink, "陈试用");
  await expect(
    b.getByRole("heading", { name: "Alpha", exact: true }),
  ).toBeVisible();
  const editorId = (await workspace(b)).user.id as string;
  await expect(
    b.getByRole("heading", { name: "从第一份会议纪要开始" }),
  ).toBeVisible();
  await expect(b.getByRole("button", { name: "邀请成员" })).toHaveCount(0);
  expect(
    (await write(b.request, "/invitations", { email: owner })).status(),
  ).toBe(403);
  await join(b, memberLink, "陈试用");
  await expect(b.getByText("此链接无效、已使用或已过期。")).toBeVisible();
  await b.goto(origin);

  await a.getByRole("button", { name: "文档", exact: true }).click();
  await b.getByRole("button", { name: "新建文档", exact: true }).click();
  await b.getByLabel("文档名称").fill("编辑者正在起草的标题");
  const alphaDoc = await createDoc(a, "Alpha 会议纪要");
  await expect(
    b.getByRole("heading", { name: "Alpha 会议纪要" }),
  ).toBeVisible();
  await expect(b.getByLabel("文档名称")).toHaveValue("编辑者正在起草的标题");
  await b.getByRole("button", { name: "取消", exact: true }).click();
  const aEditor = a.getByRole("textbox", { name: "协作文档编辑器" });
  const bEditor = b.getByRole("textbox", { name: "协作文档编辑器" });
  await aEditor.fill("陈试用负责更新上线方案。");
  await expect(bEditor).toContainText("更新上线方案");
  await bEditor.fill("陈试用负责更新上线方案。会议结束后记录验收结果。");
  await expect(aEditor).toContainText("记录验收结果");
  if (https) {
    const secureSockets = origin.replace(/^https:/, "wss:");
    expect(connections.has(secureSockets + "/ws/events")).toBe(true);
    expect(connections.has(secureSockets + "/ws/collab")).toBe(true);
  }
  await expect(a.getByText("已保存", { exact: true })).toBeVisible();
  await a.reload();
  await expect(aEditor).toContainText("记录验收结果");

  await generate(a);
  await expect(a.getByLabel("行动项截止日期 1")).toHaveValue("");
  expect((await workspace(a)).tasks).toHaveLength(0);
  await bEditor.fill(
    "陈试用负责更新上线方案。会议结束后记录验收结果。复核范围已更新。",
  );
  await expect(aEditor).toContainText("复核范围已更新");
  await expect(b.getByText("已保存", { exact: true })).toBeVisible();
  await a.getByRole("button", { name: "确认应用" }).click();
  await expect(a.getByText("来源文档已变更，请重新提取行动项。")).toBeVisible();
  expect((await workspace(a)).tasks).toHaveLength(0);
  await a.getByRole("button", { name: "关闭 AI 工作流" }).click();

  await generate(a);
  await a
    .getByRole("textbox", { name: "行动项名称 1", exact: true })
    .fill("人工确认的上线任务");
  await a.getByLabel("行动项负责人 1").selectOption(editorId);
  for (const checkbox of await a
    .getByRole("checkbox", { name: /^采用第 / })
    .all()
    .then((items) => items.slice(1))) {
    await checkbox.uncheck();
  }
  await b.getByRole("button", { name: "任务", exact: true }).click();
  const confirm = a.waitForResponse((response) =>
    /\/runs\/[^/]+\/apply$/.test(response.url()),
  );
  await a.getByRole("button", { name: "确认应用" }).click();
  const confirmation = await confirm;
  expect(confirmation.ok()).toBe(true);
  const metricsEndpoint = origin + "/api/metrics";
  const alphaMetrics = await (await b.request.get(metricsEndpoint)).json();
  expect(alphaMetrics.workspaceId).toBe(alpha.workspace.id);
  expect(alphaMetrics.byMode.tasks).toMatchObject({
    totalRuns: 2,
    appliedRuns: 1,
    totalRetries: 0,
  });
  expect(alphaMetrics.summary.totalPromptTokens).toBeGreaterThan(0);
  expect(alphaMetrics.summary.totalCompletionTokens).toBeGreaterThan(0);
  expect(alphaMetrics.summary.p50TtftMs).toEqual(expect.any(Number));
  expect((await b.request.get(metricsEndpoint + "?days=91")).status()).toBe(
    400,
  );
  const prom = await b.request.get(metricsEndpoint + "?format=prometheus");
  expect(prom.headers()["content-type"]).toContain("text/plain");
  expect(await prom.text()).toContain('cospace_ai_runs{mode="tasks"} 2');
  const receipt = await confirmation.json();
  expect(receipt.result.taskIds).toHaveLength(1);
  const run = new URL(confirmation.url()).pathname
    .replace(/^\/api/, "")
    .replace(/\/apply$/, "");
  const taskId = receipt.result.taskIds[0];
  await expect(
    b.getByRole("textbox", { name: "任务名称 人工确认的上线任务" }),
  ).toBeVisible();
  const desktop = b.viewportSize()!;
  await b.setViewportSize({ width: 360, height: 740 });
  expect(await b.evaluate(() => document.documentElement.scrollWidth)).toBe(
    360,
  );
  const tableScroll = b.locator(".task-table-scroll");
  expect(
    await tableScroll.evaluate((el) => el.scrollWidth > el.clientWidth),
  ).toBe(true);
  const statusField = b.getByLabel("任务状态 人工确认的上线任务");
  const dueField = b.getByLabel("截止日期 人工确认的上线任务");
  for (const field of [statusField, dueField]) {
    const widths = await field.evaluate((el) => {
      // Include the browser's dropdown arrow or date picker in the natural width.
      const probe = el.cloneNode(true) as HTMLElement;
      Object.assign(probe.style, {
        position: "absolute",
        visibility: "hidden",
        width: "max-content",
        maxWidth: "none",
      });
      el.after(probe);
      const natural = probe.getBoundingClientRect().width;
      probe.remove();
      return { actual: el.getBoundingClientRect().width, natural };
    });
    expect(widths.actual).toBeGreaterThanOrEqual(widths.natural);
  }
  await statusField.selectOption("doing");
  await expect
    .poll(async () => (await workspace(b)).tasks[0].status)
    .toBe("doing");
  await b.reload();
  await b.getByRole("button", { name: "任务", exact: true }).click();
  await expect(statusField).toHaveValue("doing");
  await dueField.fill("2030-12-18");
  await expect
    .poll(async () => (await workspace(b)).tasks[0].due_at)
    .toContain("2030-12-18");
  const footer = (await b.locator(".table-footer").boundingBox())!;
  expect(footer.x).toBeGreaterThan(0);
  expect(footer.x + footer.width).toBeLessThan(360);
  expect(footer.y + footer.height).toBeLessThanOrEqual(741);
  await b.getByRole("textbox", { name: "筛选任务" }).fill("不存在的任务");
  await expect(b.getByText("没有匹配的任务", { exact: false })).toBeVisible();
  await b.getByRole("button", { name: "清除筛选" }).click();
  await expect(
    b.getByRole("textbox", { name: "任务名称 人工确认的上线任务" }),
  ).toBeVisible();
  await b.setViewportSize(desktop);
  const replay = await write(a.request, run + "/apply", { tasks: [] });
  expect(await replay.json()).toEqual(receipt);
  expect((await workspace(a)).tasks).toHaveLength(1);

  const staleTab = await alphaOwner.newPage();
  await staleTab.goto(origin);
  await expect(
    staleTab.getByRole("heading", { name: "Alpha", exact: true }),
  ).toBeVisible();
  await staleTab.getByRole("button", { name: "新建文档" }).click();
  await staleTab.getByLabel("文档名称").fill("Alpha 未保存的文档");
  // Keep the old screen while the shared browser session switches workspaces.
  await staleTab.route("**/api/workspace", () => {});

  await join(a, betaLink, "林试用");
  await expect(
    a.getByRole("heading", { name: "Beta", exact: true }),
  ).toBeVisible();
  const beta = await workspace(a);
  expect(beta.workspace.id).not.toBe(alpha.workspace.id);
  const betaMetrics = await (await a.request.get(metricsEndpoint)).json();
  expect(betaMetrics.workspaceId).toBe(beta.workspace.id);
  expect(betaMetrics.summary.totalRuns).toBe(0);
  expect(
    (
      await b.request.get(metricsEndpoint, {
        headers: { "x-cospace-workspace": beta.workspace.id },
      })
    ).status(),
  ).toBe(409);

  await staleTab.getByRole("button", { name: "保存名称" }).click();
  await expect(
    staleTab.getByText("当前工作区已切换，请刷新页面后重试。", { exact: true }),
  ).toBeVisible();
  await staleTab.close();
  expect(beta.tasks).toHaveLength(0);
  expect((await workspace(a)).documents).toHaveLength(0);
  const betaDoc = await createDoc(a, "Beta 私有纪要");
  for (const path of [
    "/documents/" + alphaDoc + "/context",
    "/tasks/" + taskId,
    run,
  ]) {
    expect((await a.request.get(origin + "/api" + path)).status()).toBe(404);
  }
  expect((await write(a.request, run + "/apply", { tasks: [] })).status()).toBe(
    404,
  );
  expect(
    (
      await b.request.get(origin + "/api/documents/" + betaDoc + "/context")
    ).status(),
  ).toBe(404);
  expect(
    (await write(b.request, "/collab/token", { documentId: betaDoc })).status(),
  ).toBe(404);
  expect(
    (
      await write(b.request, "/workspaces/" + beta.workspace.id + "/switch")
    ).status(),
  ).toBe(404);
  expect(
    (
      await write(a.request, "/tasks", {
        title: "跨域验证",
        assignee: editorId,
        clientId: crypto.randomUUID(),
      })
    ).status(),
  ).toBe(400);

  await a.getByLabel("切换工作区").selectOption(alpha.workspace.id);
  await expect(
    a.getByRole("heading", { name: "Alpha", exact: true }),
  ).toBeVisible();
  await b.getByRole("button", { name: "预算", exact: true }).click();
  const saveBudget = b.waitForResponse(
    (r) => r.url() === origin + "/api/budget" && r.request().method() === "PUT",
  );
  await b.getByRole("button", { name: "保存预算" }).click();
  expect((await saveBudget).status()).toBe(200);
  const editorBudget = await (
    await b.request.get(origin + "/api/budget")
  ).json();
  expect(editorBudget.version).toBe(2);
  await b.getByRole("button", { name: "文档", exact: true }).click();
  await expect(b.getByText("已保存", { exact: true })).toBeVisible();
  await a.getByRole("button", { name: "成员", exact: true }).click();
  await a.getByRole("button", { name: "移除 陈试用" }).click();
  await expect(a.getByText("成员已移除。")).toBeVisible();
  await expect(
    b.getByRole("heading", { name: "登录 CoSpace", exact: true }),
  ).toBeVisible();
  expect((await b.request.get(origin + "/api/workspace")).status()).toBe(401);
  expect((await b.request.get(origin + "/api/budget")).status()).toBe(401);

  await join(b, await invite(a, "viewer"), "陈试用");
  await expect(
    b.getByRole("heading", { name: "Alpha", exact: true }),
  ).toBeVisible();
  expect((await workspace(b)).user.role).toBe("viewer");
  await expect(b.getByRole("button", { name: "新建文档" })).toHaveCount(0);
  expect(
    (await write(b.request, "/documents", { title: "只读成员创建" })).status(),
  ).toBe(403);
  await b.getByRole("button", { name: "预算", exact: true }).click();
  await expect(b.getByRole("button", { name: "导出副本" })).toBeEnabled();
  await expect(b.getByRole("button", { name: "保存预算" })).toBeDisabled();
  expect(await (await b.request.get(origin + "/api/budget")).json()).toEqual(
    editorBudget,
  );
  expect(
    (
      await b.request.put(origin + "/api/budget", {
        headers: { origin, "X-CoSpace-Workspace": alpha.workspace.id },
        data: editorBudget,
      })
    ).status(),
  ).toBe(403);
  await b.getByRole("button", { name: "退出登录" }).click();
  await expect(
    b.getByText(/首次使用请先打开管理员发来的邀请邮件/),
  ).toBeVisible();
  const outsider = "uninvited@example.test";
  await b.getByRole("textbox", { name: "邮箱" }).fill(outsider);
  await b.getByRole("button", { name: "发送登录链接" }).click();
  const status = b.getByRole("status");
  await expect(status).toContainText("请求已处理");
  const publicNotice = await status.innerText();
  expect((await fetch(mailOrigin + "/test/mail/" + outsider)).status).toBe(404);
  await b.getByRole("textbox", { name: "邮箱" }).fill(member);
  const processed = b.waitForResponse(
    (response) =>
      response.url().endsWith("/api/auth/login-link") &&
      response.request().method() === "POST",
  );
  await b.getByRole("button", { name: "发送登录链接" }).click();
  expect((await processed).status()).toBe(200);
  await expect(status).toHaveText(publicNotice);
  await b.goto(await mailLink(member));
  await b.getByRole("button", { name: "确认登录" }).click();
  await expect(
    b.getByRole("heading", { name: "Alpha", exact: true }),
  ).toBeVisible();

  await alphaOwner.close();
  await alphaEditor.close();
});

test("workspace budgets keep drafts through a theme change, persist and respect membership", async ({
  browser,
}) => {
  const aContext = await browser.newContext({ ignoreHTTPSErrors: https });
  const bContext = await browser.newContext({ ignoreHTTPSErrors: https });
  try {
    const a = await aContext.newPage();
    const b = await bContext.newPage();
    const aEmail = "budget-a@example.test";
    const bEmail = "budget-b@example.test";
    await join(a, await mailLink(aEmail), "A 试用");
    await join(b, await mailLink(bEmail), "B 试用");
    await expect(
      a.getByRole("heading", { name: "Budget A", exact: true }),
    ).toBeVisible();
    await expect(
      b.getByRole("heading", { name: "Budget B", exact: true }),
    ).toBeVisible();
    const aId = (await workspace(a)).workspace.id;
    const bId = (await workspace(b)).workspace.id;
    expect(aId).not.toBe(bId);
    const url = origin + "/api/budget";
    const headers = (id: string) => ({ origin, "X-CoSpace-Workspace": id });
    const budget = async (page: Page) => {
      const response = await page.request.get(url);
      expect(response.ok()).toBe(true);
      return response.json();
    };
    const value = (snapshot: any) =>
      snapshot.sheets["budget-sheet"].cellData[7][5].v;
    expect(await budget(a)).toEqual({ version: 1, snapshot: null });
    expect(await budget(b)).toEqual({ version: 1, snapshot: null });
    const nav = (page: Page) =>
      page.getByRole("navigation", { name: "工作区导航" });
    const save = a.getByRole("button", { name: "保存预算", exact: true });
    await nav(a).getByRole("button", { name: "预算", exact: true }).click();
    await expect(save).toBeEnabled();
    const layout = a.locator('[data-u-comp="workbench-layout"]');
    const address = layout.locator('[data-u-comp="defined-name"] input');
    await address.fill("F8");
    await address.press("Enter");
    await a.keyboard.type("Alpha-budget");
    await a.getByRole("button", { name: "切换到深夜主题" }).click();
    await expect(layout).toHaveClass(/\buniver-dark\b/);
    expect(await budget(a)).toEqual({ version: 1, snapshot: null });
    const saving = a.waitForResponse(
      (r) => r.url() === url && r.request().method() === "PUT",
    );
    await save.click();
    const saved = await saving;
    expect(saved.status()).toBe(200);
    expect(await saved.request().headerValue("x-cospace-workspace")).toBe(aId);
    await a.reload();
    await expect(save).toBeEnabled();
    await expect(layout).toHaveClass(/\buniver-dark\b/);
    const downloading = a.waitForEvent("download");
    await a.getByRole("button", { name: "导出副本" }).click();
    const exported = JSON.parse(
      await readFile((await (await downloading).path())!, "utf8"),
    );
    expect(value(exported)).toBe("Alpha-budget");
    const aBudget = await budget(a);
    expect(value(aBudget.snapshot)).toBe("Alpha-budget");
    expect(await budget(b)).toEqual({ version: 1, snapshot: null });

    const firstSave = (label: string) => {
      const copy = structuredClone(aBudget.snapshot);
      copy.sheets["budget-sheet"].cellData[7][5].v = label;
      return b.request.put(url, {
        headers: headers(bId),
        data: { version: 1, snapshot: copy },
      });
    };
    const attempts = await Promise.all([
      firstSave("Beta-1"),
      firstSave("Beta-2"),
    ]);
    expect(attempts.map((r) => r.status()).sort()).toEqual([200, 409]);
    const bBudget = await budget(b);
    expect(bBudget.version).toBe(2);
    expect(value(bBudget.snapshot)).toBe(
      attempts[0].ok() ? "Beta-1" : "Beta-2",
    );
    for (const [page, otherId] of [
      [a, bId],
      [b, aId],
    ] as const) {
      expect(
        (await page.request.get(url, { headers: headers(otherId) })).status(),
      ).toBe(409);
      expect(
        (
          await page.request.put(url, {
            headers: headers(otherId),
            data: aBudget,
          })
        ).status(),
      ).toBe(409);
      expect(
        (await write(page.request, `/workspaces/${otherId}/switch`)).status(),
      ).toBe(404);
    }
    expect(await budget(a)).toEqual(aBudget);
    expect(await budget(b)).toEqual(bBudget);
  } finally {
    await Promise.all([aContext.close(), bContext.close()]);
  }
});
