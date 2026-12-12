import { expect, test, type Page, type Request } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { origin, team, workspace, write } from "./fixture";

const budgetUrl = origin + "/api/budget";
const section = (page: Page, name: string) =>
  page
    .getByRole("navigation", { name: "工作区导航" })
    .getByRole("button", { name, exact: true });
const saveBudget = (page: Page) =>
  page.getByRole("button", { name: "保存预算", exact: true });
const budgetPut = (request: Request) =>
  request.url() === budgetUrl && request.method() === "PUT";

async function editBudget(page: Page, value: string) {
  await page.goto("/");
  await section(page, "预算").click();
  await expect(saveBudget(page)).toBeEnabled({ timeout: 45_000 });
  const address = page.locator(
    '.univer-container [data-u-comp="defined-name"] input',
  );
  await address.fill("F8");
  await address.press("Enter");
  await page.keyboard.type(value);
  await page.keyboard.press("Enter");
}

async function exportedF8(page: Page) {
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出副本" }).click();
  const snapshot = JSON.parse(
    await readFile(await (await download).path(), "utf8"),
  );
  return snapshot.sheets["budget-sheet"].cellData[7][5].v;
}

async function confirmDiscard(
  page: Page,
  action: () => Promise<unknown>,
  accept: boolean,
) {
  const [dialog] = await Promise.all([
    page.waitForEvent("dialog").then(async (dialog) => {
      if (accept) await dialog.accept();
      else await dialog.dismiss();
      return dialog;
    }),
    action(),
  ]);
  expect(dialog.type()).toBe("confirm");
  expect(dialog.message()).toContain("丢弃");
}

function blocksUnload(page: Page) {
  return page.evaluate(
    () =>
      !window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
  );
}

test("a pending budget PUT blocks navigation and a real conflict keeps the local workbook exportable", async ({
  browser,
}) => {
  const { a, b, workspaceId, otherId, close } = await team(browser);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await Promise.all([
      editBudget(a, "LocalDraft"),
      editBudget(b, "Concurrent"),
    ]);
    await a.route(budgetUrl, async (route) => {
      if (budgetPut(route.request())) await held;
      await route.continue();
    });
    const pending = a.waitForRequest(budgetPut);
    await saveBudget(a).click();
    const body = (await pending).postDataJSON();
    expect(body.version).toBe(1);
    expect(body.snapshot.sheets["budget-sheet"].cellData[7][5].v).toBe(
      "LocalDraft",
    );
    const saved = b.waitForResponse((response) =>
      budgetPut(response.request()),
    );
    await saveBudget(b).click();
    expect((await saved).status()).toBe(200);

    const tasks = section(a, "任务");
    const switcher = a.getByLabel("切换工作区");
    const reload = a.getByRole("button", { name: "重新加载预算" });
    await tasks.click();
    await expect(section(a, "预算")).toHaveAttribute("aria-current", "page");
    await switcher.selectOption(otherId);
    await expect(switcher).toHaveValue(workspaceId);
    await expect(reload).toBeDisabled();
    expect(await blocksUnload(a)).toBe(true);
    expect((await workspace(a)).workspace.id).toBe(workspaceId);

    const rejected = a.waitForResponse((response) =>
      budgetPut(response.request()),
    );
    release();
    expect((await rejected).status()).toBe(409);
    const conflict = a.locator(".budget-view").getByRole("alert");
    await expect(conflict).toContainText("预算表已由其他人保存");
    await confirmDiscard(a, () => tasks.click(), false);
    await confirmDiscard(a, () => switcher.selectOption(otherId), false);
    await confirmDiscard(a, () => reload.click(), false);
    await expect(switcher).toHaveValue(workspaceId);
    await expect(conflict).toBeVisible();
    expect(await blocksUnload(a)).toBe(true);
    expect(await exportedF8(a)).toBe("LocalDraft");
    expect(await exportedF8(b)).toBe("Concurrent");

    await confirmDiscard(a, () => tasks.click(), true);
    await expect(tasks).toHaveAttribute("aria-current", "page");
    expect(await blocksUnload(a)).toBe(false);
    await section(a, "预算").click();
    await expect(saveBudget(a)).toBeEnabled();
    expect(await exportedF8(a)).toBe("Concurrent");
  } finally {
    release();
    await close();
  }
});

