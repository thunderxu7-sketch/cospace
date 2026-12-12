import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import type { Workspace } from "../../src/lib/types";
import { createDoc, origin, team, workspace, write } from "./fixture";

const editor = (page: Page) =>
  page.getByRole("textbox", { name: "协作文档编辑器" });
const extract = (page: Page) =>
  page.getByRole("button", { name: "提取行动项", exact: true });
const status = (page: Page) => page.locator(".document-sync");
const tasks = (page: Page) =>
  page.getByRole("button", { name: "任务", exact: true });

async function selectText(
  page: Page,
  position: "start" | "end" | "last character",
) {
  // Give ProseMirror a real focus click so it won't restore the previous
  // cursor when we intentionally place the selection at the start.
  await editor(page).click();
  await editor(page).evaluate((element, position) => {
    // Remote caret labels are widgets, not part of the editable text.
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let target: Node | null = null;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (
        !node.textContent ||
        node.parentElement?.closest(".collaboration-carets__caret")
      )
        continue;
      target = node;
      if (position === "start") break;
    }
    if (!target) throw new Error("Expected a non-empty editor");
    const end = position === "start" ? 0 : target.textContent!.length;
    const start = position === "last character" ? end - 1 : end;
    window.getSelection()!.setBaseAndExtent(target, start, target, end);
    document.dispatchEvent(new Event("selectionchange"));
  }, position);
}

async function saved(page: Page, text: string) {
  await expect
    .poll(() =>
      editor(page).evaluate((el) => {
        const copy = el.cloneNode(true) as HTMLElement;
        copy
          .querySelectorAll(".collaboration-carets__caret")
          .forEach((node) => node.remove());
        return copy.textContent;
      }),
    )
    .toBe(text);
  await expect(status(page)).toHaveText("已保存");
  if (text) await expect(extract(page)).toBeEnabled();
  else await expect(extract(page)).toBeDisabled();
}

async function context(page: Page, id: string) {
  const response = await page.request.get(
    origin + "/api/documents/" + id + "/context",
  );
  expect(response.ok()).toBe(true);
  return (await response.json()) as { text: string; revision: number };
}

// Leave HTTP and the workspace event stream connected.
async function controlCollab(page: Page) {
  let offline = false;
  let sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/ws/collab", (socket) => {
    if (offline) return socket.close({ code: 4000 });
    sockets = [socket, socket.connectToServer()];
  });
  return {
    async disconnect() {
      offline = true;
      await Promise.all(sockets.map((socket) => socket.close({ code: 4000 })));
      await expect(status(page)).toContainText("离线");
    },
    reconnect() {
      offline = false;
    },
  };
}

async function leave(
  page: Page,
  action: () => Promise<unknown>,
  accept = false,
) {
  const [message] = await Promise.all([
    page.waitForEvent("dialog", { timeout: 5000 }).then(async (dialog) => {
      if (accept) await dialog.accept();
      else await dialog.dismiss();
      return dialog.message();
    }),
    action(),
  ]);
  expect(message).toContain("未同步");
}

test("offline edits stay on the initially selected document during navigation and remote list changes", async ({
  browser,
}) => {
  const { a, b, workspaceId, otherId, close } = await team(browser);
  try {
    await b.goto("/");
    const id = await createDoc(b, "原始记录");
    await editor(b).fill("Draft1234");
    await saved(b, "Draft1234");
    const collab = await controlCollab(a);
    // Make the new document sort first regardless of its random UUID.
    await a.route("**/api/workspace", async (route) => {
      const response = await route.fetch();
      const data: Workspace = await response.json();
      data.documents.sort((x, y) => Number(x.id === id) - Number(y.id === id));
      await route.fulfill({ response, json: data });
    });
    await a.goto("/");
    await saved(a, "Draft1234");
    await expect(a.getByText("实时连接", { exact: true })).toBeVisible();
    await collab.disconnect();
    await selectText(a, "end");
    await a.keyboard.insertText("-offline");
    await expect(editor(a)).toContainText("Draft1234-offline");
    await expect(extract(a)).toBeDisabled();
    expect((await context(b, id)).text).toBe("Draft1234");

    const created = await write(b.request, "/documents", { title: "插队文档" });
    expect(created.ok()).toBe(true);
    const next = (await created.json()).id as string;
    const docs = a.getByLabel("打开文档");
    await expect(docs.locator("option").first()).toHaveAttribute("value", next);
    await expect(docs).toHaveValue(id);
    await leave(a, () => tasks(a).click());
    await leave(a, () => docs.selectOption(next));
    await leave(a, () => a.getByLabel("切换工作区").selectOption(otherId));
    expect((await workspace(a)).workspace.id).toBe(workspaceId);
    await expect(docs).toHaveValue(id);
    await expect(editor(a)).toContainText("Draft1234-offline");

    await selectText(b, "start");
    await b.keyboard.insertText("B-");
    await saved(b, "B-Draft1234");
    collab.reconnect();
    await saved(a, "B-Draft1234-offline");
    await saved(b, "B-Draft1234-offline");
    await tasks(a).click();
    await expect(editor(a)).toHaveCount(0);
    await a.getByRole("button", { name: "文档", exact: true }).click();
    await saved(a, "B-Draft1234-offline");
    expect((await context(a, next)).text).toBe("");
    expect((await context(a, id)).text).toBe("B-Draft1234-offline");
  } finally {
    await close();
  }
});

