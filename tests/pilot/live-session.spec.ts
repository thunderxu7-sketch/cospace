import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { team, origin, createDoc, write } from "./fixture";

test("logging out one session keeps the other device's document and event streams live", async ({
  browser,
}) => {
  const { a, b, c, close } = await team(browser);
  try {
    await a.goto("/");
    await createDoc(a, "Shared notes");
    const disconnected: string[] = [];
    c.on("websocket", (socket) =>
      socket.on("close", () =>
        disconnected.push(new URL(socket.url()).pathname),
      ),
    );
    await c.goto("/");
    await expect(c.getByText("实时连接", { exact: true })).toBeVisible();
    await expect(c.locator(".document-sync")).toHaveText("已保存");
    await a.getByRole("button", { name: "退出登录" }).click();
    await expect(
      a.getByRole("heading", { name: "登录 CoSpace" }),
    ).toBeVisible();
    expect((await a.request.get(origin + "/api/workspace")).status()).toBe(401);
    expect((await c.request.get(origin + "/api/workspace")).ok()).toBe(true);
    await expect(c.getByText("实时连接", { exact: true })).toBeVisible();
    expect(disconnected).toEqual([]);
    await c
      .getByRole("navigation", { name: "工作区导航" })
      .getByRole("button", { name: "任务", exact: true })
      .click();
    await expect(
      c.getByRole("heading", { name: "还没有团队任务" }),
    ).toBeVisible();
    const title = "After the other session signed out";
    expect(
      (
        await write(b.request, "/tasks", { title, clientId: randomUUID() })
      ).ok(),
    ).toBe(true);
    await expect(
      c.getByLabel("任务名称 " + title, { exact: true }),
    ).toHaveValue(title);
    expect(disconnected).not.toContain("/ws/events");
  } finally {
    await close();
  }
});
