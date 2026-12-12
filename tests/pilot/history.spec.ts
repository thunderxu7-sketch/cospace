import { expect, test, type Page } from "@playwright/test";
import type { Run } from "../../src/lib/types";
import { createDoc, origin, team, workspace } from "./fixture";

const sourceTitle = "A 项目纪要";
const sourceText = "陈试用负责更新上线方案。会议结束后记录验收结果。";

async function saveText(page: Page, text: string) {
  await page.getByRole("textbox", { name: "协作文档编辑器" }).fill(text);
  await expect(page.getByText("已保存", { exact: true })).toBeVisible();
}

async function generate(page: Page) {
  await page.goto("/");
  const documentId = await createDoc(page, sourceTitle);
  await saveText(page, sourceText);
  await page.getByRole("button", { name: "提取行动项", exact: true }).click();
  await page.getByRole("button", { name: "生成提取行动项" }).click();
  await expect(
    page.getByRole("textbox", { name: "行动项名称 1", exact: true }),
  ).toBeVisible({ timeout: 120_000 });
  await page.getByRole("button", { name: "关闭 AI 工作流" }).click();
  const response = await page.request.get(origin + "/api/runs");
  expect(response.ok()).toBe(true);
  const runs: Run[] = await response.json();
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({
    status: "ready",
    proposal: { type: "create_tasks", documentId },
    sources: [{ id: documentId, text: sourceText }],
  });
  return runs[0];
}

async function openHistory(page: Page) {
  await page.getByRole("button", { name: "查看我的运行记录" }).click();
  await page
    .locator(".run-history")
    .getByRole("button", { name: /提取行动项.*待确认/ })
    .click();
}

test("reviewing A from B shows the source of the tasks actually created", async ({
  browser,
}) => {
  const { a, workspaceId, close } = await team(browser);
  try {
    const run = await generate(a);
    const otherTitle = "B 客户例会";
    const otherId = await createDoc(a, otherTitle);
    await saveText(a, "客户例会仅讨论下一次回访。");
    await a.getByRole("button", { name: "提取行动项", exact: true }).click();
    const panel = a.locator(".ai-panel");
    const title = panel.locator(".ai-context p");
    await expect(title).toHaveText(otherTitle);
    await openHistory(a);
    await expect(title).toHaveText(sourceTitle);
    await expect(a.getByLabel("打开文档")).toHaveValue(otherId);
    await expect(
      panel.getByRole("button", { name: "生成提取行动项" }),
    ).toHaveCount(0);
    await panel.locator(".ai-sources summary").click();
    await expect(panel.locator(".ai-sources p")).toHaveText(
      run.sources[0].text,
    );
    await expect(panel.getByLabel("行动项名称 1")).toHaveValue("更新上线方案");
    await expect(panel.getByLabel("行动项名称 2")).toHaveValue("记录验收结果");
    expect((await workspace(a)).tasks).toHaveLength(0);

    const applied = a.waitForResponse(
      origin + "/api/runs/" + run.id + "/apply",
    );
    await panel.getByRole("button", { name: "确认应用" }).click();
    const response = await applied;
    expect(response.ok()).toBe(true);
    expect(await response.request().headerValue("x-cospace-workspace")).toBe(
      workspaceId,
    );
    const { tasks } = await workspace(a);
    expect(tasks).toHaveLength(2);
    expect(tasks.every((task) => task.source === run.id)).toBe(true);
    expect(tasks.map((task) => task.title).sort()).toEqual(
      run.proposal!.tasks!.map((task) => task.title).sort(),
    );
  } finally {
    await close();
  }
});

test("a changed source keeps its original snapshot and cannot be confirmed", async ({
  browser,
}) => {
  const { a, close } = await team(browser);
  try {
    await generate(a);
    await saveText(a, "修订后不再需要创建任务。");
    await a.getByRole("button", { name: "提取行动项", exact: true }).click();
    await openHistory(a);
    const panel = a.locator(".ai-panel");
    await expect(panel.getByRole("alert")).toContainText("来源文档已变更");
    await expect(
      panel.getByRole("button", { name: "确认应用" }),
    ).toBeDisabled();
    await panel.locator(".ai-sources summary").click();
    await expect(panel.locator(".ai-sources p")).toHaveText(sourceText);
    await panel.getByRole("button", { name: "返回当前上下文" }).click();
    await expect(
      panel.getByRole("button", { name: "生成提取行动项" }),
    ).toBeEnabled();
    await expect(panel.getByRole("button", { name: "确认应用" })).toHaveCount(
      0,
    );
    expect((await workspace(a)).tasks).toHaveLength(0);
  } finally {
    await close();
  }
});