test("a confirmed workspace switch retains the offline draft only for its original document", async ({
  browser,
}) => {
  const { a, b, workspaceId, otherId, close } = await team(browser);
  try {
    const collab = await controlCollab(a);
    await a.goto("/");
    const id = await createDoc(a, "同名文档");
    await editor(a).fill("saved");
    await saved(a, "saved");
    await b.goto("/");
    await saved(b, "saved");
    await collab.disconnect();
    await selectText(a, "end");
    await a.keyboard.insertText("-private");
    await expect(editor(a)).toContainText("saved-private");
    const spaces = a.getByLabel("切换工作区");
    await leave(a, () => spaces.selectOption(otherId), true);
    await expect(
      a.getByRole("heading", { name: "从第一份会议纪要开始" }),
    ).toBeVisible();
    expect((await workspace(a)).workspace.id).toBe(otherId);
    expect((await context(b, id)).text).toBe("saved");
    collab.reconnect();
    const otherDoc = await createDoc(a, "同名文档");
    await saved(a, "");
    expect((await context(a, otherDoc)).text).toBe("");
    await spaces.selectOption(workspaceId);
    await expect(a.getByLabel("打开文档")).toHaveValue(id);
    await saved(a, "saved-private");
    await saved(b, "saved-private");
    expect((await context(b, id)).text).toBe("saved-private");
    await a.reload();
    await saved(a, "saved-private");
  } finally {
    await close();
  }
});

test("deletion, replacement and undo re-enable extraction only after persistence on both clients", async ({
  browser,
}) => {
  const { a, b, close } = await team(browser);
  try {
    let hold = false;
    const receipts: (() => void)[] = [];
    await a.routeWebSocket("**/ws/collab", (socket) => {
      socket.connectToServer().onMessage((message) => {
        if (hold && message.includes('"savedHash"'))
          receipts.push(() => socket.send(message));
        else socket.send(message);
      });
    });
    await a.goto("/");
    const id = await createDoc(a, "文档回执");
    await editor(a).fill("Draft12345");
    await saved(a, "Draft12345");
    const initial = await context(a, id);
    await b.goto("/");
    await saved(b, "Draft12345");
    hold = true;
    await selectText(a, "end");
    await a.keyboard.press("Backspace");
    await saved(b, "Draft1234");
    const deleted = await context(b, id);
    expect(deleted.text).toBe("Draft1234");
    expect(deleted.revision).toBeGreaterThan(initial.revision);
    await expect.poll(() => receipts.length).toBeGreaterThan(0);
    await expect(status(a)).toHaveText("正在保存…");
    await expect(extract(a)).toBeDisabled();
    hold = false;
    for (const deliver of receipts) deliver();
    await saved(a, "Draft1234");

    await selectText(b, "last character");
    await b.keyboard.insertText("X");
    await saved(a, "Draft123X");
    await saved(b, "Draft123X");
    const replaced = await context(a, id);
    expect(replaced.text).toBe("Draft123X");
    expect(replaced.revision).toBeGreaterThan(deleted.revision);
    await editor(b).press("ControlOrMeta+z");
    await saved(a, "Draft1234");
    await saved(b, "Draft1234");
    const undone = await context(a, id);
    expect(undone.text).toBe("Draft1234");
    expect(undone.revision).toBeGreaterThan(replaced.revision);
    await a.reload();
    await saved(a, "Draft1234");
  } finally {
    await close();
  }
});