test("a failed budget save keeps F8 through a theme change and clears the guard after retry", async ({
  browser,
}) => {
  const { a, close } = await team(browser);
  try {
    await editBudget(a, "RetryDraft");
    await a.route(
      budgetUrl,
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "预算服务暂时不可用" },
        }),
      { times: 1 },
    );
    await saveBudget(a).click();
    await expect(a.locator(".budget-view").getByRole("alert")).toContainText(
      "预算服务暂时不可用",
    );
    await confirmDiscard(a, () => section(a, "任务").click(), false);
    await a.getByRole("button", { name: "切换到深夜主题" }).click();
    await expect(a.locator('[data-u-comp="workbench-layout"]')).toHaveClass(
      /\buniver-dark\b/,
    );
    expect(await exportedF8(a)).toBe("RetryDraft");
    await saveBudget(a).click();
    await expect(a.getByText(/已保存 \d/)).toBeVisible();
    expect(await blocksUnload(a)).toBe(false);
    await a.reload();
    await expect(saveBudget(a)).toBeEnabled();
    expect(await exportedF8(a)).toBe("RetryDraft");
  } finally {
    await close();
  }
});

const taskName = (page: Page, title: string) =>
  page.getByRole("textbox", { name: "任务名称 " + title, exact: true });

async function editFirstTask(page: Page) {
  const created = await write(page.request, "/tasks", {
    title: "First",
    clientId: randomUUID(),
  });
  expect(created.ok()).toBe(true);
  const [task] = (await workspace(page)).tasks;
  await page.goto("/");
  await expect(page.getByText("实时连接", { exact: true })).toBeVisible();
  await section(page, "任务").click();
  // Descending order inserts Second before the row being edited.
  const sort = page.getByRole("button", { name: "任务名称", exact: true });
  await sort.click();
  await sort.click();
  await taskName(page, "First").fill("Unsaved");
  return task;
}

test("a teammate adding a task preserves focus and Enter saves the right title exactly once", async ({
  browser,
}) => {
  const { a, b, close } = await team(browser);
  try {
    const patches: Request[] = [];
    a.on("request", (request) => {
      if (
        request.method() === "PATCH" &&
        request.url().startsWith(origin + "/api/tasks/")
      )
        patches.push(request);
    });
    const first = await editFirstTask(a);
    const created = await write(b.request, "/tasks", {
      title: "Second",
      clientId: randomUUID(),
    });
    expect(created.ok()).toBe(true);
    await expect(taskName(a, "Second")).toBeVisible();
    await expect(taskName(a, "First")).toBeFocused();
    await expect(taskName(a, "First")).toHaveValue("Unsaved");
    expect(patches).toHaveLength(0);
    const saved = a.waitForResponse(origin + "/api/tasks/" + first.id);
    await a.keyboard.press("Enter");
    expect((await saved).status()).toBe(200);
    await expect(taskName(a, "Unsaved")).toBeEditable();
    const latest = (await workspace(b)).tasks.find(
      (task) => task.id === first.id,
    );
    expect(latest).toMatchObject({
      title: "Unsaved",
      version: first.version + 1,
    });
    const changed = await write(
      b.request,
      "/tasks/" + first.id,
      {
        title: "Latest",
        version: first.version + 1,
      },
      "PATCH",
    );
    expect(changed.ok()).toBe(true);
    await expect(taskName(a, "Latest")).toHaveValue("Latest");
    expect(patches).toHaveLength(1);
    expect(patches[0].postDataJSON()).toEqual({
      title: "Unsaved",
      version: first.version,
    });
  } finally {
    await close();
  }
});

test("a concurrent rename keeps the draft focused and cannot be overwritten with a refreshed version", async ({
  browser,
}) => {
  const { a, b, close } = await team(browser);
  try {
    const first = await editFirstTask(a);
    const path = "/tasks/" + first.id;
    const changed = await write(
      b.request,
      path,
      { title: "Latest", version: first.version },
      "PATCH",
    );
    expect(changed.ok()).toBe(true);
    const input = taskName(a, "Latest");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("Unsaved");
    const rejected = a.waitForResponse(origin + "/api" + path);
    await a.keyboard.press("Enter");
    const response = await rejected;
    expect(response.status()).toBe(409);
    expect(response.request().postDataJSON().version).toBe(first.version);
    await expect(a.locator(".tasks-view").getByRole("alert")).toContainText(
      "Unsaved",
    );
    await expect(input).toHaveValue("Latest");
    expect((await workspace(b)).tasks[0]).toMatchObject({
      id: first.id,
      title: "Latest",
      version: first.version + 1,
    });
  } finally {
    await close();
  }
});
